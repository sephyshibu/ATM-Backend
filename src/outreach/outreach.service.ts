import { timingSafeEqual } from "node:crypto"

import { Injectable, Logger, OnModuleInit } from "@nestjs/common"
import type { Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, forbidden, notFound } from "../common/errors"
import { actorLabel as actorLabelOf, type RequestUser } from "../common/request-user"
import { appConfig } from "../config"
import { clockIn, zoneFor, type ContactZone } from "../common/timezones"
import { localDate, zonedToUtc } from "../jobs/clock"
import { JobQueue } from "../jobs/job-queue.service"
import { WorkTimeService } from "../jobs/work-time.service"
import { JourneyService } from "../leads/journey.service"
import { PrismaService } from "../prisma/prisma.service"
import { bookingVariant, parseVariant, type StageAction } from "../pipelines/pipeline-rules"
import { toEmailHtml } from "../templates/content-check"
import { TemplatesService } from "../templates/templates.service"
import { EmailCheckPending, EmailCheckService } from "./email-check.service"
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
/** The quiet period's own pause (Configuration → Quiet period), kept apart from "Pause all outreach". */
const QUIET_KEY = "outreach.quiet"
const showDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
/** Every email sequence waits for review (Review & launch) before anything goes to lemlist. */
export class AwaitingReview extends Error {}
const KIND_TITLE: Record<Kind, string> = { sequence: "outreach", booking: "booking emails", nurture: "nurture emails", step: "step emails" }
/** Nothing goes to lemlist in the quiet period: automatic sends wait for the resume day. */
export class QuietPeriod extends Error {
  constructor(readonly resume: string) {
    super(`Quiet period: nothing is sent to lemlist until ${showDay(resume)} (Configuration → Quiet period).`)
  }
}
const SENDER_KEY = "lemlist.sender"
/** The CRM's sender: a lemlist user and, when picked, the one mailbox that sends (null: any of theirs). */
type Sender = { userId: string; name: string; email: string; mailboxId?: string | null; mailboxEmail?: string | null }
/** The default LinkedIn account for LinkedIn steps: a lemlist team member with LinkedIn connected. */
const LINKEDIN_KEY = "lemlist.linkedin_sender"
type LinkedinSender = { userId: string; name: string; email: string }
export type LinkedinAccount = { userId: string; name: string; email: string; problem: string | null; blocking: boolean }
type SenderListItem = {
  userId: string
  name?: string
  email?: string
  channels?: { type: string; id?: string; label?: string; diagnostics?: { type: string; code?: string; message?: string; channelType?: string }[] }[]
  diagnostics?: { type: string; code?: string; message?: string; channelType?: string }[]
}
type Mailbox = { id: string; email: string; provider: string | null; status: string | null }
const HOOK_KEY = "lemlist.hook"
export const AUTO_KEY = "outreach.auto"
const BOOKING_AUTO_KEY = "outreach.booking_auto"
/** sequence: the outreach emails (Target) · booking: the booking link and reminders (Warm) · nurture: the nurture
 *  series after the booking emails got no booking (a lead in the Nurture lane). */
type Kind = "sequence" | "booking" | "nurture" | "step"
/** step: a custom pipeline step's own sequence ("Send the email sequence" on the step). Its send row is keyed
 *  "step:<stage id>", so each step sends once per lead; its campaigns are separate ("[ATM CRM] Step · …"). */
const STEP_VARIANT = "step"
const stepKey = (stageId: string) => `step:${stageId}`
/** The first words of a reply, from a lemlist "emailsReplied" event (its text, without quoted history), or null. */
function replyExcerpt(payload: unknown) {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>
  const raw = [p.text, p.replyText, p.messageText, p.message, p.body].find((v) => typeof v === "string" && v.trim()) as string | undefined
  if (!raw) return null
  const plain = raw
    .replace(/<br\s*\/?>|<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .split(/\n\s*(On .+wrote:|-{2,}\s*Original Message|From: )/i)[0]
    .split("\n")
    .filter((line) => !line.trim().startsWith(">"))
    .join(" ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return plain ? (plain.length > 300 ? `${plain.slice(0, 300)}…` : plain) : null
}

/** lemlist's "auto-review with open or click tracking needs a custom tracking domain" refusal. */
const needsTrackingDomain = (e: unknown) => e instanceof LemlistError && /AUTO_REVIEW_REQUIRES_CTD|custom tracking domain/i.test(`${e.code ?? ""} ${e.message}`)
const kindOf = (rowKind: string): Kind => (rowKind.startsWith("step:") ? "step" : rowKind === "booking" || rowKind === "nurture" ? rowKind : "sequence")
const variantLabel = (variant: string) => {
  const v = ruleOf(variant)
  return v ? ` · ${v.reminders ? `${v.reminders} reminder${v.reminders === 1 ? "" : "s"}, ${v.waitDays} day${v.waitDays === 1 ? "" : "s"} apart` : "no reminders"}` : ""
}
/**
 * The contact's time zone, when it isn't the company's: "|tz=Asia/Singapore" on the variant. Contacts in another time
 * zone get their own campaign, whose lemlist schedule runs in that time zone, so every email (not just the first)
 * goes in their working hours. Contacts in the company time zone keep the campaigns they always used.
 */
const tzOfVariant = (variant: string) => /\|tz=([^~|]+)/.exec(variant)?.[1] ?? null
const withTz = (variant: string, tz: string | null) => (tz ? `${variant}|tz=${tz}` : variant)
/** The LinkedIn account chosen for the LinkedIn steps, when it isn't the email sender: "|li=usr_…" (its own campaign). */
const liOf = (variant: string) => /(?:^|\|)li=([^~|]+)/.exec(variant)?.[1] ?? null
const campaignName = (kind: Kind, templateName: string, version: number, variant = "") =>
  `[ATM CRM] ${kind === "booking" ? "Booking · " : kind === "nurture" ? "Nurture · " : kind === "step" ? "Step · " : ""}${templateName} · v${version}${variantLabel(variant)}${extraLabel(variant)}${tzOfVariant(variant) ? ` · ${tzOfVariant(variant)}` : ""}`.slice(0, 120)
/**
 * Extra email steps added for a brand at review: "plus:3@2-4" = two more emails: one 3 days after template email 2
 * (placed right after it), one 4 days after the email before it, at the end (no "@": at the end, as before). A
 * different plan needs its own lemlist campaign; brands with the same plan share one (the wording is each lead's own,
 * so the campaign holds no words).
 */
type Plus = { delay: number; after: number | null }
/** A variant's parts: "r2w3|plus:3@1|tz=Asia/Singapore" (the booking rule, the extra emails, the time zone). */
const segsOf = (variant: string) => variant.split("~")[0].split("|")
/** The booking reminder rule ("r2w3") inside a variant, if any. */
const ruleOf = (variant: string) => parseVariant(segsOf(variant).find((x) => /^r\d+w\d+$/.test(x)) ?? "")
const joinVariant = (...parts: string[]) => parts.filter(Boolean).join("|")
const plusVariant = (extras: Plus[], templateSteps: number) =>
  extras.length ? `plus:${extras.map((x) => (x.after == null || x.after >= templateSteps ? `${x.delay}` : `${x.delay}@${x.after}`)).join("-")}` : ""
const parsePlus = (variant: string): Plus[] => {
  const v = segsOf(variant).find((x) => x.startsWith("plus:")) ?? ""
  if (!/^plus:\d+(@\d+)?(-\d+(@\d+)?)*$/.test(v)) return []
  return v.slice(5).split("-").map((part) => {
    const [d, a] = part.split("@")
    return { delay: Number(d), after: a === undefined ? null : Number(a) }
  })
}
const extraLabel = (variant: string) => {
  const n = parsePlus(variant).length
  return n ? ` · +${n} email${n === 1 ? "" : "s"}` : ""
}
/** This brand's own wording for one of the template's emails (step = the template's email number). */
export type StepEdit = { step: number; subject: string; body: string }
type SeqStep = { channel?: string | null; name?: string; delayDays: number; subject: string; body: string }
/** after: how many of the template's emails come before it (1 = right after email 1; empty = at the end). */
export type ExtraStep = { subject: string; body: string; delayDays: number; after?: number | null }
/**
 * The template's steps with the extra emails put in place. The template's own order never changes; each extra goes
 * after the template email it names (0 = before email 1, so it goes on the launch date; none = at the end).
 */
export function placeExtras<T, X>(base: T[], extras: X[], afterOf: (x: X) => number | null | undefined): (T | X)[] {
  const at = (x: X) => {
    const a = afterOf(x)
    return a == null ? base.length : Math.max(0, Math.min(base.length, Math.round(a)))
  }
  const out: (T | X)[] = []
  for (let i = 0; i <= base.length; i++) {
    if (i > 0) out.push(base[i - 1])
    out.push(...extras.filter((x) => at(x) === i))
  }
  return out
}
/**
 * The waits when extra emails come before the template's email 1: the first email goes on the launch date, and each
 * of those leading extras' days is the wait before the email after it (so email 1 follows the extra by those days).
 */
export function leadWaits<T extends { delayDays: number }>(steps: T[], isExtra: (s: T) => boolean): T[] {
  let m = 0
  while (m < steps.length && isExtra(steps[m])) m++
  if (!m) return steps
  return steps.map((s, i) => (i === 0 ? { ...s, delayDays: 0 } : i <= m ? { ...s, delayDays: steps[i - 1].delayDays } : s))
}
/** Where a lead must be to get each kind: the outreach sequence at Target, the booking emails at Warm. */
const STAGE_FOR: Record<Kind, string> = { sequence: "target", booking: "warm", nurture: "warm", step: "custom" }
/** Where a lead must be for each kind: at its stage with no side lane, or (nurture) in the Nurture lane. */
const isAt = (kind: Kind, l: { stage: string; lane: string | null }) => (kind === "nurture" ? l.lane === "nurture" : kind === "step" ? !l.lane && l.stage !== "sql" : l.stage === STAGE_FOR[kind] && !l.lane)
const KIND_WORDS: Record<Kind, string> = { sequence: "outreach", booking: "booking emails", nurture: "nurture emails", step: "step emails" }
const AUTO_LABEL = "System (send automatically)"

/** Plain text → simple email HTML (the same function the content check shows, so what's checked is what's sent). */
const toHtml = toEmailHtml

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
  linkedinVisitDone: "LinkedIn profile visited",
  linkedinVisitFailed: "LinkedIn visit failed",
  linkedinInviteDone: "LinkedIn request sent",
  linkedinInviteFailed: "LinkedIn request failed",
  linkedinInviteAccepted: "Connected on LinkedIn",
  linkedinSent: "LinkedIn message sent",
  linkedinSendFailed: "LinkedIn message failed",
  linkedinOpened: "LinkedIn message seen",
  linkedinReplied: "Replied on LinkedIn",
  linkedinInterested: "Marked interested (LinkedIn)",
  linkedinNotInterested: "Marked not interested (LinkedIn)",
  linkedinWithdrawInvitationDone: "LinkedIn request withdrawn",
}
/** lemlist events that are a first touch: the lead moves from Target to Contacted on whichever comes first. */
const FIRST_TOUCH = ["emailsSent", "linkedinInviteDone", "linkedinSent"]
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
    private readonly emailCheck: EmailCheckService,
  ) {}

  onModuleInit() {
    this.queue.register("lemlist.push", "Send a lead to lemlist", (p) => this.pushJob(String(p.sendId ?? "")))
    this.queue.register("outreach.release", "Launch a reviewed lead on its launch date", (p) => this.releaseJob(String(p.releaseId ?? ""), Number(p.token ?? -1)))
    this.queue.register("lemlist.event", "Apply a lemlist event", (p) => this.eventJob(String(p.eventId ?? "")))
    this.queue.register("lemlist.pause_company", "Pause a company's leads in lemlist", (p) => this.pauseCompanyJob(String(p.organisationId ?? "")))
    this.queue.register("lemlist.auto_push", "Send a lead that reached Target to lemlist", (p) => this.autoPushJob(String(p.leadId ?? ""), "sequence", p.manual === true, null, Number(p.waits ?? 0)))
    this.queue.register("lemlist.booking_push", "Send the booking emails to an interested lead", (p) => this.autoPushJob(String(p.leadId ?? ""), "booking", p.manual === true, null, Number(p.waits ?? 0)))
    this.queue.register("lemlist.nurture_push", "Send the nurture emails to a lead moved to Nurture", (p) => this.autoPushJob(String(p.leadId ?? ""), "nurture", p.manual === true, null, Number(p.waits ?? 0)))
    this.queue.register("lemlist.no_booking_check", "Move leads that didn't book after the reminders to Nurture", () => this.noBookingCheck())
    this.queue.addSchedule({ name: "lemlist.no_booking_check", label: "Daily check: no booking after the reminders", timeSetting: "jobs.lanes_tick_time", defaultTime: "06:00" })
    this.queue.register("lemlist.step_push", "Send a pipeline step's email sequence", (p) => this.autoPushJob(String(p.leadId ?? ""), "step", p.manual === true, String(p.stageId ?? ""), Number(p.waits ?? 0)))
    this.queue.register("lemlist.no_reply_check", "Move leads whose sequence got no reply (the Target stage's rule)", () => this.noReplyCheck())
    this.queue.addSchedule({ name: "lemlist.no_reply_check", label: "Daily check: no reply after the sequence", timeSetting: "jobs.lanes_tick_time", defaultTime: "06:00" })
    this.queue.register("lemlist.stop_lead", "Stop a lead's lemlist emails", (p) => this.stopLeadJob(String(p.leadId ?? ""), String(p.why ?? "")))
    this.queue.register("lemlist.pause_all", "Pause or resume every ATM campaign in lemlist", (p) => this.pauseAllJob(p.paused === true))
    this.queue.register("outreach.quiet_check", "Quiet period: pause the ATM campaigns in lemlist, or start them again", () => this.quietCheck())
    this.queue.addSchedule({ name: "outreach.quiet_check", label: "Daily check: quiet period (pause or resume lemlist)", timeSetting: "jobs.quiet_check_time", defaultTime: "00:05" })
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
      this.state<Sender>(SENDER_KEY),
      this.state<{ id: string; targetUrl: string; createdAt: string }>(HOOK_KEY),
      this.prisma.lemlistCampaign.findMany({ orderBy: { createdAt: "desc" }, take: 50 }),
      this.prisma.outreachSend.groupBy({ by: ["status"], _count: true }),
      this.prisma.lemlistEvent.findMany({ orderBy: { receivedAt: "desc" }, take: 30 }),
    ])
    let team: { name: string; users: { userId: string; name: string; email: string; mailboxes: Mailbox[] }[] } | null = null
    let connectionError: string | null = null
    if (this.lemlist.configured) {
      try {
        const t = await this.lemlist.call<{ name?: string; users?: { userId: string; name?: string; email?: string }[] }>("GET", "/team", undefined, { version: "v2" })
        const users = []
        for (const u of t.users ?? []) users.push({ userId: u.userId, name: u.name ?? u.email ?? u.userId, email: u.email ?? "", mailboxes: await this.mailboxesOf(u.userId) })
        team = { name: t.name ?? "lemlist", users }
      } catch (e) {
        connectionError = e instanceof Error ? e.message : String(e)
      }
    }
    const brandNames = await this.prisma.brand.findMany({ where: { id: { in: recent.map((e) => e.brandId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })
    let linkedinAccounts: LinkedinAccount[] = []
    let linkedinError: string | null = null
    if (this.lemlist.configured && !connectionError) {
      try {
        linkedinAccounts = await this.linkedinAccounts()
      } catch (e) {
        linkedinError = e instanceof Error ? e.message : String(e)
      }
    }
    return {
      linkedinSender: await this.state<LinkedinSender>(LINKEDIN_KEY),
      linkedinAccounts,
      linkedinError,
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

  /** A lemlist user's connected mailboxes (the addresses that can send). Empty when lemlist doesn't say. */
  private async mailboxesOf(userId: string): Promise<Mailbox[]> {
    try {
      const u = await this.lemlist.call<{ mailboxes?: { _id: string; email?: string; provider?: string; status?: string }[] }>("GET", `/users/${encodeURIComponent(userId)}`)
      return (u.mailboxes ?? []).filter((m) => m._id && m.email).map((m) => ({ id: m._id, email: m.email!, provider: m.provider ?? null, status: m.status ?? null }))
    } catch {
      return []
    }
  }

  /**
   * The lemlist user, and the one mailbox of theirs, that send ATM's campaigns. Without a mailbox lemlist uses every
   * healthy mailbox of the user. Saving also switches the CRM's own campaigns ([ATM CRM] …) to it; nobody else's.
   */
  async setSender(userId: string, mailboxId: string | null, me: RequestUser, ip: string | null) {
    const t = await this.lemlist.call<{ users?: { userId: string; name?: string; email?: string }[] }>("GET", "/team", undefined, { version: "v2" })
    const u = (t.users ?? []).find((x) => x.userId === userId)
    if (!u) throw badRequest("That person isn't in your lemlist team.")
    let mailbox: Mailbox | null = null
    if (mailboxId) {
      mailbox = (await this.mailboxesOf(u.userId)).find((m) => m.id === mailboxId) ?? null
      if (!mailbox) throw badRequest("That mailbox isn't connected to this person in lemlist.")
    }
    const value: Sender = { userId: u.userId, name: u.name ?? u.email ?? u.userId, email: u.email ?? "", mailboxId: mailbox?.id ?? null, mailboxEmail: mailbox?.email ?? null }
    await this.prisma.$transaction(async (tx) => {
      await this.setState(tx, SENDER_KEY, value, me.email)
      await this.audit.record({ actor: me, section: SECTION, action: `Set the lemlist sender to ${value.name}${value.mailboxEmail ? `, sending from ${value.mailboxEmail}` : " (any of their mailboxes)"}`, entityType: "integration", entityId: SENDER_KEY, ip }, tx)
    })
    // The CRM's existing campaigns follow (each one's sender pool is replaced; contacted leads keep theirs in lemlist).
    const camps = await this.prisma.lemlistCampaign.findMany({ where: { state: { in: ["ready", "paused", "needs_launch"] } } })
    const failed: string[] = []
    for (const c of camps) {
      try {
        const v = await this.prisma.emailTemplateVersion.findUnique({ where: { id: c.templateVersionId }, select: { steps: true } })
        await this.applySender(c.lemlistCampaignId, value, !c.variant.startsWith("r") && !liOf(c.variant) && ((v?.steps ?? []) as { channel?: string }[]).some((x) => (x.channel ?? "email") !== "email"))
      } catch (e) {
        if (e instanceof LemlistError && e.status === 404) continue
        failed.push(`${c.name}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return { ...(await this.status()), switched: camps.length - failed.length, failed }
  }

  /**
   * The team members with a LinkedIn account connected in lemlist (lemlist's sender list), with any problem lemlist
   * reports on it (a disconnected account blocks sending; a warning doesn't).
   */
  async linkedinAccounts(): Promise<LinkedinAccount[]> {
    if (!this.lemlist.configured) return []
    const r = await this.lemlist.call<{ data?: { senders?: SenderListItem[] }; senders?: SenderListItem[] }>("GET", "/senders")
    const senders = r?.data?.senders ?? r?.senders ?? []
    return senders.flatMap((x) => {
      const ch = (x.channels ?? []).find((c) => c.type === "linkedin")
      if (!ch) return []
      const diags = [...(ch.diagnostics ?? []), ...(x.diagnostics ?? []).filter((d) => !d.channelType || d.channelType === "linkedin")]
      const bad = diags.find((d) => d.type === "error") ?? diags.find((d) => d.type === "warning")
      return [{ userId: x.userId, name: x.name || x.email || x.userId, email: x.email ?? "", problem: bad ? bad.message || bad.code || "lemlist reports a problem" : null, blocking: diags.some((d) => d.type === "error") }]
    })
  }

  /** The default LinkedIn account (Settings → Outreach), or null: the email sender's own LinkedIn. */
  async linkedinDefault() {
    return this.state<LinkedinSender>(LINKEDIN_KEY)
  }

  /** The default LinkedIn account for LinkedIn steps. New campaigns use it; a review can pick another per brand. */
  async setLinkedinSender(userId: string | null, me: RequestUser, ip: string | null) {
    if (!userId) {
      await this.prisma.$transaction(async (tx) => {
        await tx.integrationState.deleteMany({ where: { key: LINKEDIN_KEY } })
        await this.audit.record({ actor: me, section: SECTION, action: "LinkedIn steps: back to the email sender's own LinkedIn", entityType: "integration", entityId: LINKEDIN_KEY, ip }, tx)
      })
      return this.status()
    }
    const a = (await this.linkedinAccounts()).find((x) => x.userId === userId)
    if (!a) throw badRequest("That person has no LinkedIn account connected in lemlist.")
    const value: LinkedinSender = { userId: a.userId, name: a.name, email: a.email }
    await this.prisma.$transaction(async (tx) => {
      await this.setState(tx, LINKEDIN_KEY, value, me.email)
      await this.audit.record({ actor: me, section: SECTION, action: `LinkedIn steps: from ${a.name}'s LinkedIn by default`, entityType: "integration", entityId: LINKEDIN_KEY, ip }, tx)
    })
    return this.status()
  }

  /**
   * Makes one LinkedIn account do every LinkedIn step of a campaign (lemlist's "Set Step Sender"). Needs lemlist's
   * Email Pro plan or higher.
   */
  private async setLinkedinStepSender(lemlistCampaignId: string, userId: string) {
    const seqs = await this.lemlist.call<Record<string, { _id: string; level: number; steps?: { _id?: string; type: string }[] }>>("GET", `/campaigns/${encodeURIComponent(lemlistCampaignId)}/sequences`)
    const main = Object.values(seqs ?? {}).find((x) => x.level === 0)
    if (!main) return
    for (const step of main.steps ?? []) {
      if (!step._id || !step.type.toLowerCase().startsWith("linkedin")) continue
      try {
        await this.lemlist.call("PUT", `/sequences/${encodeURIComponent(main._id)}/steps/${encodeURIComponent(step._id)}/sender`, { userId, channel: { type: "linkedin", id: userId } })
      } catch (e) {
        if (e instanceof LemlistError && e.status === 402) throw new Error("lemlist's plan doesn't allow choosing the LinkedIn account for a step (it needs Email Pro or higher).")
        throw e
      }
    }
  }

  /** Puts the sender (and their chosen mailbox) on a campaign: lemlist's sender pool, replaced. */
  private async applySender(lemlistCampaignId: string, sender: Sender, linkedin = false) {
    // With LinkedIn steps, the sender's LinkedIn account sends them (lemlist picks it: no id for LinkedIn).
    if (sender.mailboxId) await this.lemlist.call("PUT", `/campaigns/${encodeURIComponent(lemlistCampaignId)}/senders`, { senders: [{ userId: sender.userId, channels: [{ type: "email", id: sender.mailboxId }, ...(linkedin ? [{ type: "linkedin" }] : [])] }] })
    else await this.lemlist.call("PATCH", `/campaigns/${encodeURIComponent(lemlistCampaignId)}`, { sendUserIds: [sender.userId] })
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

  // ================================================================ Quiet period

  /** Today's quiet period (company time zone), or null. */
  async quietToday() {
    return this.workTime.quietOn(localDate(new Date(), await this.workTime.timezone()))
  }

  /**
   * Daily (just after midnight, and when the backend starts late): in the quiet period, every running ATM campaign is
   * paused in lemlist; on the resume day they start again and each contact carries on from where it stopped.
   * Campaigns someone paused with "Pause all outreach" stay paused until that is resumed.
   */
  private async quietCheck() {
    const quiet = await this.quietToday()
    const st = await this.state<{ on: boolean }>(QUIET_KEY)
    if (quiet) {
      const campaigns = await this.prisma.lemlistCampaign.findMany({ where: { state: { in: ["ready", "needs_launch"] } } })
      let n = 0
      for (const c of campaigns) {
        await this.lemlist.call("POST", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}/pause`)
        await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "quiet" } })
        n++
      }
      if (!st?.on) {
        await this.setState(this.prisma, QUIET_KEY, { on: true, from: quiet.from, resume: quiet.resume, at: new Date().toISOString() }, AUTO_LABEL)
        await this.audit.record({ actor: { label: AUTO_LABEL }, section: SECTION, action: `Quiet period started: ${n} campaign${n === 1 ? "" : "s"} paused in lemlist until ${showDay(quiet.resume)}`, entityType: "integration", entityId: QUIET_KEY, ip: null })
      }
      return `Quiet period until ${showDay(quiet.resume)}: ${n} campaign${n === 1 ? "" : "s"} paused.`
    }
    const held = await this.prisma.lemlistCampaign.findMany({ where: { state: "quiet" } })
    if (!held.length && !st?.on) return "Not in the quiet period."
    const manual = await this.paused()
    const problems: string[] = []
    for (const c of held) {
      if (manual) {
        await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "paused" } })
        continue
      }
      const problem = await this.launch(c.lemlistCampaignId)
      if (problem) {
        problems.push(`${c.name}: ${problem}`)
        continue
      }
      await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "ready" } })
    }
    await this.setState(this.prisma, QUIET_KEY, { on: false, at: new Date().toISOString() }, AUTO_LABEL)
    await this.audit.record({ actor: { label: AUTO_LABEL }, section: SECTION, action: manual ? `Quiet period over: ${held.length} campaign(s) stay paused ("Pause all outreach" is on)` : `Quiet period over: ${held.length - problems.length} campaign(s) started again in lemlist`, entityType: "integration", entityId: QUIET_KEY, reason: problems.join("\n") || null, ip: null })
    if (problems.length) throw new Error(problems.join("; "))
    return manual ? `${held.length} campaign(s) stay paused (Pause all is on).` : `${held.length} campaign(s) started again.`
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
    try {
      return (await this.pushIn(leadId, me, ip, kind)).send
    } catch (e) {
      if (e instanceof QuietPeriod) throw badRequest(e.message)
      if (e instanceof AwaitingReview) return { waiting: true, message: e.message }
      // Waiting for the email check: not an error. The send is queued to go by itself once the check passes.
      if (!(e instanceof EmailCheckPending)) throw e
      await this.retryAfterCheck(leadId, kind, true, null, 0, me.id)
      return { waiting: true, message: e.message }
    }
  }

  /** The job that sends `kind` for a lead, again in a minute: a send waiting for its email check. */
  private async retryAfterCheck(leadId: string, kind: Kind, manual: boolean, stageId: string | null, waits: number, createdById: string | null = null, runAt?: Date) {
    const job = kind === "booking" ? "lemlist.booking_push" : kind === "nurture" ? "lemlist.nurture_push" : kind === "step" ? "lemlist.step_push" : "lemlist.auto_push"
    await this.queue.enqueue(job, { leadId, manual, waits: waits + 1, ...(stageId ? { stageId } : {}) }, { runAt: runAt ?? new Date(Date.now() + 60_000), maxAttempts: 3, createdById })
  }

  /** The push itself. `me` is null when "Send automatically" sends it. `already` = it was in lemlist (or queued) before. */
  private async pushIn(leadId: string, me: RequestUser | null, ip: string | null, kind: Kind = "sequence", stageId: string | null = null) {
    if (!this.lemlist.configured) throw badRequest("lemlist isn't connected: add LEMLIST_API_KEY to the backend .env.")
    if (!(await this.state(SENDER_KEY))) throw badRequest("Pick the lemlist sender first (Settings → Outreach).")
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { brand: { include: { organisation: true } } } })
    if (!lead) throw notFound("That lead")
    if (kind === "step" && (!stageId || lead.pipelineStageId !== stageId || !isAt(kind, lead))) throw badRequest(`${lead.brand.name} isn't at that pipeline step any more, so its emails aren't sent.`)
    if (!isAt(kind, lead))
      throw badRequest(kind === "booking" ? `${lead.brand.name} isn't at Warm (an Interested reply), so the booking emails can't be sent.` : kind === "nurture" ? `${lead.brand.name} isn't in Nurture, so the nurture emails can't be sent.` : `${lead.brand.name} isn't at Target, so it can't be sent.`)
    if (lead.brand.organisation.excluded) throw badRequest(`${lead.brand.organisation.name} is excluded.`)
    if (lead.brand.organisation.outreachStoppedAt) throw badRequest(`Outreach to ${lead.brand.organisation.name} is stopped.`)
    const rowKind = kind === "step" ? stepKey(stageId!) : kind
    const existing = await this.prisma.outreachSend.findUnique({ where: { leadId_kind: { leadId, kind: rowKind } } })
    if (existing && existing.status !== "failed") return { send: this.sendView(existing), already: true, campaign: campaignName(kind, existing.templateName, existing.version, existing.variant) }
    // Review before sending, for every email sequence: nothing goes to lemlist without someone with "Approve the weekly
    // batch" approving it on Review & launch. Automatic sends go on the launch date; an approver may send a scheduled
    // one early by hand. Without an approval, a send only opens the review.
    const release = await this.prisma.outreachRelease.findFirst({ where: { leadId, kind: rowKind, status: { in: ["review", "scheduled"] } }, orderBy: { createdAt: "desc" } })
    if (!release || release.status === "review") {
      if (!release) {
        await this.prisma.outreachRelease.create({ data: { leadId, brandId: lead.brandId, kind: rowKind, stageId: kind === "step" ? stageId : null, status: "review", note: me ? `Sent for review by ${actorLabelOf(me)}` : null } })
        await this.audit.record({ actor: me ?? { label: AUTO_LABEL }, section: SECTION, action: `${lead.brand.name}: ${KIND_TITLE[kind]} waiting for review before sending`, entityType: "lead", entityId: leadId, ip })
      }
      throw new AwaitingReview(`${lead.brand.name}'s ${KIND_TITLE[kind]} ${release ? "are" : "went"} on Review & launch: open it there, read the emails, pick the launch date and approve.`)
    }
    // Reviews open even while outreach is paused or quiet; sending waits.
    if (await this.paused()) throw badRequest("All outreach is paused (Settings → Outreach).")
    const quiet = await this.quietToday()
    if (quiet) throw new QuietPeriod(quiet.resume)
    const extra = ((release?.extraSteps ?? []) as ExtraStep[]).filter((x) => x && (x.subject || x.body))
    // The lead's pipeline stage may name the template and, for booking emails, the reminder rule.
    const act = kind === "step" ? await this.stepAction(stageId!) : await this.stageAction(lead.pipelineId, kind)
    if (kind === "step" && !act) throw badRequest("That pipeline step sends no email sequence.")
    let variant = act?.type === "booking_emails" && kind === "booking" ? bookingVariant(act) : kind === "step" ? STEP_VARIANT : ""
    // Nurture: the outreach-sequence template the Warm stage names for it.
    const nurtureTemplate = kind === "nurture" && act?.type === "booking_emails" ? act.nurtureTemplate : null
    if (kind === "nurture" && (!nurtureTemplate || nurtureTemplate === "none")) throw badRequest(`${lead.brand.name}'s pipeline sends no nurture emails.`)
    const p = await this.templates.forPush(
      lead.brandId,
      kind === "booking" ? "booking" : "sequence",
      release?.templateId ? release.templateId : kind === "nurture" ? nurtureTemplate : act && (act.type === "email_sequence" || act.type === "booking_emails") && act.template !== "matrix" ? act.template : null,
    )
    if (!p.ok) throw badRequest(`${lead.brand.name} can't be sent yet: ${p.problems.join(" ")}`)
    // The contact's time zone: the launch date's working day starts in their time zone, not the company's.
    const zone = await this.zoneOfPerson(p.contact.id)
    if (!me && release.launchDate) {
      const at = await this.launchAt(release.launchDate, zone.tz)
      if (at.getTime() > Date.now() + 60_000) throw new Error(`${lead.brand.name} is scheduled for ${release.launchDate}, ${clockIn(at, zone.tz).time} ${zone.tz} time.`)
    }
    // Booking emails as sent: email 1, then the reminder once per reminder, each after the wait.
    if (kind === "booking") p.steps = this.expandBooking(p.steps, ruleOf(variant), await this.bookingWait(ruleOf(variant)))
    // The review's choices: this brand's own wording, the extra emails in their places, threaded subjects.
    const edits = ((release?.stepEdits ?? []) as StepEdit[]).filter((e) => e && (e.subject || e.body))
    if (extra.length || edits.length) {
      const templateSteps = p.steps.length
      const r = await this.reviewedSteps(lead.brandId, p.steps, extra, edits)
      if (r.missing.length) throw badRequest(`${lead.brand.name}'s reviewed emails have empty fields: ${r.missing.join(", ")}.`)
      if (r.steps.length > 15) throw badRequest("A sequence can have at most 15 steps, extra emails included.")
      p.steps = r.steps
      if (extra.length) variant = joinVariant(variant, plusVariant(extra.map((e) => ({ delay: Math.max(1, Math.round(e.delayDays || 1)), after: e.after ?? null })), templateSteps))
    }
    if (zone.tz !== (await this.workTime.timezone())) variant = withTz(variant, zone.tz)
    // LinkedIn steps: the account chosen at review, else Settings → Outreach's default. Another person than the email
    // sender gets its own campaign, whose LinkedIn steps that account does.
    if (p.steps.some((x) => ((x as { channel?: string | null }).channel ?? "email") !== "email")) {
      const li = release.linkedinSenderId ?? (await this.linkedinDefault())?.userId ?? null
      const emailSender = await this.state<Sender>(SENDER_KEY)
      if (li && li !== emailSender?.userId) variant = joinVariant(variant, `li=${li}`)
    }
    const email = p.contact.email!.trim().toLowerCase()
    // One email, one brand: never sent for a second brand, whatever the campaign (another contact may hold the same
    // email from before this rule, or the email was sent for a brand it has since left).
    // Sends for another brand count only while that brand still has a live contact with this email: once the email is
    // changed or the contact unlinked there, the address is free for this brand.
    const sentFor = await this.prisma.outreachSend.findMany({ where: { email, brandId: { not: lead.brandId }, status: { in: ["queued", "pushed", "paused"] } }, orderBy: { createdAt: "asc" }, select: { brandId: true } })
    const stillHeld = sentFor.length ? await this.prisma.brand.findFirst({ where: { id: { in: sentFor.map((x) => x.brandId) }, archivedAt: null, people: { some: { removedAt: null, person: { email, archivedAt: null } } } }, select: { id: true } }) : null
    const sentElsewhere = stillHeld ? { brandId: stillHeld.id } : null
    const onElsewhere = sentElsewhere ? null : await this.prisma.person.findFirst({ where: { email, archivedAt: null, id: { not: p.contact.id }, brands: { some: { removedAt: null, brandId: { not: lead.brandId }, brand: { archivedAt: null } } } }, select: { firstName: true, lastName: true, brands: { where: { removedAt: null, brand: { archivedAt: null } }, select: { brand: { select: { name: true } } }, take: 1 } } })
    if (sentElsewhere || onElsewhere) {
      const where = sentElsewhere ? `was already sent to lemlist for ${(await this.prisma.brand.findUnique({ where: { id: sentElsewhere.brandId }, select: { name: true } }))?.name ?? "another brand"}` : `is also the email of ${`${onElsewhere!.firstName} ${onElsewhere!.lastName}`.trim()} on ${onElsewhere!.brands[0]?.brand.name ?? "another brand"}`
      throw badRequest(`${email} ${where}. One email can only be on one brand, so it isn't sent for ${lead.brand.name}. Give this contact their own email.`)
    }
    // The address check (lemlist): undeliverable is never sent; without a fresh result, the send waits for one.
    const checked = await this.emailCheck.gate(p.contact.id)
    if (checked.state === "undeliverable") throw badRequest(`lemlist's check says ${email} is undeliverable, so nothing is sent to it. Fix ${p.contact.name}'s email, then use Check email on the contact.`)
    if (checked.state === "pending") throw new EmailCheckPending(`Checking ${email} with lemlist first (usually a minute or two); it's sent by itself once the check passes.`)
    // One email can be in several campaigns (an Entry brand and an Expansion brand get different templates), but
    // never twice in the same campaign: lemlist keeps one lead per email per campaign.
    // A twin doesn't count when its campaign was deleted or archived in lemlist (the lead is no longer in it), or when
    // its brand's contact no longer has this email (changed or unlinked there).
    const twins = await this.prisma.outreachSend.findMany({ where: { email, kind: rowKind, templateVersionId: p.versionId, variant, leadId: { not: leadId }, status: { in: ["queued", "pushed", "paused"] } }, orderBy: { createdAt: "asc" } })
    let twin: (typeof twins)[number] | null = null
    for (const t of twins) {
      const held = await this.prisma.brand.findFirst({ where: { id: t.brandId, archivedAt: null, people: { some: { removedAt: null, person: { email, archivedAt: null } } } }, select: { id: true } })
      if (!held) continue
      if (t.lemlistCampaignId && (await this.retireIfGone(t.lemlistCampaignId))) continue
      twin = t
      break
    }
    if (twin) {
      const other = await this.prisma.brand.findUnique({ where: { id: twin.brandId }, select: { name: true } })
      throw badRequest(`${email} is already in the campaign ${campaignName(kind, p.templateName, p.version, variant)} (sent for ${other?.name ?? "another brand"}), so it isn't added again.`)
    }
    const variables: Record<string, string> = { atm_lead_id: lead.id, atm_brand: lead.brand.name }
    // Every email as reviewed (booking: already email 1 + its reminders).
    const steps = p.steps
    steps.forEach((s, i) => {
      // Emails: subject and simple HTML. LinkedIn: plain text (a request's note, or the message).
      if ((s.channel ?? "email") === "email") {
        variables[`atm_subject_${i + 1}`] = s.subject
        variables[`atm_body_${i + 1}`] = toHtml(s.body)
      } else variables[`atm_body_${i + 1}`] = s.body
    })
    const linkedinNote = steps.some((s) => (s.channel ?? "email") !== "email") && !p.contact.linkedinUrl ? `\n${p.contact.name} has no LinkedIn profile: lemlist skips the LinkedIn steps.` : ""
    const send = await this.prisma.$transaction(async (tx) => {
      const data = { brandId: lead.brandId, personId: p.contact.id, email, variant, templateVersionId: p.versionId, templateName: p.templateName, version: p.version, variables, status: "queued", error: null }
      const row = existing ? await tx.outreachSend.update({ where: { id: existing.id }, data }) : await tx.outreachSend.create({ data: { ...data, leadId, kind: rowKind, createdById: me?.id ?? null } })
      if (release) await tx.outreachRelease.update({ where: { id: release.id }, data: { status: "released", releasedAt: new Date(), error: null, ...(me && release.status === "review" ? { approvedById: me.id, approvedByLabel: actorLabelOf(me), approvedAt: new Date() } : {}) } })
      await this.queue.enqueue("lemlist.push", { sendId: row.id }, { db: tx, createdById: me?.id ?? null, maxAttempts: 6 })
      await this.audit.record({ actor: me ?? { label: AUTO_LABEL }, section: SECTION, action: `${lead.brand.name}: ${kind === "sequence" ? "sent to lemlist" : `${KIND_WORDS[kind]} sent to lemlist`} (${p.templateName} v${p.version})`, entityType: "lead", entityId: leadId, after: `To ${p.contact.name} <${email}>${p.usedFallbackOpening ? "\nNo verified touch-one: back-up opening line used." : ""}${checked.note ? `\n${checked.note}` : ""}${linkedinNote}`, ip }, tx)
      return row
    })
    return { send: this.sendView(send), already: false, campaign: campaignName(kind, p.templateName, p.version, variant) }
  }

  /** Booking emails as sent: email 1 on the day, then the reminder (the template's email 2) once per reminder. */
  expandBooking<T extends { delayDays: number; name?: string }>(steps: T[], rule: { reminders: number; waitDays: number } | null, wait: number): T[] {
    if (!steps.length) return steps
    const reminder = steps[1] ?? steps[0]
    const n = rule ? rule.reminders : steps.length > 1 ? 1 : 0
    return [{ ...steps[0], delayDays: 0 }, ...Array.from({ length: n }, (_, i) => ({ ...reminder, delayDays: wait, ...(n > 1 && "name" in reminder ? { name: `Reminder ${i + 1}` } : {}) }))]
  }

  /** The wait before each booking reminder: the pipeline's rule, else the configured working days. */
  async bookingWait(rule: { waitDays: number } | null) {
    return rule ? rule.waitDays : Math.max(1, Number(await this.workTime.setting("booking.reminder_working_days", 3)) || 3)
  }

  /**
   * What a review of `kind` sends for a lead: the template kind, the template the pipeline names (null: the template
   * matrix), and the booking reminder rule.
   */
  async reviewPlan(lead: { pipelineId: string | null }, rowKind: string, stageId: string | null) {
    const kind = kindOf(rowKind)
    const act = kind === "step" ? (stageId ? await this.stepAction(stageId) : null) : await this.stageAction(lead.pipelineId, kind)
    const tplKind = kind === "booking" ? ("booking" as const) : ("sequence" as const)
    const templateId =
      kind === "nurture"
        ? act?.type === "booking_emails" && act.nurtureTemplate && act.nurtureTemplate !== "none"
          ? act.nurtureTemplate
          : null
        : act && (act.type === "email_sequence" || act.type === "booking_emails") && act.template !== "matrix"
          ? act.template
          : null
    const rule = kind === "booking" && act?.type === "booking_emails" ? ruleOf(bookingVariant(act)) : null
    return { kind, tplKind, templateId, rule, wait: kind === "booking" ? await this.bookingWait(rule) : 0 }
  }

  /** Whether a lead is still where `rowKind`'s emails belong (Target, Warm, Nurture, or at that pipeline step). */
  isDue(lead: { stage: string; lane: string | null; closedAt: Date | null; pipelineStageId: string | null }, rowKind: string, stageId: string | null) {
    const kind = kindOf(rowKind)
    if (lead.closedAt) return false
    if (kind === "step") return !!stageId && lead.pipelineStageId === stageId && isAt(kind, lead)
    return isAt(kind, lead)
  }

  /**
   * The outreach sequence as reviewed: the template's emails with this brand's own wording, the extra emails in their
   * places, the waits, and (when an extra email goes first) the reply subjects following that first email's subject.
   */
  async reviewedSteps<T extends SeqStep>(brandId: string, base: T[], extra: ExtraStep[], edits: StepEdit[]) {
    const render = (steps: { subject: string; body: string; delayDays: number }[]) =>
      steps.length ? this.templates.preview("sequence", { brandId, steps: steps.map((x) => ({ channel: "email", subject: x.subject, body: x.body, delayDays: x.delayDays })), openingFallback: "" } as never) : null
    const own = edits.filter((e) => base[e.step - 1] && (base[e.step - 1].channel ?? "email") === "email" && (e.subject || e.body))
    const [ed, ex] = await Promise.all([render(own.map((e) => ({ subject: e.subject, body: e.body, delayDays: base[e.step - 1].delayDays }))), render(extra)])
    const withEdits = base.map((s, i) => {
      const k = own.findIndex((e) => e.step === i + 1)
      const r = k >= 0 ? ed?.steps[k] : null
      return { ...s, ...(r ? { subject: r.subject, body: r.body } : {}), extra: false, edited: !!r, after: null as number | null }
    })
    const extras = (ex?.steps ?? []).map((s, i) => ({ ...withEdits[0], channel: "email", name: `Extra email ${i + 1}`, delayDays: extra[i].delayDays, subject: s.subject, body: s.body, extra: true, edited: false, after: extra[i].after ?? null }))
    const steps = leadWaits(placeExtras(withEdits, extras, (x) => x.after), (x) => x.extra)
    // An extra email first: the template's replies ("Re: …", and its email 1) answer the new first email instead.
    if (steps[0]?.extra) {
      const first = steps[0].subject.replace(/^re:\s*/i, "").trim()
      const tplFirst = base[0]?.subject
      for (let i = 1; i < steps.length; i++) {
        const s = steps[i]
        if ((s.channel ?? "email") !== "email") continue
        if (/^re:/i.test(s.subject) || (!s.extra && !s.edited && s.subject === tplFirst)) steps[i] = { ...s, subject: `Re: ${first}` }
      }
    }
    const missing = [...(ed?.missing ?? []).map((m: string) => `edited emails: ${m}`), ...(ex?.missing ?? []).map((m: string) => `extra emails: ${m}`)]
    const problems: string[] = [...(ed?.problems ?? []), ...(ex?.problems ?? [])]
    return { steps: steps.map((s, i) => ({ ...s, step: i + 1 })), missing, problems }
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
        if (e instanceof EmailCheckPending) await this.retryAfterCheck(id, "sequence", true, null, 0, me.id)
        results.push({ leadId: id, ok: false, already: false, campaign: null, message: e instanceof Error ? e.message : String(e) })
      }
    }
    const campaigns: Record<string, number> = {}
    for (const r of results) if (r.ok && !r.already && r.campaign) campaigns[r.campaign] = (campaigns[r.campaign] ?? 0) + 1
    return { queued: results.filter((r) => r.ok && !r.already).length, already: results.filter((r) => r.already).length, refused: results.filter((r) => !r.ok).length, campaigns, results }
  }

  /** When a launch date's emails go: the start of the working day in the company time zone (or now, if that's past). */
  async launchAt(date: string, contactTz?: string | null) {
    const tz = contactTz || (await this.workTime.timezone())
    const start = String(await this.workTime.setting("company.work_start", "09:00"))
    return zonedToUtc(date, /^\d{2}:\d{2}$/.test(start) ? start : "09:00", tz)
  }

  /** The brand's main contact (whoever the emails go to). */
  async contactIdOf(brandId: string) {
    const b = await this.templates.forBrand(brandId, { kinds: ["sequence"] })
    return b.contact?.id ?? null
  }

  /** A contact's time zone: set on the contact, else their country's, else the company's. */
  async zoneOfPerson(personId: string | null | undefined): Promise<ContactZone> {
    const person = personId ? await this.prisma.person.findUnique({ where: { id: personId }, select: { timezone: true, country: true } }) : null
    return zoneFor(person, await this.workTime.timezone())
  }

  /** A reviewed lead's launch date has come: its outreach goes to lemlist (unless it was changed since approval). */
  private async releaseJob(releaseId: string, token: number) {
    const r = await this.prisma.outreachRelease.findUnique({ where: { id: releaseId } })
    if (!r || r.status !== "scheduled" || r.token !== token) return "Changed or cancelled since it was approved; not sent."
    // A launch date in the quiet period (or reached during it): it moves to the resume day, still approved.
    const quiet = (r.launchDate ? await this.workTime.quietOn(r.launchDate) : null) ?? (await this.quietToday())
    if (quiet) {
      const zone = await this.zoneOfPerson(await this.contactIdOf(r.brandId))
      await this.prisma.outreachRelease.update({ where: { id: releaseId }, data: { launchDate: quiet.resume, error: null } })
      await this.queue.enqueue("outreach.release", { releaseId, token }, { runAt: await this.launchAt(quiet.resume, zone.tz), maxAttempts: 3 })
      await this.audit.record({ actor: { label: AUTO_LABEL }, section: SECTION, action: `Launch moved to ${showDay(quiet.resume)}: ${r.launchDate} is in the quiet period`, entityType: "lead", entityId: r.leadId, ip: null })
      return `Quiet period: moved to ${showDay(quiet.resume)}.`
    }
    // Goes at the start of the contact's working day. If the contact (or their time zone) changed since approval, the
    // send moves to the new contact's time.
    if (r.launchDate) {
      const zone = await this.zoneOfPerson(await this.contactIdOf(r.brandId))
      const at = await this.launchAt(r.launchDate, zone.tz)
      if (at.getTime() > Date.now() + 60_000) {
        await this.queue.enqueue("outreach.release", { releaseId, token }, { runAt: at, maxAttempts: 3 })
        return `Waits for ${clockIn(at, zone.tz).time} ${zone.tz} time (the contact's working day).`
      }
    }
    const out = await this.autoPushJob(r.leadId, kindOf(r.kind), true, r.stageId)
    const after = await this.prisma.outreachRelease.findUnique({ where: { id: releaseId } })
    if (after?.status === "scheduled" && !/waiting for the email check/.test(out)) await this.prisma.outreachRelease.update({ where: { id: releaseId }, data: { error: out.slice(0, 500) } })
    return out
  }

  /** Queued by the journey: a lead reached Target ("sequence"), or its reply was marked Interested ("booking"). */
  private async autoPushJob(leadId: string, kind: Kind, manual = false, stageId: string | null = null, waits = 0) {
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { brand: { select: { name: true } } } })
    if (!lead) return "Gone."
    // A step's sequence: only while the lead is still at that step (the 5 minutes' grace lets a mistaken move be undone).
    if (kind === "step" && (lead.pipelineStageId !== stageId || lead.lane || lead.closedAt)) return `${lead.brand.name}: moved on from the step; not sent.`
    // Sent automatically only while the lead's pipeline stage still has the action ("Start outreach" by hand: always).
    if (!manual && !(kind === "step" ? await this.stepAction(stageId!) : await this.stageAction(lead.pipelineId, kind))) return `${lead.brand.name}: the pipeline stage no longer sends this; not sent.`
    const what = KIND_WORDS[kind]
    try {
      const r = await this.pushIn(leadId, null, null, kind, stageId)
      return r.already ? `${lead.brand.name}: ${what} already sent.` : `${lead.brand.name}: ${what} queued for lemlist.`
    } catch (e) {
      // Waiting for review: not a failure; it goes once approved, on its launch date.
      if (e instanceof AwaitingReview) return `${lead.brand.name}: ${what} waiting for review (Review & launch).`
      // The quiet period: it goes on the resume day, at the start of the working day.
      if (e instanceof QuietPeriod) {
        await this.retryAfterCheck(leadId, kind, manual, stageId, waits - 1, null, await this.launchAt(e.resume))
        return `${lead.brand.name}: quiet period; waits until ${showDay(e.resume)}.`
      }
      // The email check is still running: try again in a minute (for up to about 20 minutes).
      if (e instanceof EmailCheckPending && waits < 20) {
        await this.retryAfterCheck(leadId, kind, manual, stageId, waits)
        return `${lead.brand.name}: waiting for the email check (${waits + 1}).`
      }
      const message = e instanceof Error ? e.message : String(e)
      // Not a job failure: nothing to retry until someone fixes the lead. Logged so it shows on the brand's history.
      await this.audit.record({ actor: { label: AUTO_LABEL }, section: SECTION, action: `${lead.brand.name}: ${what} not sent to lemlist automatically`, entityType: "lead", entityId: leadId, reason: message, ip: null })
      return `${lead.brand.name}: not sent. ${message}`
    }
  }

  /**
   * Daily: leads still at Warm after their booking emails ran out (the last reminder, then one more wait) with no
   * booking and no reply to handle. When the Warm stage says so, they move to Nurture for its days (then back to
   * Warm by the daily lane check), and its nurture series is sent.
   */
  private async noBookingCheck() {
    const sends = await this.prisma.outreachSend.findMany({ where: { kind: "booking", status: "pushed", pushedAt: { not: null } } })
    const today = new Date()
    let moved = 0
    for (const s of sends) {
      const lead = await this.prisma.lead.findUnique({ where: { id: s.leadId } })
      if (!lead || lead.closedAt || lead.stage !== "warm" || lead.lane || lead.flags.includes("reply_received")) continue
      const act = await this.stageAction(lead.pipelineId, "booking")
      if (act?.type !== "booking_emails" || act.noBooking !== "nurture") continue
      const rule = ruleOf(s.variant) ?? { reminders: act.reminders, waitDays: act.waitDays }
      const due = s.pushedAt!.getTime() + (rule.reminders + 1) * rule.waitDays * 86_400_000
      if (Date.now() < due) continue
      const until = new Date(today.getTime() + (act.nurtureDays ?? 90) * 86_400_000).toISOString().slice(0, 10)
      try {
        const r = await this.journey.event(lead.id, { type: "no_booking", eventKey: `no_booking:${s.id}`, note: `No booking after ${rule.reminders} reminder${rule.reminders === 1 ? "" : "s"}`, until }, null, null)
        if ("ignored" in r && r.ignored) continue
        moved++
        if (act.nurtureTemplate && act.nurtureTemplate !== "none") await this.queue.enqueue("lemlist.nurture_push", { leadId: lead.id }, { runAt: new Date(Date.now() + 5 * 60_000), maxAttempts: 3 })
      } catch (e) {
        this.log.warn(`No-booking check for lead ${lead.id}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return `${moved} lead${moved === 1 ? "" : "s"} moved to Nurture.`
  }

  /** The lead's pipeline action for this kind: the email sequence on its Target stage, the booking emails on Warm. */
  private async stageAction(pipelineId: string | null, kind: Kind): Promise<StageAction | null> {
    if (!pipelineId) return null
    const stage = await this.prisma.pipelineStage.findFirst({ where: { pipelineId, type: STAGE_FOR[kind], removedAt: null } })
    const want = kind === "sequence" ? "email_sequence" : "booking_emails"
    return ((stage?.actions ?? []) as StageAction[]).find((a) => a.type === want) ?? null
  }

  /** A reply to a step's own emails: "Reply received" on the lead (the reply buttons appear), while it's at that step. */
  private async stepReply(leadId: string, stageId: string, eventKey: string, note: string) {
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, select: { pipelineStageId: true, lane: true } })
    if (!lead || lead.pipelineStageId !== stageId || lead.lane) return "Recorded (the lead has moved on from that step)."
    try {
      const r = await this.journey.event(leadId, { type: "step_reply_received", eventKey, note }, null, null)
      return "ignored" in r && r.ignored ? "Already applied." : "Reply received: the reply buttons are on the lead."
    } catch (err) {
      return `Recorded (no move: ${err instanceof Error ? err.message : String(err)})`
    }
  }

  /** A custom step's "Send the email sequence" (its template, or the matrix). */
  private async stepAction(stageId: string): Promise<StageAction | null> {
    const stage = await this.prisma.pipelineStage.findFirst({ where: { id: stageId, removedAt: null, type: "custom" } })
    return ((stage?.actions ?? []) as StageAction[]).find((a) => a.type === "email_sequence") ?? null
  }

  /**
   * Daily: leads still at Contacted, with no reply to handle, after their outreach sequence ran out (its emails'
   * sending days, roughly as calendar days, plus the Target stage's wait). The Target stage's "If nobody replies"
   * decides: Rested, Nurture for its days, or Watch. "Stay at Contacted" (and pipelines without the rule): nothing.
   */
  private async noReplyCheck() {
    const sends = await this.prisma.outreachSend.findMany({ where: { kind: "sequence", status: "pushed", pushedAt: { not: null } } })
    let moved = 0
    for (const s of sends) {
      const lead = await this.prisma.lead.findUnique({ where: { id: s.leadId } })
      if (!lead || lead.closedAt || lead.stage !== "contacted" || lead.lane || lead.flags.includes("reply_received")) continue
      const act = await this.stageAction(lead.pipelineId, "sequence")
      if (act?.type !== "email_sequence" || !act.noReply || act.noReply === "stay") continue
      const version = await this.prisma.emailTemplateVersion.findUnique({ where: { id: s.templateVersionId } })
      const sendingDays = ((version?.steps as { delayDays?: number }[]) ?? []).reduce((n, x) => n + Math.max(0, Number(x.delayDays) || 0), 0)
      const days = Math.ceil((sendingDays * 7) / 5) + (act.noReplyDays ?? 5)
      if (Date.now() < s.pushedAt!.getTime() + days * 86_400_000) continue
      const type = act.noReply === "rested" ? "sequence_finished" : act.noReply === "nurture" ? "no_reply_nurture" : "no_reply_watch"
      const until = act.noReply === "nurture" ? new Date(Date.now() + (act.nurtureDays ?? 90) * 86_400_000).toISOString().slice(0, 10) : undefined
      try {
        const r = await this.journey.event(lead.id, { type, eventKey: `no_reply:${s.id}`, note: `No reply ${days} days after the sequence went to lemlist`, until }, null, null)
        if ("ignored" in r && r.ignored) continue
        moved++
      } catch (e) {
        this.log.warn(`No-reply check for lead ${lead.id}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return `${moved} lead${moved === 1 ? "" : "s"} moved (no reply).`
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
  private async campaignFor(versionId: string, variant: string, name: string, plan: { channel: string; delay: number }[]) {
    const delays = plan.map((x) => x.delay)
    const linkedin = plan.some((x) => x.channel !== "email")
    const STEPS = delays.length
    let c = await this.prisma.lemlistCampaign.findUnique({ where: { templateVersionId_variant: { templateVersionId: versionId, variant } } })
    // Deleted or archived in lemlist: the CRM stops using it (the row is kept, renamed out of the way, so its old events
    // still match) and makes a fresh campaign for this template.
    if (c && c.state !== "creating" && (await this.retireIfGone(c.lemlistCampaignId))) c = null
    if (!c) {
      // Made without auto-review: it's switched on below (autoReviewOn), where lemlist's tracking rule can be met.
      const made = await this.lemlist.call<{ _id: string; sequenceId?: string }>("POST", "/campaigns", { name, timezone: tzOfVariant(variant) ?? (await this.workTime.timezone()) })
      // Saved straight away, so a retry continues this campaign instead of making another.
      c = await this.prisma.lemlistCampaign.create({ data: { templateVersionId: versionId, variant, lemlistCampaignId: made._id, sequenceId: made.sequenceId ?? null, name } })
    }
    if (c.state !== "creating") return c
    let sequenceId = c.sequenceId
    const seqs = await this.lemlist.call<Record<string, { _id: string; level: number; steps?: { type: string }[] }>>("GET", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}/sequences`)
    const main = Object.values(seqs ?? {}).find((s) => s.level === 0)
    sequenceId = main?._id ?? sequenceId
    if (!sequenceId) throw new Error("lemlist returned no sequence for the campaign.")
    const have = (main?.steps ?? []).length
    for (let i = have; i < STEPS; i++) {
      // Each step reads the lead's own wording ({{atm_subject_N}} / {{atm_body_N}}); LinkedIn steps by lemlist's types.
      const delay = i === 0 ? 0 : Math.max(plan[i].channel === "email" ? 1 : 0, delays[i] ?? 1)
      const ch = plan[i].channel
      const step =
        ch === "linkedin_visit"
          ? { type: "linkedinVisit", delay }
          : ch === "linkedin_invite"
            ? { type: "linkedinInvite", message: `{{atm_body_${i + 1}}}`, delay }
            : ch === "linkedin_message"
              ? { type: "linkedinSend", message: `{{atm_body_${i + 1}}}`, delay }
              : { type: "email", subject: `{{atm_subject_${i + 1}}}`, message: `{{atm_body_${i + 1}}}`, delay }
      await this.lemlist.call("POST", `/sequences/${encodeURIComponent(sequenceId)}/steps`, step)
      await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { stepsAdded: i + 1, sequenceId } })
    }
    const sender = await this.state<Sender>(SENDER_KEY)
    await this.lemlist.call("PATCH", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}`, { stopOnEmailReplied: true })
    // LinkedIn steps: the chosen LinkedIn account (its own campaign), else the email sender's own LinkedIn.
    const li = linkedin ? liOf(variant) : null
    if (sender) await this.applySender(c.lemlistCampaignId, sender, linkedin && !li)
    if (li) await this.setLinkedinStepSender(c.lemlistCampaignId, li)
    await this.autoReviewOn(c.lemlistCampaignId, c.name)
    // Not launched here: lemlist launches a campaign once it has leads (see launch()).
    return this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { state: "ready", sequenceId, stepsAdded: STEPS } })
  }

  /**
   * Turns on auto-review (leads are sent as soon as they're added, with nobody approving them in lemlist). lemlist
   * allows that with open and click tracking only when the team has a custom tracking domain: without one
   * (CAMPAIGN_SETTINGS_AUTO_REVIEW_REQUIRES_CTD), tracking is switched off for this campaign in the same request.
   * Reply tracking stays on. Returns whether tracking had to be switched off.
   */
  private async autoReviewOn(lemlistCampaignId: string, name: string) {
    const path = `/campaigns/${encodeURIComponent(lemlistCampaignId)}/settings`
    try {
      await this.lemlist.call("PATCH", path, { automation: { autoReview: true } })
      return false
    } catch (e) {
      if (!needsTrackingDomain(e)) throw e
      await this.lemlist.call("PATCH", path, { automation: { autoReview: true }, tracking: { trackOpens: false, trackClicks: false } })
      this.log.log(`${name}: open and click tracking turned off (no custom tracking domain in lemlist), so leads are sent automatically.`)
      return true
    }
  }

  /**
   * A CRM campaign deleted or archived in lemlist: the CRM stops using it (the row is kept, renamed out of the way, so
   * its old events still match; a new campaign is made for its template next time) and its sends are marked stopped.
   * True when it's gone.
   */
  private async retireIfGone(lemlistCampaignId: string) {
    const gone = await this.campaignGone(lemlistCampaignId)
    if (!gone) return false
    const c = await this.prisma.lemlistCampaign.findUnique({ where: { lemlistCampaignId } })
    if (c && !c.variant.includes("~")) {
      await this.prisma.lemlistCampaign.update({ where: { id: c.id }, data: { variant: `${c.variant}~${gone}-${Date.now()}`, state: gone } })
      this.log.log(`${c.name} was ${gone} in lemlist; a new campaign is made for its template.`)
    }
    await this.prisma.outreachSend.updateMany({ where: { lemlistCampaignId, status: { in: ["pushed", "paused"] } }, data: { status: "paused", pausedAt: new Date(), error: `Stopped: the campaign was ${gone} in lemlist.` } })
    return true
  }

  /** "deleted" (lemlist doesn't know it) or "archived", or null while the campaign is usable. */
  private async campaignGone(lemlistCampaignId: string): Promise<"deleted" | "archived" | null> {
    try {
      const r = await this.lemlist.call<{ status?: string }>("GET", `/campaigns/${encodeURIComponent(lemlistCampaignId)}`)
      return r?.status === "archived" ? "archived" : null
    } catch (e) {
      if (e instanceof LemlistError && e.status === 404) return "deleted"
      throw e
    }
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
    const kind = kindOf(s.kind)
    const lead = await this.prisma.lead.findUnique({ where: { id: s.leadId }, include: { brand: { include: { organisation: true } } } })
    if (!lead || !isAt(kind, lead) || lead.brand.organisation.outreachStoppedAt || lead.brand.organisation.excluded) {
      await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: "failed", error: `The lead isn't ${kind === "nurture" ? "in Nurture" : kind === "step" ? "open" : `at ${kind === "booking" ? "Warm" : "Target"}`} any more, or outreach to its company is stopped.` } })
      return "Not sent: the lead moved or the company is stopped."
    }
    const version = await this.prisma.emailTemplateVersion.findUnique({ where: { id: s.templateVersionId } })
    const plus = parsePlus(s.variant)
    const rule = ruleOf(s.variant)
    // Booking: email 1, then the reminder once per reminder (the pipeline's rule, else the configured working days).
    const baseSteps =
      kind === "booking"
        ? this.expandBooking(((version?.steps as { channel?: string; delayDays: number; subject?: string; body?: string }[]) ?? []).map((x) => ({ subject: "", body: "", ...x, channel: "email" })), rule, await this.bookingWait(rule))
        : ((version?.steps as { channel?: string; delayDays: number }[]) ?? [])
    const vsteps = leadWaits(
      placeExtras(
        baseSteps as { channel?: string; delayDays: number }[],
        plus.map((d) => ({ channel: "email", delayDays: d.delay, after: d.after, isExtra: true })),
        (x) => x.after,
      ) as { channel?: string; delayDays: number; isExtra?: boolean }[],
      (x) => !!x.isExtra,
    )
    const delays = vsteps.map((x) => x.delayDays)
    try {
      // The campaign's steps: the template's channels (booking: emails only) with their waits.
      const plan = delays.map((delay, i) => ({ channel: kind === "booking" ? "email" : (vsteps[i]?.channel ?? "email"), delay }))
      const c = await this.campaignFor(s.templateVersionId, s.variant, campaignName(kind, s.templateName, s.version, s.variant), plan)
      const person = s.personId ? await this.prisma.person.findUnique({ where: { id: s.personId } }) : null
      const body = {
        email: s.email,
        firstName: person?.firstName ?? undefined,
        lastName: person?.lastName ?? undefined,
        jobTitle: person?.jobTitle ?? undefined,
        linkedinUrl: person?.linkedinUrl ?? undefined,
        companyName: lead.brand.name,
        // The contact's time zone (IANA, e.g. Asia/Singapore): with lemlist's "Timezone based schedule" on, every email
        // goes in the contact's working hours; without it lemlist uses the campaign's fallback time zone.
        timezone: tzOfVariant(s.variant) ?? (await this.zoneOfPerson(s.personId)).tz,
        ...(s.variables as Record<string, string>),
      }
      let lemlistLeadId: string | null = null
      try {
        // No lemlist deduplicate: the same email may be in other campaigns. The same campaign twice is refused
        // before this (pushIn), and lemlist's own "already in this campaign" is handled below.
        const add = () => this.lemlist.call<{ _id?: string }>("POST", `/campaigns/${encodeURIComponent(c.lemlistCampaignId)}/leads/`, body)
        let r: { _id?: string } | null
        try {
          r = await add()
        } catch (e) {
          // A campaign made before the CRM set auto-review itself: set it now (tracking off if lemlist needs that), then add.
          if (!needsTrackingDomain(e)) throw e
          await this.autoReviewOn(c.lemlistCampaignId, c.name)
          r = await add()
        }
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
      await this.prisma.outreachSend.update({ where: { id: s.id }, data: { status: final ? "failed" : "queued", error: (final && e instanceof LemlistError && e.status === 409 ? `lemlist refused ${s.email} (${message}).` : message).slice(0, 500) } })
      if (final) return `Not sent: ${message}`
      throw e
    }
  }

  private sendView(s: { id: string; kind: string; status: string; error: string | null; templateName: string; version: number; email: string; pushedAt: Date | null; createdAt: Date }) {
    return { id: s.id, kind: kindOf(s.kind), status: s.status, error: s.error, template: `${s.templateName} v${s.version}`, email: s.email, pushedAt: s.pushedAt, createdAt: s.createdAt }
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
      // LinkedIn: the same as for email.
      linkedinReplied: "reply_received",
      linkedinInterested: "marked_interested",
      linkedinNotInterested: "marked_not_interested",
    }
    // First touch on either channel (an email sent, a LinkedIn request or message sent) moves a lead at Target to
    // Contacted; later sends are only recorded.
    const atTarget = send.kind === "sequence" && FIRST_TOUCH.includes(e.type) ? (await this.prisma.lead.findUnique({ where: { id: send.leadId }, select: { stage: true, lane: true } }))?.stage === "target" : false
    const move = atTarget ? "email_sent" : (MOVE[e.type] ?? null)
    const DONE: Record<string, string> = {
      email_sent: "Moved to Contacted.",
      reply_received: "Flagged: Reply received.",
      marked_interested: "Interested: moved on to the next stage of its pipeline.",
      marked_not_interested: "Disqualified (not interested); its emails are stopped.",
    }
    let outcome = "Recorded on the timeline."
    // A reply (or Interested / Not interested) proves the first touch went out, even if lemlist's "Email sent" event never
    // reached the CRM (a webhook missed, or sent before the webhook was set up). Move the lead to Contacted first, once.
    let contactedNote = ""
    const REPLY_KINDS = ["reply_received", "marked_interested", "marked_not_interested"]
    if (!atTarget && send.kind === "sequence" && move && REPLY_KINDS.includes(move)) {
      const lead = await this.prisma.lead.findUnique({ where: { id: send.leadId }, select: { stage: true } })
      if (lead?.stage === "target") {
        try {
          const r = (await this.journey.event(send.leadId, { type: "email_sent", eventKey: `lemlist:${e.activityId}:contacted`, note: `lemlist: ${eventLabel(e.type)} (the first email had gone out)` }, null, null)) as { ignored?: boolean }
          if (!r.ignored) contactedNote = "Moved to Contacted. "
        } catch (err) {
          contactedNote = `Not moved to Contacted (${err instanceof Error ? err.message : String(err)}). `
        }
      }
    }
    // The reply itself, when lemlist sends its text: shown on the lead's history (the full email stays in lemlist).
    const said = e.type === "emailsReplied" || e.type === "linkedinReplied" ? replyExcerpt(e.payload) : null
    // A custom step's own emails: Interested moves the lead on to its next stage; a reply alone is just recorded (mark it
    // Interested or Not interested in lemlist, or move the lead on by hand). Not interested, unsubscribe, bounce: as usual.
    if (kindOf(send.kind) === "step" && (move === "marked_interested" || move === "reply_received")) {
      outcome = move === "reply_received" ? await this.stepReply(send.leadId, send.kind.slice(5), `lemlist:${e.activityId}`, `lemlist: ${eventLabel(e.type)}${said ? ` · "${said}"` : ""}`) : await this.journey.stepInterested(send.leadId, send.kind.slice(5), `lemlist:${e.activityId}`, `lemlist: ${eventLabel(e.type)}`).catch((err: unknown) => `Recorded (no move: ${err instanceof Error ? err.message : String(err)})`)
      await this.prisma.lemlistEvent.update({ where: { id: e.id }, data: { status: "done", outcome: outcome.slice(0, 500), sendId: send.id, leadId: send.leadId, brandId: send.brandId, processedAt: new Date() } })
      return outcome
    }
    if (move) {
      try {
        const r = (await this.journey.event(send.leadId, { type: move, eventKey: `lemlist:${e.activityId}`, note: `lemlist: ${eventLabel(e.type)}${e.sequenceStep !== null ? ` (step ${e.sequenceStep + 1})` : ""}${said ? ` · "${said}"` : ""}` }, null, null)) as { ignored?: boolean }
        outcome = r.ignored ? "Already applied." : (DONE[move] ?? "Moved to Suppressed.")
      } catch (err) {
        outcome = `Recorded (no move: ${err instanceof Error ? err.message : String(err)})`
      }
      if (move === "bounced" && send.personId) await this.prisma.person.update({ where: { id: send.personId }, data: { emailStatus: "bounced", emailCheck: "undeliverable", emailCheckedAt: new Date() } }).catch(() => undefined)
    }
    outcome = contactedNote + outcome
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
