import { timingSafeEqual } from "node:crypto"

import { Injectable, Logger, OnModuleInit } from "@nestjs/common"
import type { Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, forbidden, notFound } from "../common/errors"
import type { RequestUser } from "../common/request-user"
import { appConfig } from "../config"
import { JobQueue } from "../jobs/job-queue.service"
import { WorkTimeService } from "../jobs/work-time.service"
import { JourneyService } from "../leads/journey.service"
import { PrismaService } from "../prisma/prisma.service"
import { TemplatesService } from "../templates/templates.service"
import { LemlistClient, LemlistError } from "./lemlist-client"

// The lemlist connection (Step 9). lemlist only sends; the CRM keeps the contacts, the wording and the journey.
//
//   Campaigns: one lemlist campaign per approved template version ("[ATM CRM] <template> · v3"). Its 7 email steps are
//   {{atm_subject_N}} and {{atm_body_N}}, so each lead carries its own wording (filled in the CRM from verified data)
//   as custom variables. Edits to a template make a new version, so they only reach future contacts.
//
//   Push: a Target lead is queued, then a background job (one at a time, inside lemlist's rate limit) makes the
//   campaign if needed and adds the lead. The send row is keyed by the lead, and lemlist's "already in this
//   campaign" answer counts as done, so a retry never creates a second lemlist lead.
//
//   Webhook: lemlist posts every event to /webhooks/lemlist with our shared secret. The raw event is saved first
//   (keyed by lemlist's activity id, so a repeat is ignored), then a job maps it to the journey:
//     first email sent → Contacted · reply → "Reply received" · unsubscribe / bounce → Suppressed
//   Every other event (opened, clicked, later emails…) is recorded on the brand's timeline without moving anything.
//
//   Auto-send: when "Send automatically" is on (Settings → Outreach), a lead that reaches Target is queued for lemlist
//   by the journey (in the same transaction as the move), and the job pushes it like a person would. A lead that
//   can't go yet (no approved template, no contact email…) is logged with the reason and left at Target.
//
//   After a reply: lemlist stops a lead's sequence when they reply. The reply's outcome is marked in the CRM (Reply:
//   Interested / Not now / Not interested on the lead) or in lemlist (Interested / Not interested, sent back by the
//   webhook). Interested moves the lead to Warm and, with "Send the booking emails" on, puts the contact in a second
//   campaign per booking template ("[ATM CRM] Booking · <template> · v1": the booking email, then the reminder).
//   Any other outcome, and a call booked on the booking page, stops the lead's lemlist emails (paused in lemlist).
//
//   Control: "Pause all outreach" pauses every ATM campaign and stops new pushes; "Stop outreach" for one company
//   pauses its leads in lemlist and blocks new pushes for it. Everything is logged; nothing is deleted.

const SECTION = "Outreach"
const PAUSE_KEY = "outreach.paused"
const SENDER_KEY = "lemlist.sender"
const HOOK_KEY = "lemlist.hook"
export const AUTO_KEY = "outreach.auto"
const BOOKING_AUTO_KEY = "outreach.booking_auto"
type Kind = "sequence" | "booking"
const campaignName = (kind: Kind, templateName: string, version: number) => `[ATM CRM] ${kind === "booking" ? "Booking · " : ""}${templateName} · v${version}`.slice(0, 120)
/** Where a lead must be to get each kind: the outreach sequence at Target, the booking emails at Warm. */
const STAGE_FOR: Record<Kind, string> = { sequence: "target", booking: "warm" }
const AUTO_LABEL = "System (send automatically)"

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
/** Plain text → simple email HTML: paragraphs on blank lines, <br> on single line breaks. */
const toHtml = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("")

const EVENT_LABEL: Record<string, string> = {
  emailsSent: "Email sent",
  emailsOpened: "Email opened",
  emailsClicked: "Link clicked",
  emailsReplied: "Replied",
  emailsBounced: "Email bounced",
  emailsUnsubscribed: "Unsubscribed",
  emailsFailed: "Email failed",
  emailsSendFailed: "Email failed to send",
  emailsInterested: "Marked interested",
  emailsNotInterested: "Marked not interested",
  interested: "Marked interested",
  notInterested: "Marked not interested",
  paused: "Paused",
  resumed: "Resumed",
  skipped: "Skipped",
}
export const eventLabel = (type: string) => EVENT_LABEL[type] ?? type

@Injectable()
export class OutreachService implements OnModuleInit {
  private readonly log = new Logger("Outreach")

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: JobQueue,
    private readonly workTime: WorkTimeService,
    private readonly journey: JourneyService,
    private readonly templates: TemplatesService,
    private readonly lemlist: LemlistClient,
  ) {}

  onModuleInit() {
    this.queue.register("lemlist.push", "Send a lead to lemlist", (p) => this.pushJob(String(p.sendId ?? "")))
    this.queue.register("lemlist.event", "Apply a lemlist event", (p) => this.eventJob(String(p.eventId ?? "")))
    this.queue.register("lemlist.pause_company", "Pause a company's leads in lemlist", (p) => this.pauseCompanyJob(String(p.organisationId ?? "")))
    this.queue.register("lemlist.auto_push", "Send a lead that reached Target to lemlist", (p) => this.autoPushJob(String(p.leadId ?? ""), "sequence"))
    this.queue.register("lemlist.booking_push", "Send the booking emails to an interested lead", (p) => this.autoPushJob(String(p.leadId ?? ""), "booking"))
    this.queue.register("lemlist.stop_lead", "Stop a lead's lemlist emails", (p) => this.stopLeadJob(String(p.leadId ?? ""), String(p.why ?? "")))
    this.queue.register("lemlist.pause_all", "Pause or resume every ATM campaign in lemlist", (p) => this.pauseAllJob(p.paused === true))
  }

  // ================================================================ State

  private async state<T>(key: string): Promise<T | null> {
    const row = await this.prisma.integrationState.findUnique({ where: { key } })
    return (row?.value as T) ?? null
  }

  private async setState(db: Prisma.TransactionClient | PrismaService, key: string, value: unknown, by: string) {
    await db.integrationState.upsert({ where: { key }, create: { key, value: value as Prisma.InputJsonValue, updatedBy: by }, update: { value: value as Prisma.InputJsonValue, updatedBy: by } })
  }

  private async paused() {
    return (await this.state<{ paused: boolean }>(PAUSE_KEY))?.paused === true
  }

  // ================================================================ Settings → Outreach

  async status() {
    const c = appConfig().lemlist
    const [paused, auto, bookingAuto, sender, hook, campaigns, counts, recent] = await Promise.all([
      this.state<{ paused: boolean; at: string; by: string }>(PAUSE_KEY),
      this.state<{ on: boolean; at: string; by: string }>(AUTO_KEY),
      this.state<{ on: boolean; at: string; by: string }>(BOOKING_AUTO_KEY),
      this.state<{ userId: string; name: string; email: string }>(SENDER_KEY),
      this.state<{ id: string; targetUrl: string; createdAt: string }>(HOOK_KEY),
      this.prisma.lemlistCampaign.findMany({ orderBy: { createdAt: "desc" }, take: 50 }),
      this.prisma.outreachSend.groupBy({ by: ["status"], _count: true }),
      this.prisma.lemlistEvent.findMany({ orderBy: { receivedAt: "desc" }, take: 30 }),
    ])
    let team: { name: string; users: { userId: string; name: string; email: string }[] } | null = null
    let connectionError: string | null = null
    if (this.lemlist.configured) {
      try {
        const t = await this.lemlist.call<{ name?: string; users?: { userId: string; name?: string; email?: string }[] }>("GET", "/team", undefined, { version: "v2" })
        team = { name: t.name ?? "lemlist", users: (t.users ?? []).map((u) => ({ userId: u.userId, name: u.name ?? u.email ?? u.userId, email: u.email ?? "" })) }
      } catch (e) {
        connectionError = e instanceof Error ? e.message : String(e)
      }
    }
    const brandNames = await this.prisma.brand.findMany({ where: { id: { in: recent.map((e) => e.brandId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })
    return {
      configured: { apiKey: !!c.apiKey, webhookSecret: !!c.webhookSecret, webhookUrl: c.webhookUrl || null },
      keyHint: this.lemlist.keyHint(),
      team,
      connectionError,
      sender,
      hook,
      paused: paused?.paused ? paused : null,
      auto: auto ?? { on: false, at: null, by: null },
      bookingAuto: bookingAuto ?? { on: false, at: null, by: null },
      campaigns: campaigns.map((x) => ({ id: x.id, name: x.name, lemlistCampaignId: x.lemlistCampaignId, state: x.state, createdAt: x.createdAt })),
      sends: Object.fromEntries(counts.map((g) => [g.status, g._count])),
      recentEvents: recent.map((e) => ({ id: e.id, type: e.type, label: eventLabel(e.type), email: e.leadEmail, status: e.status, outcome: e.outcome, receivedAt: e.receivedAt, brand: brandNames.find((b) => b.id === e.brandId) ?? null })),
    }
  }

  /** The lemlist user whose mailbox sends ATM's campaigns. */
  async setSender(userId: string, me: RequestUser, ip: string | null) {
    const t = await this.lemlist.call<{ users?: { userId: string; name?: string; email?: string }[] }>("GET", "/team", undefined, { version: "v2" })
    const u = (t.users ?? []).find((x) => x.userId === userId)
    if (!u) throw badRequest("That person isn't in your lemlist team.")
    const value = { userId: u.userId, name: u.name ?? u.email ?? u.userId, email: u.email ?? "" }
    await this.prisma.$transaction(async (tx) => {
      await this.setState(tx, SENDER_KEY, value, me.email)
      await this.audit.record({ actor: me, section: SECTION, action: `Set the lemlist sender to ${value.name} (${value.email})`, entityType: "integration", entityId: SENDER_KEY, ip }, tx)
    })
    return this.status()
  }

  /** Registers (or re-registers) the webhook in lemlist, with the shared secret. */
  async registerWebhook(me: RequestUser, ip: string | null) {
    const c = appConfig().lemlist
    if (!c.webhookSecret) throw badRequest("Add LEMLIST_WEBHOOK_SECRET to the backend .env first (openssl rand -hex 32).")
    if (!/^https:\/\//.test(c.webhookUrl)) throw badRequest("Add LEMLIST_WEBHOOK_URL to the backend .env: the public https address of <backend>/api/v1/webhooks/lemlist.")
    const old = await this.state<{ id: string }>(HOOK_KEY)
    if (old?.id) {
      try {
        await this.lemlist.call("DELETE", `/hooks/${encodeURIComponent(old.id)}`)
      } catch {
        /* already gone */
      }
    }
    let hook: { _id: string; targetUrl: string; createdAt?: string }
    try {
      hook = await this.lemlist.call("POST", "/hooks", { targetUrl: c.webhookUrl, secret: c.webhookSecret })
    } catch (e) {
      if (e instanceof LemlistError && e.status === 409) throw conflict("lemlist already has a webhook for that address (made outside the CRM). Delete it in lemlist → Settings → Integrations → Webhooks, then try again.")
      throw e
    }
    await this.prisma.$transaction(async (tx) => {
      await this.setState(tx, HOOK_KEY, { id: hook._id, targetUrl: hook.targetUrl, createdAt: hook.createdAt ?? new Date().toISOString() }, me.email)
      await this.audit.record({ actor: me, section: SECTION, action: "Registered the lemlist webhook", entityType: "integration", entityId: HOOK_KEY, after: hook.targetUrl, ip }, tx)
    })
    return this.status()
  }

  /**
   * The two automatic sends. "sequence": leads that reach Target go to lemlist without a click. "booking": a lead
   * whose reply is marked Interested gets the booking emails.
   */
  async setAuto(on: boolean, me: RequestUser, ip: string | null, which: Kind = "sequence") {
    if (!me.permissions.has("outreach.approve_batch")) throw forbidden("Your roles don't allow sending to lemlist.")
    const key = which === "booking" ? BOOKING_AUTO_KEY : AUTO_KEY
    const what = which === "booking" ? "send the booking emails through lemlist when a reply is marked Interested" : "send leads to lemlist automatically when they reach Target"
    await this.prisma.$transaction(async (tx) => {
      await this.setState(tx, key, { on, at: new Date().toISOString(), by: me.name }, me.email)
      await this.audit.record({ actor: me, section: SECTION, action: `${on ? "Turned on" : "Turned off"}: ${what}`, entityType: "integration", entityId: key, ip }, tx)
    })
    return this.status()
  }

  async setPaused(paused: boolean, reason: string | undefined, me: RequestUser, ip: string | null) {
    if (paused && !reason?.trim()) throw badRequest("Say why outreach is paused.")
    await this.prisma.$transaction(async (tx) => {
      await this.setState(tx, PAUSE_KEY, { paused, at: new Date().toISOString(), by: me.name, reason: reason?.trim() ?? null }, me.email)
      await this.audit.record({ actor: me, section: SECTION, action: paused ? "Paused all outreach" : "Resumed all outreach", entityType: "integration", entityId: PAUSE_KEY, reason: reason?.trim() || null, ip }, tx)
      await this.queue.enqueue("lemlist.pause_all", { paused }, { db: tx, createdById: me.id })
    })
    return this.status()
  }

  private async pauseAllJob(paused: boolean) {
    const campaigns = await this.prisma.lemlistCampaign.findMany({ where: { state: { in: paused ? ["ready", "needs_launch"] : ["paused"] } } })
    for (const c of campaigns) {
      if (paused) await this.lemlist.call("POST", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}/pause`)
      else {
        const problem = await this.launch(c.lemlistCampaignId)
        if (problem) throw new Error(`${c.name}: ${problem}`)
      }
      await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: paused ? "paused" : "ready" } })
    }
    return `${campaigns.length} ${campaigns.length === 1 ? "campaign" : "campaigns"} ${paused ? "paused" : "started again"}.`
  }

  // ================================================================ Company stop

  async stopCompany(organisationId: string, stop: boolean, reason: string | undefined, me: RequestUser, ip: string | null) {
    const why = reason?.trim()
    if (stop && !why) throw badRequest("Say why outreach to this company stops.")
    await this.prisma.$transaction(async (tx) => {
      const o = await tx.organisation.findUnique({ where: { id: organisationId } })
      if (!o) throw notFound("That organisation")
      if (!!o.outreachStoppedAt === stop) return
      await tx.organisation.update({ where: { id: organisationId }, data: stop ? { outreachStoppedAt: new Date(), outreachStoppedById: me.id, outreachStoppedReason: why } : { outreachStoppedAt: null, outreachStoppedById: null, outreachStoppedReason: null } })
      await this.audit.record({ actor: me, section: SECTION, action: `${o.name}: ${stop ? "stopped outreach" : "allowed outreach again"}`, entityType: "organisation", entityId: organisationId, reason: why || null, ip }, tx)
      if (stop) await this.queue.enqueue("lemlist.pause_company", { organisationId }, { db: tx, createdById: me.id })
    })
    return { ok: true }
  }

  private async pauseCompanyJob(organisationId: string) {
    const sends = await this.prisma.outreachSend.findMany({ where: { status: "pushed", brandId: { in: (await this.prisma.brand.findMany({ where: { organisationId }, select: { id: true } })).map((b) => b.id) } } })
    let paused = 0
    const byHand: string[] = []
    for (const s of sends) {
      if (!s.lemlistLeadId) {
        byHand.push(s.email)
        continue
      }
      await this.lemlist.call("POST", `/leads/pause/${encodeURIComponent(s.lemlistLeadId)}`, undefined, { campaignId: s.lemlistCampaignId ?? undefined })
      await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: "paused", pausedAt: new Date() } })
      paused++
    }
    return `${paused} paused in lemlist${byHand.length ? `; pause by hand in lemlist: ${byHand.join(", ")}` : ""}.`
  }

  // ================================================================ Pushing leads

  /** Checks a lead can go, saves exactly what will be sent, and queues it. Returns the send. */
  async push(leadId: string, me: RequestUser, ip: string | null, kind: Kind = "sequence") {
    if (!me.permissions.has("outreach.approve_batch")) throw forbidden("Your roles don't allow sending to lemlist.")
    return (await this.pushIn(leadId, me, ip, kind)).send
  }

  /** The push itself. `me` is null when "Send automatically" sends it. `already` = it was in lemlist (or queued) before. */
  private async pushIn(leadId: string, me: RequestUser | null, ip: string | null, kind: Kind = "sequence") {
    if (!this.lemlist.configured) throw badRequest("lemlist isn't connected: add LEMLIST_API_KEY to the backend .env.")
    if (await this.paused()) throw badRequest("All outreach is paused (Settings → Outreach).")
    if (!(await this.state(SENDER_KEY))) throw badRequest("Pick the lemlist sender first (Settings → Outreach).")
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { brand: { include: { organisation: true } } } })
    if (!lead) throw notFound("That lead")
    if (lead.stage !== STAGE_FOR[kind] || lead.lane)
      throw badRequest(kind === "booking" ? `${lead.brand.name} isn't at Warm (an Interested reply), so the booking emails can't be sent.` : `${lead.brand.name} isn't at Target, so it can't be sent.`)
    if (lead.brand.organisation.excluded) throw badRequest(`${lead.brand.organisation.name} is excluded.`)
    if (lead.brand.organisation.outreachStoppedAt) throw badRequest(`Outreach to ${lead.brand.organisation.name} is stopped.`)
    const existing = await this.prisma.outreachSend.findUnique({ where: { leadId_kind: { leadId, kind } } })
    if (existing && existing.status !== "failed") return { send: this.sendView(existing), already: true, campaign: campaignName(kind, existing.templateName, existing.version) }
    const p = await this.templates.forPush(lead.brandId, kind)
    if (!p.ok) throw badRequest(`${lead.brand.name} can't be sent yet: ${p.problems.join(" ")}`)
    const email = p.contact.email!.trim().toLowerCase()
    // One email can be in several campaigns (an Entry brand and an Expansion brand get different templates), but
    // never twice in the same campaign: lemlist keeps one lead per email per campaign.
    const twin = await this.prisma.outreachSend.findFirst({ where: { email, kind, templateVersionId: p.versionId, leadId: { not: leadId }, status: { in: ["queued", "pushed", "paused"] } }, orderBy: { createdAt: "asc" } })
    if (twin) {
      const other = await this.prisma.brand.findUnique({ where: { id: twin.brandId }, select: { name: true } })
      throw badRequest(`${email} is already in the campaign ${campaignName(kind, p.templateName, p.version)} (sent for ${other?.name ?? "another brand"}), so it isn't added again.`)
    }
    const variables: Record<string, string> = { atm_lead_id: lead.id, atm_brand: lead.brand.name }
    p.steps.forEach((s, i) => {
      variables[`atm_subject_${i + 1}`] = s.subject
      variables[`atm_body_${i + 1}`] = toHtml(s.body)
    })
    const send = await this.prisma.$transaction(async (tx) => {
      const data = { brandId: lead.brandId, personId: p.contact.id, email, templateVersionId: p.versionId, templateName: p.templateName, version: p.version, variables, status: "queued", error: null }
      const row = existing ? await tx.outreachSend.update({ where: { id: existing.id }, data }) : await tx.outreachSend.create({ data: { ...data, leadId, kind, createdById: me?.id ?? null } })
      await this.queue.enqueue("lemlist.push", { sendId: row.id }, { db: tx, createdById: me?.id ?? null, maxAttempts: 6 })
      await this.audit.record({ actor: me ?? { label: AUTO_LABEL }, section: SECTION, action: `${lead.brand.name}: ${kind === "booking" ? "booking emails sent to lemlist" : "sent to lemlist"} (${p.templateName} v${p.version})`, entityType: "lead", entityId: leadId, after: `To ${p.contact.name} <${email}>${p.usedFallbackOpening ? "\nNo verified touch-one: back-up opening line used." : ""}`, ip }, tx)
      return row
    })
    return { send: this.sendView(send), already: false, campaign: campaignName(kind, p.templateName, p.version) }
  }

  /** Many leads at once. Each goes into the campaign of its own template; leads sharing a template share a campaign. */
  async pushMany(leadIds: string[], me: RequestUser, ip: string | null) {
    if (!me.permissions.has("outreach.approve_batch")) throw forbidden("Your roles don't allow sending to lemlist.")
    const results: { leadId: string; ok: boolean; already: boolean; campaign: string | null; message: string }[] = []
    for (const id of [...new Set(leadIds)]) {
      try {
        const r = await this.pushIn(id, me, ip)
        results.push({ leadId: id, ok: true, already: r.already, campaign: r.campaign, message: r.already ? "Already sent." : "" })
      } catch (e) {
        results.push({ leadId: id, ok: false, already: false, campaign: null, message: e instanceof Error ? e.message : String(e) })
      }
    }
    const campaigns: Record<string, number> = {}
    for (const r of results) if (r.ok && !r.already && r.campaign) campaigns[r.campaign] = (campaigns[r.campaign] ?? 0) + 1
    return { queued: results.filter((r) => r.ok && !r.already).length, already: results.filter((r) => r.already).length, refused: results.filter((r) => !r.ok).length, campaigns, results }
  }

  /** Queued by the journey: a lead reached Target ("sequence"), or its reply was marked Interested ("booking"). */
  private async autoPushJob(leadId: string, kind: Kind) {
    const auto = await this.state<{ on: boolean }>(kind === "booking" ? BOOKING_AUTO_KEY : AUTO_KEY)
    if (!auto?.on) return "Turned off since; not sent."
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { brand: { select: { name: true } } } })
    if (!lead) return "Gone."
    const what = kind === "booking" ? "booking emails" : "outreach"
    try {
      const r = await this.pushIn(leadId, null, null, kind)
      return r.already ? `${lead.brand.name}: ${what} already sent.` : `${lead.brand.name}: ${what} queued for lemlist.`
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // Not a job failure: nothing to retry until someone fixes the lead. Logged so it shows on the brand's history.
      await this.audit.record({ actor: { label: AUTO_LABEL }, section: SECTION, action: `${lead.brand.name}: ${what} not sent to lemlist automatically`, entityType: "lead", entityId: leadId, reason: message, ip: null })
      return `${lead.brand.name}: not sent. ${message}`
    }
  }

  /** Queued by the journey when a lead leaves Contacted or Warm (other than an Interested reply): pauses its lemlist leads. */
  private async stopLeadJob(leadId: string, why: string) {
    const sends = await this.prisma.outreachSend.findMany({ where: { leadId, status: { in: ["pushed", "queued"] } } })
    if (!sends.length) return "Nothing in lemlist for this lead."
    const done: string[] = []
    for (const s of sends) {
      if (s.status === "queued") {
        // Not in lemlist yet: the push job checks the stage and won't send it, so just mark it.
        await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: "failed", error: `Not sent: the lead moved (${why}).` } })
        done.push(`${s.kind}: not sent`)
        continue
      }
      if (s.lemlistLeadId) {
        try {
          await this.lemlist.call("POST", `/leads/pause/${encodeURIComponent(s.lemlistLeadId)}`, undefined, { campaignId: s.lemlistCampaignId ?? undefined })
        } catch (e) {
          // Already finished or removed in lemlist: nothing left to stop.
          if (!(e instanceof LemlistError && [400, 404].includes(e.status))) throw e
        }
      }
      await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: "paused", pausedAt: new Date(), error: `Stopped: ${why}.${s.lemlistLeadId ? "" : " Pause it by hand in lemlist (no lemlist id)."}`.slice(0, 500) } })
      done.push(`${s.kind}: paused`)
    }
    return `Stopped (${why}): ${done.join(", ")}.`
  }

  /** The campaign for a template version: made the first time, with its 7 variable-driven steps, sender and settings. */
  private async campaignFor(versionId: string, name: string, delays: number[]) {
    const STEPS = delays.length
    let c = await this.prisma.lemlistCampaign.findUnique({ where: { templateVersionId: versionId } })
    if (!c) {
      const made = await this.lemlist.call<{ _id: string; sequenceId?: string }>("POST", "/campaigns", { name, timezone: await this.workTime.timezone(), autoReview: true })
      // Saved straight away, so a retry continues this campaign instead of making another.
      c = await this.prisma.lemlistCampaign.create({ data: { templateVersionId: versionId, lemlistCampaignId: made._id, sequenceId: made.sequenceId ?? null, name } })
    }
    if (c.state !== "creating") return c
    let sequenceId = c.sequenceId
    const seqs = await this.lemlist.call<Record<string, { _id: string; level: number; steps?: { type: string }[] }>>("GET", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}/sequences`)
    const main = Object.values(seqs ?? {}).find((s) => s.level === 0)
    sequenceId = main?._id ?? sequenceId
    if (!sequenceId) throw new Error("lemlist returned no sequence for the campaign.")
    const have = (main?.steps ?? []).filter((s) => s.type === "email").length
    for (let i = have; i < STEPS; i++) {
      await this.lemlist.call("POST", `/sequences/${encodeURIComponent(sequenceId)}/steps`, { type: "email", subject: `{{atm_subject_${i + 1}}}`, message: `{{atm_body_${i + 1}}}`, delay: i === 0 ? 0 : Math.max(1, delays[i] ?? 1) })
      await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { stepsAdded: i + 1, sequenceId } })
    }
    const sender = await this.state<{ userId: string }>(SENDER_KEY)
    await this.lemlist.call("PATCH", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}`, { stopOnEmailReplied: true, ...(sender ? { sendUserIds: [sender.userId] } : {}) })
    // Not launched here: lemlist launches a campaign once it has leads (see launch()).
    return this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "ready", sequenceId, stepsAdded: STEPS } })
  }

  /**
   * Launches (or resumes) a campaign. lemlist answers "already running" when it is, which is fine. Any other
   * refusal doesn't undo the lead: the campaign is marked so it can be launched in lemlist by hand.
   */
  private async launch(lemlistCampaignId: string): Promise<string | null> {
    try {
      await this.lemlist.call("POST", `/campaigns/${encodeURIComponent(lemlistCampaignId)}/start`)
      return null
    } catch (e) {
      if (e instanceof LemlistError && /already running|already started|already launched/i.test(e.message)) return null
      const message = e instanceof Error ? e.message : String(e)
      this.log.warn(`Couldn't launch campaign ${lemlistCampaignId}: ${message}`)
      return message
    }
  }

  private async pushJob(sendId: string) {
    const s = await this.prisma.outreachSend.findUnique({ where: { id: sendId } })
    if (!s) return "Gone."
    if (s.status === "pushed") return "Already in lemlist."
    if (await this.paused()) throw new Error("All outreach is paused; it will try again.")
    const kind = (s.kind === "booking" ? "booking" : "sequence") as Kind
    const lead = await this.prisma.lead.findUnique({ where: { id: s.leadId }, include: { brand: { include: { organisation: true } } } })
    if (!lead || lead.stage !== STAGE_FOR[kind] || lead.lane || lead.brand.organisation.outreachStoppedAt || lead.brand.organisation.excluded) {
      await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: "failed", error: `The lead isn't at ${kind === "booking" ? "Warm" : "Target"} any more, or outreach to its company is stopped.` } })
      return "Not sent: the lead moved or the company is stopped."
    }
    const version = await this.prisma.emailTemplateVersion.findUnique({ where: { id: s.templateVersionId } })
    let delays = ((version?.steps as { delayDays: number }[]) ?? []).map((x) => x.delayDays)
    // Booking: the email straight away, the reminder after the configured working days (lemlist counts its sending days).
    if (kind === "booking") delays = [0, Math.max(1, Number(await this.workTime.setting("booking.reminder_working_days", 3)) || 3)]
    try {
      const c = await this.campaignFor(s.templateVersionId, campaignName(kind, s.templateName, s.version), delays)
      const person = s.personId ? await this.prisma.person.findUnique({ where: { id: s.personId } }) : null
      const body = {
        email: s.email,
        firstName: person?.firstName ?? undefined,
        lastName: person?.lastName ?? undefined,
        jobTitle: person?.jobTitle ?? undefined,
        linkedinUrl: person?.linkedinUrl ?? undefined,
        companyName: lead.brand.name,
        ...(s.variables as Record<string, string>),
      }
      let lemlistLeadId: string | null = null
      try {
        // No lemlist deduplicate: the same email may be in other campaigns. The same campaign twice is refused
        // before this (pushIn), and lemlist's own "already in this campaign" is handled below.
        const r = await this.lemlist.call<{ _id?: string }>("POST", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}/leads/`, body)
        lemlistLeadId = r?._id ?? null
      } catch (e) {
        if (!(e instanceof LemlistError && e.status === 400 && /ALREADY_IN_CAMPAIGN|already in (the|this) campaign/i.test(`${e.code} ${e.message}`))) throw e
        // Already in this campaign. Through another brand's send: say so, and don't take it over. Otherwise it's an
        // earlier try of this send that got through: that's done, not a second lead.
        const holder = await this.prisma.outreachSend.findFirst({ where: { lemlistCampaignId: c.lemlistCampaignId, email: s.email, id: { not: s.id }, status: { in: ["pushed", "paused"] } } })
        if (holder) {
          const message = `${s.email} is already in the campaign ${c.name}, so it wasn't added again.`
          await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: "failed", error: message } })
          return `Not sent: ${message}`
        }
      }
      // The lead is in: now launch the campaign (it can't run while empty). Paused outreach stays paused.
      const problem = (await this.paused()) ? null : await this.launch(c.lemlistCampaignId)
      if (problem) await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "needs_launch" } })
      else if (c.state !== "ready") await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "ready" } })
      await this.prisma.outreachSend.update({
        where: { id: s.id },
        data: { status: "pushed", error: problem ? `In lemlist, but the campaign didn't launch (${problem}). Open ${c.name} in lemlist and click Launch.` : null, lemlistCampaignId: c.lemlistCampaignId, lemlistLeadId, pushedAt: new Date() },
      })
      return problem ? `Added to ${c.name}; launch it in lemlist (${problem}).` : `Added to ${c.name} and launched.`
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      const final = e instanceof LemlistError && [400, 401, 403, 404, 409].includes(e.status)
      await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: final ? "failed" : "queued", error: final && e instanceof LemlistError && e.status === 409 ? `${s.email} is already in another lemlist campaign, so it wasn't added again.` : message.slice(0, 500) } })
      if (final) return `Not sent: ${message}`
      throw e
    }
  }

  private sendView(s: { id: string; kind: string; status: string; error: string | null; templateName: string; version: number; email: string; pushedAt: Date | null; createdAt: Date }) {
    return { id: s.id, kind: s.kind, status: s.status, error: s.error, template: `${s.templateName} v${s.version}`, email: s.email, pushedAt: s.pushedAt, createdAt: s.createdAt }
  }

  // ================================================================ Webhook

  /** Saves the raw event (once) and queues it. Refused without the shared secret. */
  async receive(body: unknown) {
    const secret = appConfig().lemlist.webhookSecret
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>
    const given = typeof b.secret === "string" ? b.secret : ""
    if (!secret || given.length !== secret.length || !timingSafeEqual(Buffer.from(given), Buffer.from(secret))) throw forbidden("Bad webhook secret.")
    const activityId = typeof b._id === "string" ? b._id.slice(0, 100) : ""
    const type = typeof b.type === "string" ? b.type.slice(0, 60) : ""
    if (!activityId || !type) throw badRequest("Not a lemlist event.")
    // The webhook hears every campaign in the lemlist team (other people's too). Only ATM's own campaigns are
    // kept; anything else is answered OK and not stored.
    const campaignId = typeof b.campaignId === "string" ? b.campaignId : ""
    if (!campaignId || !(await this.prisma.lemlistCampaign.findUnique({ where: { lemlistCampaignId: campaignId }, select: { id: true } }))) return { ok: true, ignored: true }
    const { secret: _drop, ...payload } = b
    const occurred = typeof b.createdAt === "string" && Number.isFinite(Date.parse(b.createdAt)) ? new Date(b.createdAt) : null
    try {
      await this.prisma.$transaction(async (tx) => {
        const e = await tx.lemlistEvent.create({
          data: {
            activityId,
            type,
            campaignId: typeof b.campaignId === "string" ? b.campaignId : null,
            leadEmail: typeof b.leadEmail === "string" ? b.leadEmail.toLowerCase() : typeof b.email === "string" ? b.email.toLowerCase() : null,
            sequenceStep: typeof b.sequenceStep === "number" ? b.sequenceStep : null,
            occurredAt: occurred,
            payload: payload as Prisma.InputJsonValue,
          },
        })
        await this.queue.enqueue("lemlist.event", { eventId: e.id }, { db: tx, maxAttempts: 8 })
      })
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") return { ok: true, duplicate: true }
      throw e
    }
    return { ok: true }
  }

  /** Maps one saved event to the journey. Each event moves a lead at most once (its key is lemlist's activity id). */
  private async eventJob(eventId: string) {
    const e = await this.prisma.lemlistEvent.findUnique({ where: { id: eventId } })
    if (!e || e.status === "done" || e.status === "unmatched") return "Already handled."
    const send = await this.prisma.outreachSend.findFirst({ where: { lemlistCampaignId: e.campaignId ?? "__none__", email: e.leadEmail ?? "__none__" } })
    if (!send) {
      await this.prisma.lemlistEvent.update({ where: { id: e.id }, data: { status: "unmatched", outcome: "Not from a lead the CRM sent.", processedAt: new Date() } })
      return "Unmatched."
    }
    const MOVE: Record<string, string> = {
      emailsReplied: "reply_received",
      emailsUnsubscribed: "unsubscribed",
      emailsBounced: "bounced",
      // Marked on the reply in lemlist (Interested / Not interested).
      emailsInterested: "marked_interested",
      interested: "marked_interested",
      emailsNotInterested: "marked_not_interested",
      notInterested: "marked_not_interested",
    }
    const move = e.type === "emailsSent" && (e.sequenceStep ?? 0) === 0 && send.kind === "sequence" ? "email_sent" : (MOVE[e.type] ?? null)
    const DONE: Record<string, string> = {
      email_sent: "Moved to Contacted.",
      reply_received: "Flagged: Reply received.",
      marked_interested: "Moved to Warm (interested).",
      marked_not_interested: "Disqualified (not interested); its emails are stopped.",
    }
    let outcome = "Recorded on the timeline."
    if (move) {
      try {
        const r = (await this.journey.event(send.leadId, { type: move, eventKey: `lemlist:${e.activityId}`, note: `lemlist: ${eventLabel(e.type)}${e.sequenceStep !== null ? ` (email ${e.sequenceStep + 1})` : ""}` }, null, null)) as { ignored?: boolean }
        outcome = r.ignored ? "Already applied." : (DONE[move] ?? "Moved to Suppressed.")
      } catch (err) {
        outcome = `Recorded (no move: ${err instanceof Error ? err.message : String(err)})`
      }
      if (move === "bounced" && send.personId) await this.prisma.person.update({ where: { id: send.personId }, data: { emailStatus: "bounced" } }).catch(() => undefined)
    }
    await this.prisma.lemlistEvent.update({ where: { id: e.id }, data: { status: "done", outcome: outcome.slice(0, 500), sendId: send.id, leadId: send.leadId, brandId: send.brandId, processedAt: new Date() } })
    return outcome
  }

  // ================================================================ The brand's timeline

  async forBrand(brandId: string) {
    const [sends, events] = await Promise.all([
      this.prisma.outreachSend.findMany({ where: { brandId }, orderBy: { createdAt: "desc" } }),
      this.prisma.lemlistEvent.findMany({ where: { brandId }, orderBy: { receivedAt: "desc" }, take: 200 }),
    ])
    const lead = await this.prisma.lead.findFirst({ where: { brandId, closedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, stage: true, lane: true } })
    return {
      openLead: lead,
      sends: sends.map((s) => this.sendView(s)),
      events: events.map((e) => ({ id: e.id, type: e.type, label: eventLabel(e.type), step: e.sequenceStep !== null ? e.sequenceStep + 1 : null, email: e.leadEmail, at: e.occurredAt ?? e.receivedAt, outcome: e.outcome, status: e.status })),
    }
  }
}
