import { Injectable } from "@nestjs/common"
import type { Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, forbidden, notFound } from "../common/errors"
import { actorLabel, type RequestUser } from "../common/request-user"
import { addDays, localDate, weekdayOf } from "../jobs/clock"
import { JobQueue } from "../jobs/job-queue.service"
import { WorkTimeService } from "../jobs/work-time.service"
import { PrismaService } from "../prisma/prisma.service"
import { TemplatesService } from "../templates/templates.service"
import { clockIn } from "../common/timezones"
import { OutreachService, type ExtraStep, type StepEdit } from "./outreach.service"

// Review before sending (read and release). A lead reaching Target no longer goes to lemlist by itself: it waits here.
// Someone with "Approve the weekly batch" opens it, reads every email exactly as the contact will get it, may switch
// to another approved outreach template or add email steps for this brand only, picks the launch date (next Monday
// by default) and approves. On the launch date, at the start of the working day, the first email goes to lemlist.
//
//   review     waiting for someone to review it
//   scheduled  approved; goes on its launch date. Any change sends it back to review (the old schedule is void).
//   released   in lemlist
//   cancelled  not sent ("Don't send"), or the lead left Target
//
// A switched template or extra steps never change a live campaign: extra steps make the CRM use (or create) a lemlist
// campaign with that many steps, and contacts already in the old one carry on with theirs.

const SECTION = "Outreach"
const MAX_STEPS = 15
const MAX_EXTRA = 5
const OPEN = ["review", "scheduled"]
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const showDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })

@Injectable()
export class ReleaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: JobQueue,
    private readonly workTime: WorkTimeService,
    private readonly templates: TemplatesService,
    private readonly outreach: OutreachService,
  ) {}

  private canApprove(me: RequestUser) {
    if (!me.permissions.has("outreach.approve_batch")) throw forbidden("Your roles don't allow approving outreach (\"Approve the weekly batch\").")
  }

  /** Next Monday in the company time zone (a Monday today: the Monday after). */
  async defaultLaunch() {
    const today = localDate(new Date(), await this.workTime.timezone())
    const wd = weekdayOf(today) // 1 Monday … 7 Sunday
    const monday = addDays(today, ((8 - wd) % 7) || 7)
    // Not in the quiet period: then the day emails start again.
    return (await this.workTime.quietOn(monday))?.resume ?? monday
  }

  /** Roughly the day each email goes: each wait counts the company's working days (lemlist skips its off days too). */
  private async emailDays(start: string, waits: number[]) {
    const set = String(await this.workTime.setting("company.work_days", "1,2,3,4,5")).split(",").map((d) => Number(d.trim())).filter((d) => d >= 1 && d <= 7)
    const work = new Set(set.length ? set : [1, 2, 3, 4, 5])
    const out = [start]
    let d = start
    for (const w of waits.slice(1)) {
      let n = Math.max(0, Math.round(w))
      while (n > 0) {
        d = addDays(d, 1)
        if (work.has(weekdayOf(d))) n--
      }
      out.push(d)
    }
    return out
  }

  /** A warning when the launch date, or some of the emails after it, fall in the quiet period. */
  private async quietWarning(launch: string, waits: number[]) {
    const q = await this.workTime.quietOn(launch)
    if (q) return `The launch date is in the quiet period (${showDay(q.from)} – ${showDay(q.until)}): nothing goes to lemlist then, so it launches on ${showDay(q.resume)} instead.`
    if (!waits.length) return null
    const days = await this.emailDays(launch, waits)
    const hit: number[] = []
    let first: { from: string; until: string; resume: string } | null = null
    for (let i = 0; i < days.length; i++) {
      const qq = await this.workTime.quietOn(days[i])
      if (qq) {
        hit.push(i + 1)
        first ??= qq
      }
    }
    if (!first) return null
    const which = hit.length === 1 ? `Email ${hit[0]}` : `Emails ${hit[0]}–${hit[hit.length - 1]}`
    return `${which} of ${days.length} would fall in the quiet period (${showDay(first.from)} – ${showDay(first.until)}). lemlist is paused then, so ${hit.length === 1 ? "it waits" : "they wait"} and go${hit.length === 1 ? "es" : ""} from ${showDay(first.resume)}. To keep the sequence together, launch on ${showDay(first.resume)} or later.`
  }

  private async today() {
    return localDate(new Date(), await this.workTime.timezone())
  }

  /** The queue: waiting for review, scheduled, or recently released. Leads that left Target are taken off it. */
  async list(status: string) {
    const want = status === "scheduled" ? ["scheduled"] : status === "released" ? ["released"] : status === "all" ? ["review", "scheduled", "released", "cancelled"] : ["review"]
    const rows = await this.prisma.outreachRelease.findMany({ where: { status: { in: want } }, orderBy: [{ launchDate: "asc" }, { createdAt: "asc" }], take: 300 })
    const leads = await this.prisma.lead.findMany({
      where: { id: { in: rows.map((r) => r.leadId) } },
      select: { id: true, stage: true, lane: true, closedAt: true, brand: { select: { id: true, name: true, domain: true, categoryCode: true, subCategoryCode: true, routingCode: true, ownerId: true } } },
    })
    const byLead = new Map(leads.map((l) => [l.id, l]))
    const templates = await this.prisma.emailTemplate.findMany({ where: { id: { in: rows.map((r) => r.templateId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })
    const tName = new Map(templates.map((t) => [t.id, t.name]))
    const out = []
    for (const r of rows) {
      const l = byLead.get(r.leadId)
      if (OPEN.includes(r.status) && (!l || l.stage !== "target" || l.lane || l.closedAt)) {
        await this.prisma.outreachRelease.update({ where: { id: r.id }, data: { status: "cancelled", note: "The lead left Target before it was sent.", token: { increment: 1 } } })
        if (!want.includes("cancelled")) continue
      }
      out.push({
        id: r.id,
        leadId: r.leadId,
        status: r.status,
        brand: l?.brand ?? null,
        template: r.templateId ? (tName.get(r.templateId) ?? "Another template") : null,
        extraSteps: ((r.extraSteps ?? []) as ExtraStep[]).length,
        launchDate: r.launchDate,
        approvedBy: r.approvedByLabel,
        approvedAt: r.approvedAt,
        releasedAt: r.releasedAt,
        error: r.error,
        note: r.note,
        createdAt: r.createdAt,
      })
    }
    return { defaultLaunch: await this.defaultLaunch(), today: await this.today(), rows: out }
  }

  /** One review: every email exactly as the contact gets it (template + extra steps), the choices, and the warnings. */
  async get(id: string) {
    const r = await this.prisma.outreachRelease.findUnique({ where: { id } })
    if (!r) throw notFound("That review")
    const brand = await this.prisma.brand.findUnique({ where: { id: r.brandId }, select: { id: true, name: true, domain: true } })
    const fb = await this.templates.forBrand(r.brandId, { sequenceTemplateId: r.templateId, kinds: ["sequence"] })
    const seq = fb.results[0]
    const extra = (r.extraSteps ?? []) as ExtraStep[]
    const edits = (r.stepEdits ?? []) as StepEdit[]
    const base = seq?.steps ?? []
    const rv = await this.outreach.reviewedSteps(r.brandId, base, extra, edits)
    const steps = rv.steps
    // When the first email goes: the launch date's working day in the contact's time zone, and that time for us.
    const zone = await this.outreach.zoneOfPerson(fb.contact?.id)
    const companyTz = await this.workTime.timezone()
    const day = r.launchDate ?? (await this.defaultLaunch())
    const at = await this.outreach.launchAt(day, zone.tz)
    const sendAt = { ...zone, date: day, theirTime: clockIn(at, zone.tz).time, companyTz, ours: clockIn(at, companyTz) }
    const warnings = [...(seq?.warnings ?? [])]
    const quietNote = await this.quietWarning(day, steps.map((x) => x.delayDays))
    if (quietNote) warnings.unshift(quietNote)
    if (rv.missing.length) warnings.push(`Empty: ${rv.missing.join(", ")}.`)
    for (const p of rv.problems) warnings.push(p)
    // The approved outreach templates to switch to.
    const options = await this.prisma.emailTemplate.findMany({
      where: { kind: "sequence", archivedAt: null, versions: { some: { status: "approved" } } },
      orderBy: { name: "asc" },
      select: { id: true, name: true, versions: { where: { status: "approved" }, select: { version: true, steps: true } } },
    })
    return {
      release: { id: r.id, leadId: r.leadId, status: r.status, templateId: r.templateId, extraSteps: extra, stepEdits: edits, launchDate: r.launchDate, note: r.note, error: r.error, approvedBy: r.approvedByLabel, approvedAt: r.approvedAt, releasedAt: r.releasedAt },
      brand,
      contact: fb.contact,
      template: seq?.template ?? null,
      version: seq?.version ?? null,
      matchedBy: seq?.matchedBy ?? null,
      steps,
      sendAt,
      templateSteps: base.length,
      // The template's own emails (before this brand's edits), to start an edit from.
      templateEmails: base.map((s) => ({ step: s.step, name: s.name, channel: s.channel ?? "email", subject: s.subject, body: s.body, delayDays: s.delayDays })),
      warnings,
      check: seq && "check" in seq ? seq.check : null,
      templates: options.map((t) => ({ id: t.id, name: t.name, version: t.versions[0]?.version ?? null, steps: ((t.versions[0]?.steps ?? []) as unknown[]).length })),
      defaultLaunch: await this.defaultLaunch(),
      today: await this.today(),
      maxExtra: MAX_EXTRA,
    }
  }

  /** Change the template, the extra steps, the launch date or the note. A scheduled one goes back to review. */
  async update(id: string, dto: { templateId?: string | null; extraSteps?: ExtraStep[]; stepEdits?: StepEdit[]; launchDate?: string | null; note?: string | null }, me: RequestUser, ip: string | null) {
    this.canApprove(me)
    const r = await this.prisma.outreachRelease.findUnique({ where: { id } })
    if (!r) throw notFound("That review")
    if (!OPEN.includes(r.status)) throw conflict(r.status === "released" ? "It's already in lemlist: change the template for future brands instead." : "It was cancelled.")
    const data: Prisma.OutreachReleaseUpdateInput = {}
    const changes: string[] = []
    if (dto.templateId !== undefined && dto.templateId !== r.templateId) {
      if (dto.templateId) {
        const t = await this.prisma.emailTemplate.findFirst({ where: { id: dto.templateId, kind: "sequence", archivedAt: null, versions: { some: { status: "approved" } } }, select: { name: true } })
        if (!t) throw badRequest("Pick an outreach template with an approved version.")
        changes.push(`template: ${t.name}`)
      } else changes.push("template: the matrix's")
      data.templateId = dto.templateId
      // Wording edits belong to the old template's emails.
      if (dto.stepEdits === undefined && ((r.stepEdits ?? []) as unknown[]).length) data.stepEdits = [] as unknown as Prisma.InputJsonValue
    }
    if (dto.extraSteps !== undefined) {
      const extra = dto.extraSteps.map((e) => ({
        subject: (e.subject ?? "").trim(),
        body: (e.body ?? "").trim(),
        delayDays: Math.max(1, Math.min(60, Math.round(Number(e.delayDays) || 1))),
        // Where it goes: after the template's email N (0 = before email 1, on the launch date; empty = at the end).
        after: e.after == null || !Number.isFinite(Number(e.after)) ? null : Math.max(0, Math.min(MAX_STEPS, Math.round(Number(e.after)))),
      }))
      if (extra.length > MAX_EXTRA) throw badRequest(`Add up to ${MAX_EXTRA} extra emails.`)
      if (extra.some((e) => !e.subject || !e.body)) throw badRequest("Each extra email needs a subject and a body.")
      data.extraSteps = extra as unknown as Prisma.InputJsonValue
      changes.push(`${extra.length} extra email${extra.length === 1 ? "" : "s"}`)
    }
    if (dto.stepEdits !== undefined) {
      const edits = dto.stepEdits
        .map((e) => ({ step: Math.round(Number(e.step)), subject: (e.subject ?? "").trim(), body: (e.body ?? "").trim() }))
        .filter((e, i, all) => e.step >= 1 && e.step <= MAX_STEPS && all.findIndex((x) => x.step === e.step) === i)
      if (edits.some((e) => !e.subject || !e.body)) throw badRequest("An edited email needs a subject and a body.")
      data.stepEdits = edits as unknown as Prisma.InputJsonValue
      changes.push(`${edits.length} email${edits.length === 1 ? "" : "s"} reworded for this brand`)
    }
    if (dto.launchDate !== undefined) {
      if (dto.launchDate && !DATE_RE.test(dto.launchDate)) throw badRequest("Pick a launch date.")
      data.launchDate = dto.launchDate
      changes.push(`launch ${dto.launchDate ?? "not set"}`)
    }
    if (dto.note !== undefined) data.note = dto.note?.trim() || null
    if (r.status === "scheduled" && changes.length) Object.assign(data, { status: "review", token: { increment: 1 }, approvedById: null, approvedByLabel: null, approvedAt: null })
    await this.prisma.outreachRelease.update({ where: { id }, data })
    if (changes.length) await this.audit.record({ actor: me, section: SECTION, action: `Outreach review changed (${changes.join(", ")})${r.status === "scheduled" ? "; back to review" : ""}`, entityType: "lead", entityId: r.leadId, ip })
    return this.get(id)
  }

  /** Approve: checked as it would be sent, then scheduled for the launch date. */
  async approve(id: string, launchDate: string, me: RequestUser, ip: string | null) {
    this.canApprove(me)
    if (!DATE_RE.test(launchDate)) throw badRequest("Pick a launch date.")
    if (launchDate < (await this.today())) throw badRequest("The launch date is in the past.")
    const quiet = await this.workTime.quietOn(launchDate)
    if (quiet) throw badRequest(`${showDay(launchDate)} is in the quiet period (${showDay(quiet.from)} – ${showDay(quiet.until)}): nothing is sent then. Pick ${showDay(quiet.resume)} or later.`)
    const r = await this.prisma.outreachRelease.findUnique({ where: { id } })
    if (!r) throw notFound("That review")
    if (!OPEN.includes(r.status)) throw conflict(r.status === "released" ? "It's already in lemlist." : "It was cancelled.")
    const lead = await this.prisma.lead.findUnique({ where: { id: r.leadId }, include: { brand: { select: { name: true } } } })
    if (!lead || lead.stage !== "target" || lead.lane || lead.closedAt) throw conflict("The lead isn't at Target any more.")
    // Checked now, so problems show at review rather than on the launch day.
    const p = await this.templates.forPush(r.brandId, "sequence", r.templateId)
    if (!p.ok) throw badRequest(`${lead.brand.name} can't be approved yet: ${p.problems.join(" ")}`)
    const extra = (r.extraSteps ?? []) as ExtraStep[]
    if (p.steps.length + extra.length > MAX_STEPS) throw badRequest(`A sequence can have at most ${MAX_STEPS} steps, extra emails included.`)
    // The start of the contact's working day, in their time zone.
    const zone = await this.outreach.zoneOfPerson(p.contact.id)
    const runAt = await this.outreach.launchAt(launchDate, zone.tz)
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.outreachRelease.update({ where: { id }, data: { status: "scheduled", launchDate, token: { increment: 1 }, approvedById: me.id, approvedByLabel: actorLabel(me), approvedAt: new Date(), error: null } })
      await this.queue.enqueue("outreach.release", { releaseId: id, token: u.token }, { db: tx, runAt: runAt.getTime() > Date.now() ? runAt : new Date(), maxAttempts: 3, createdById: me.id })
      await this.audit.record({ actor: me, section: SECTION, action: `${lead.brand.name}: outreach approved, launches ${launchDate} (${p.templateName} v${p.version}${extra.length ? ` + ${extra.length} extra email${extra.length === 1 ? "" : "s"}` : ""})`, entityType: "lead", entityId: r.leadId, ip }, tx)
      return u
    })
    return { ok: true, launchDate: updated.launchDate, message: `${lead.brand.name} approved. The first email goes on ${launchDate}${launchDate === (await this.today()) ? " (today)" : ""}.` }
  }

  /** Approve several with the same launch date (each with its own template and steps as reviewed). */
  async approveMany(ids: string[], launchDate: string, me: RequestUser, ip: string | null) {
    this.canApprove(me)
    const done: string[] = []
    const failed: { id: string; reason: string }[] = []
    for (const id of [...new Set(ids)]) {
      try {
        await this.approve(id, launchDate, me, ip)
        done.push(id)
      } catch (e) {
        failed.push({ id, reason: e instanceof Error ? e.message : String(e) })
      }
    }
    return { approved: done.length, failed, message: `${done.length} approved for ${launchDate}.${failed.length ? ` ${failed.length} not approved: ${failed.map((f) => f.reason).join("; ")}` : ""}`.slice(0, 1500) }
  }

  /** Don't send: the lead stays at Target; its outreach isn't sent. "Back to review" undoes it. */
  async cancel(id: string, reason: string, me: RequestUser, ip: string | null) {
    this.canApprove(me)
    const r = await this.prisma.outreachRelease.findUnique({ where: { id } })
    if (!r) throw notFound("That review")
    if (!OPEN.includes(r.status)) throw conflict("It's already sent or cancelled.")
    await this.prisma.outreachRelease.update({ where: { id }, data: { status: "cancelled", note: reason.trim() || null, token: { increment: 1 } } })
    await this.audit.record({ actor: me, section: SECTION, action: "Outreach not sent (cancelled at review)", entityType: "lead", entityId: r.leadId, reason, ip })
    return { ok: true }
  }

  async reopen(id: string, me: RequestUser, ip: string | null) {
    this.canApprove(me)
    const r = await this.prisma.outreachRelease.findUnique({ where: { id } })
    if (!r) throw notFound("That review")
    if (r.status !== "cancelled") throw conflict("Only a cancelled review can go back to review.")
    if (await this.prisma.outreachRelease.findFirst({ where: { leadId: r.leadId, status: { in: OPEN } } })) throw conflict("The lead already has an open review.")
    await this.prisma.outreachRelease.update({ where: { id }, data: { status: "review", token: { increment: 1 }, approvedById: null, approvedByLabel: null, approvedAt: null } })
    await this.audit.record({ actor: me, section: SECTION, action: "Outreach back to review", entityType: "lead", entityId: r.leadId, ip })
    return this.get(id)
  }
}
