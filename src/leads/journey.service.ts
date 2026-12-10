import { randomUUID } from "node:crypto"

import { Injectable } from "@nestjs/common"
import type { Lead, LeadMove, Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, forbidden, notFound } from "../common/errors"
import { actorLabel, type RequestUser } from "../common/request-user"
import { FactsService } from "../knowledge/facts.service"
import { JobQueue } from "../jobs/job-queue.service"
import { PipelinesService } from "../pipelines/pipelines.service"
import type { StageAction } from "../pipelines/pipeline-rules"
import { PrismaService } from "../prisma/prisma.service"
import { GatesService, type GateValue } from "./gates.service"
import { EVENTS, FLAG_LABELS, isClosed, LANE_LABELS, LANES, moveLabel, MOVES, type Lane, type MoveDef, type Pos, posLabel, STAGE_LABELS, STAGES, type Stage } from "./journey"
import type { EventDto, MoveDto, OpenLeadDto, OverrideDto, UndoDto } from "./leads.dto"

// The journey engine: the only code that changes a lead's stage, lane or flags. Every change is checked against
// the journey (journey.ts), written as a lead_move row with who or what made it and why, and logged. Moves can be
// undone (newest first) by people with "Undo automatic moves"; anything else can be forced with "Override".

const SECTION = "Leads"
/** A move to a later core stage (Register → Target → … → SQL), with no side lane. */
const isForward = (from: Pos, to: Pos) => !to.lane && STAGES.indexOf(to.stage) > STAGES.indexOf(from.stage)
/** The move key for "Next step" (a custom step of the lead's pipeline). */
const PIPELINE_NEXT = "pipeline_next"
/** "Send automatically" waits this long after a lead reaches Target, so a move made by mistake can be taken back. */
const AUTO_SEND_GRACE_MS = 5 * 60_000
type Db = Prisma.TransactionClient

const brandSelect = { id: true, name: true, domain: true, archivedAt: true, routingCode: true, tierCode: true, kbStatus: true, organisation: { select: { id: true, name: true, excluded: true } } } as const

const pos = (l: Pick<Lead, "stage" | "lane">): Pos => ({ stage: l.stage as Stage, lane: (l.lane as Lane | null) ?? null })
const dateOnly = (s: string | undefined | null) => {
  if (!s) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) throw badRequest("Use a date like 2026-03-31.")
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  if (Number.isNaN(d.getTime())) throw badRequest("That date doesn't exist.")
  return d
}
const showDate = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null)

@Injectable()
export class JourneyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly gates: GatesService,
    private readonly facts: FactsService,
    private readonly queue: JobQueue,
    private readonly pipelines: PipelinesService,
  ) {}

  // ---------------------------------------------------------------- Reading

  /** Every lead with its brand, main contact and last move: the Leads screen filters on the page. */
  async list() {
    const leads = await this.prisma.lead.findMany({
      orderBy: { stageChangedAt: "desc" },
      include: { brand: { select: brandSelect }, moves: { orderBy: { at: "desc" }, take: 1 } },
    })
    const people = await this.prisma.person.findMany({ where: { id: { in: leads.map((l) => l.personId).filter((x): x is string => !!x) } }, select: { id: true, firstName: true, lastName: true, email: true, emailStatus: true } })
    const recs = await this.gates.recommendMany(leads.map((l) => l.id))
    const stages = await this.prisma.pipelineStage.findMany({ where: { id: { in: leads.map((l) => l.pipelineStageId).filter((x): x is string => !!x) } }, select: { id: true, name: true, type: true, pipeline: { select: { id: true, name: true } } } })
    return leads.map(({ moves, ...l }) => {
      const st = stages.find((s) => s.id === l.pipelineStageId)
      return { ...this.view(l), pipelineName: st?.pipeline.name ?? null, stageName: st?.name ?? null, stageType: st?.type ?? null, person: people.find((p) => p.id === l.personId) ?? null, lastMove: moves[0] ? this.moveView(moves[0]) : null, recommendation: recs.get(l.id) ?? null }
    })
  }

  /** A brand's leads, newest first, each with its moves and the moves this person can make now. */
  async forBrand(brandId: string, me: RequestUser) {
    const leads = await this.prisma.lead.findMany({ where: { brandId }, orderBy: { createdAt: "desc" }, include: { moves: { orderBy: { at: "desc" } } } })
    return Promise.all(leads.map((l) => this.detail(l, me)))
  }

  async get(id: string, me: RequestUser) {
    const l = await this.prisma.lead.findUnique({ where: { id }, include: { moves: { orderBy: { at: "desc" } } } })
    if (!l) throw notFound("That lead")
    return this.detail(l, me)
  }

  private async detail(l: Lead & { moves: LeadMove[] }, me: RequestUser) {
    const p = pos(l)
    const person = l.personId ? await this.prisma.person.findUnique({ where: { id: l.personId }, select: { id: true, firstName: true, lastName: true, email: true, emailStatus: true, linkedinUrl: true, buyingRoleCode: true } }) : null
    const lastUndoable = l.moves.find((m) => !m.undoneAt && m.kind !== "undo")
    // The reply buttons only once a reply has come in (needsFlag).
    const moves = MOVES.filter((m) => m.from(p) && (!m.needsFlag || l.flags.includes(m.needsFlag)) && !(m.hiddenWithFlag && l.flags.includes(m.hiddenWithFlag)))
    const targetCheck = moves.some((m) => m.check === "target_ready") ? await this.targetReady(this.prisma, l) : null
    await this.gates.ensure(this.prisma, l.id)
    const recs = await this.gates.recommendations(this.prisma, l.id)
    const pipeline = await this.pipelineView(l)
    const stageMissing = !l.lane && !isClosed(l) ? await this.missing(this.prisma, l) : []
    // Where an Interested reply goes in this lead's pipeline (a step after Contacted, or Warm), for the button.
    const interestedTo = moves.some((m) => m.key === "reply_interested") && l.pipelineId ? ((await this.pipelines.afterContacted(this.prisma, l.pipelineId))?.name ?? null) : null
    return {
      recommendations: recs,
      ...this.view(l),
      pipeline,
      person,
      moves: l.moves.map((m) => this.moveView(m)),
      available: moves.map((m) => ({
        key: m.key,
        label: m.label,
        help: m.help,
        allowed: me.permissions.has(m.permission),
        reasonList: m.reasonList ?? null,
        reasonRequired: !!m.reasonRequired,
        untilRequired: !!m.untilRequired,
        ends: !!m.ends,
        to: m.key === "reply_interested" && interestedTo ? interestedTo : posLabel(m.to(p)),
        blockers: m.check === "target_ready" ? (targetCheck?.blockers ?? []) : [],
        /** The current pipeline stage isn't finished: moving forward is an override. */
        incomplete: isForward(p, m.to(p)) ? stageMissing : [],
        warnings: m.check === "target_ready" ? (targetCheck?.warnings ?? []) : [],
        /** For decisions: the gates' recommendation, and whether this move goes against it (an override). */
        recommendation: m.decision ? { ...recs[m.decision.stage], stage: m.decision.stage, override: !m.decision.agrees.includes(recs[m.decision.stage].value) } : null,
      })),
      events: EVENTS.filter((e) => e.from(p)).map((e) => ({ type: e.type, label: e.label, to: posLabel(e.to(p)) })),
      /** Move to Target asks which pipeline: the live ones, default first. */
      pipelineChoices: moves.some((m) => m.key === "to_target") ? await this.pipelines.live() : [],
      canUndo: !!lastUndoable && lastUndoable.fromStage !== null && me.permissions.has("control.undo"),
      undoLabel: lastUndoable && lastUndoable.fromStage ? `Back to ${posLabel({ stage: lastUndoable.fromStage, lane: lastUndoable.fromLane })}` : null,
    }
  }

  /** The lead's pipeline, its stages (to draw the path), where it is, its checklist and the next custom step. */
  private async pipelineView(l: Lead) {
    if (!l.pipelineId) return null
    const pl = await this.prisma.pipeline.findUnique({ where: { id: l.pipelineId }, include: { stages: { where: { removedAt: null }, orderBy: { position: "asc" } } } })
    if (!pl) return null
    const stage = pl.stages.find((s) => s.id === l.pipelineStageId) ?? null
    const list = ((stage?.actions ?? []) as StageAction[]).find((a) => a.type === "checklist")
    const ticks = stage && list ? await this.prisma.leadChecklistTick.findMany({ where: { leadId: l.id, stageId: stage.id, undoneAt: null } }) : []
    const next = !l.lane && !isClosed(l) ? await this.pipelines.nextStep(this.prisma, l.pipelineId, l.pipelineStageId, l.stage) : null
    const missing = !l.lane && !isClosed(l) ? await this.missing(this.prisma, l) : []
    const outreach = !next && (await this.outreachWaiting(this.prisma, l))
    // A step that sends its own emails is finished by an Interested reply, not by a click on "Next step".
    const replyStep = this.sendsSequence(stage)
    const replied = l.flags.includes("reply_received")
    // Review & launch: where this lead's outreach is (waiting for review, scheduled, sent, or not sent).
    const rel = await this.prisma.outreachRelease.findFirst({ where: { leadId: l.id }, orderBy: { createdAt: "desc" } })
    return {
      release: rel ? { id: rel.id, kind: rel.kind.startsWith("step:") ? "step" : rel.kind, status: rel.status, launchDate: rel.launchDate, approvedBy: rel.approvedByLabel?.replace(/\s*<[^>]*>$/, "") ?? null, releasedAt: rel.releasedAt, note: rel.note, error: rel.error } : null,
      id: pl.id,
      name: pl.name,
      status: pl.status,
      stages: pl.stages.map((s) => ({ id: s.id, name: s.name, type: s.type })),
      stage: stage ? { id: stage.id, name: stage.name, type: stage.type, description: stage.description, actions: ((stage.actions ?? []) as StageAction[]).map((a) => a.type) } : null,
      checklist: list && list.type === "checklist" ? list.items.map((item) => { const t = ticks.find((x) => x.item === item); return { item, done: !!t, by: t?.doneByLabel ?? null, at: t?.doneAt ?? null } }) : [],
      /** "Next step" (a custom step), or "Start outreach" at the end of the Target part; `missing` = an override. */
      next: next && replyStep && !replied ? null : next && replyStep ? { id: next.id, name: `Reply: Interested → ${next.name}`, description: `An Interested reply to this step's emails (marked Interested in lemlist, it moves by itself): on to ${next.name}.`, moveKey: PIPELINE_NEXT } : next ? { id: next.id, name: `Next step: ${next.name}`, description: next.description, moveKey: PIPELINE_NEXT } : outreach ? { id: "outreach", name: "Send for review", description: "The Target steps are done: the outreach goes to Review & launch, where it's read, given a launch date and approved before anything is sent to lemlist.", moveKey: PIPELINE_NEXT } : null,
      missing,
      /** At a step that sends its own emails: what moves the lead on from here. */
      waitingReply: replyStep && !l.lane && !isClosed(l) ? (replied ? `A reply came in to this step's emails: mark its outcome. Interested: on to ${next?.name ?? "the next stage"} (the button below). Not now: Nurture. Not interested: Disqualified.` : `Waiting for a reply to this step's emails: the reply buttons appear when lemlist reports one (or record "Reply received" from the ⋯ menu). Marked Interested in lemlist, it moves on to ${next?.name ?? "the next stage"} by itself.`) : null,
    }
  }

  private view(l: Lead) {
    return { ...l, laneUntil: showDate(l.laneUntil), closed: isClosed(l), position: posLabel(l), flagLabels: l.flags.map((f) => FLAG_LABELS[f] ?? f) }
  }

  private moveView(m: LeadMove) {
    return {
      ...m,
      fromUntil: showDate(m.fromUntil),
      toUntil: showDate(m.toUntil),
      // In a lane (Nurture, Disqualified…) the lane is the position; otherwise the pipeline stage's own name.
      from: m.fromStage ? (!m.fromLane && m.fromStep ? m.fromStep : posLabel({ stage: m.fromStage, lane: m.fromLane })) : null,
      to: !m.toLane && m.toStep ? m.toStep : posLabel({ stage: m.toStage, lane: m.toLane }),
      label: moveLabel(m.moveKey),
    }
  }

  // ---------------------------------------------------------------- Checks

  /**
   * Before Target (SRS MKT-03): a lane, the organisation not excluded, a verified knowledge base (Configuration →
   * Knowledge base can make it a warning instead), and a main contact with a verified email and a LinkedIn profile
   * (what outreach needs). No tier, no signer named and stale facts are warnings, never blocks.
   */
  private async targetReady(db: Db, l: Pick<Lead, "brandId" | "personId">) {
    const blockers: string[] = []
    const warnings: string[] = []
    const b = await db.brand.findUnique({
      where: { id: l.brandId },
      select: { ...brandSelect, people: { where: { removedAt: null, person: { archivedAt: null } }, select: { isPrimary: true, person: { select: { id: true, firstName: true, lastName: true, email: true, emailStatus: true, emailCheck: true, linkedinUrl: true, buyingRoleCode: true } } } } },
    })
    if (!b) return { blockers: ["The brand wasn't found."], warnings }
    if (b.archivedAt) blockers.push("The brand is archived.")
    if (b.organisation.excluded) blockers.push(`${b.organisation.name} is excluded: don't approach it.`)
    if (!b.routingCode) blockers.push("Set the brand's lane.")
    if (!b.tierCode) warnings.push("No tier is set for the brand yet.")
    const contact = b.people.find((x) => x.person.id === l.personId)?.person ?? b.people.find((x) => x.isPrimary)?.person
    if (!contact) blockers.push("Link a main contact to the brand.")
    else {
      const name = `${contact.firstName} ${contact.lastName}`.trim()
      if (!contact.email) blockers.push(`Add ${name}'s email.`)
      else if (contact.emailCheck === "undeliverable") blockers.push(`lemlist's check says ${contact.email} is undeliverable: fix ${name}'s email.`)
      else if (contact.emailStatus !== "verified" && contact.emailCheck !== "deliverable" && contact.emailCheck !== "risky") blockers.push(`Verify ${name}'s email (${contact.email}): use Check email on the contact.`)
      else if (contact.emailCheck === "risky") warnings.push(`lemlist rated ${contact.email} risky (it may bounce).`)
      // LinkedIn: needed for Target only when Settings → Fields makes "LinkedIn profile" required for people.
      if (!contact.linkedinUrl) {
        const rule = await db.fieldRule.findFirst({ where: { entity: "person", key: "linkedin" } })
        if (rule?.required) blockers.push(`Add ${name}'s LinkedIn profile (required in Settings → Fields).`)
        else warnings.push(`${name} has no LinkedIn profile.`)
      }
    }
    if (!b.people.some((x) => x.person.buyingRoleCode === "SIGNER")) warnings.push("No signer is named yet. It will be flagged when a call is booked.")
    const kb = await this.facts.targetCheck(db, l.brandId)
    blockers.push(...kb.blockers)
    warnings.push(...kb.warnings)
    return { blockers, warnings }
  }

  private async hasSigner(db: Db, brandId: string) {
    return (await db.brandPerson.count({ where: { brandId, removedAt: null, person: { archivedAt: null, buyingRoleCode: "SIGNER" } } })) > 0
  }

  /** Locks the lead row for this transaction, so two moves can't race. */
  private async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT id FROM "lead" WHERE id = ${id}::uuid FOR UPDATE`
    const l = await db.lead.findUnique({ where: { id }, include: { brand: { select: { name: true } } } })
    if (!l) throw notFound("That lead")
    return l
  }

  // ---------------------------------------------------------------- Changing

  /** Writes the new position and its move row, and logs it. */
  private async apply(
    db: Db,
    l: Lead & { brand: { name: string } },
    to: Pos,
    flags: string[],
    until: Date | null,
    move: { moveKey: string; kind: "person" | "system" | "override" | "undo"; reasonCode?: string | null; reason?: string | null; eventKey?: string | null; actorId: string | null; actorLabel: string; undoOfId?: string; by: RequestUser | null; recommendation?: string | null; isOverride?: boolean },
    ip: string | null,
    /** Where it lands in its pipeline, when the move decides it (Move to Target, a custom step). */
    pipe?: { pipelineId: string | null; stageId: string | null },
  ) {
    const stageChanged = to.stage !== l.stage
    const toUntil = to.lane ? until : null
    const closed = isClosed(to)
    // The pipeline position follows the stage: the pipeline's stage of the new type. Back at Register the pipeline is
    // let go (it is chosen again at Target); a lead without one past Register runs in the default pipeline.
    let pipelineId = pipe ? pipe.pipelineId : l.pipelineId
    let stageId = pipe ? pipe.stageId : l.pipelineStageId
    if (!pipe && stageChanged) {
      if (to.stage === "register") [pipelineId, stageId] = [null, null]
      else {
        if (!pipelineId) pipelineId = (await db.pipeline.findFirst({ where: { isDefault: true, archivedAt: null }, select: { id: true } }))?.id ?? null
        // An Interested reply (Contacted → Warm) goes on to the stage after Contacted: a custom step there, else Warm.
        const interestedReply = l.stage === "contacted" && !l.lane && to.stage === "warm" && !to.lane
        stageId = pipelineId ? ((interestedReply ? await this.pipelines.afterContacted(db, pipelineId) : await this.pipelines.stageOfType(db, pipelineId, to.stage))?.id ?? null) : null
      }
    }
    await db.lead.update({
      where: { id: l.id },
      data: { stage: to.stage, lane: to.lane, laneUntil: toUntil, flags, pipelineId, pipelineStageId: stageId, ...(stageChanged || to.lane !== l.lane || stageId !== l.pipelineStageId ? { stageChangedAt: new Date() } : {}), closedAt: closed ? (l.closedAt ?? new Date()) : null },
    })
    // Stage actions (Settings → Pipelines). The email sequence on the Target stage: a lead arriving at Target waits for
    // review (Review & launch): someone with "Approve the weekly batch" reads every email, picks the launch
    // date and approves; nothing goes to lemlist before that. Undoing back to Target doesn't queue it again.
    const entered = stageId && stageId !== l.pipelineStageId && !to.lane && move.kind !== "undo" ? await db.pipelineStage.findUnique({ where: { id: stageId } }) : null
    const actions = ((entered?.actions ?? []) as StageAction[]).map((a) => a.type)
    // Forward in the pipeline (from a live stage to a later one): the booking emails and a step's sequence only go out
    // then, not when a lead comes back (a cancelled booking, Hot → Warm) or is undone.
    const prev = entered && l.pipelineStageId ? await db.pipelineStage.findUnique({ where: { id: l.pipelineStageId } }) : null
    const forward = !!entered && !l.lane && (!prev || prev.pipelineId !== entered.pipelineId || prev.position < entered.position)
    // When the Target stage has a checklist or form, or custom steps follow it, the sequence waits until that part of
    // the pipeline is finished (stageDone, or "Start outreach" on the lead).
    if (entered && to.stage === "target" && !(l.stage === "target" && !l.lane) && actions.includes("email_sequence")) {
      const waits = this.hasRequirements(entered) || !!(await this.pipelines.nextStep(db, pipelineId, stageId))
      if (!waits) await this.queueForReview(db, l, move.by ?? null, null)
    }
    // "Send a form" on the stage entered: the form's email with a personal link, 5 minutes later.
    for (const a of (entered?.actions ?? []) as StageAction[])
      if (a.type === "form") await this.queue.enqueue("forms.invite", { leadId: l.id, formId: a.formId, stageId: entered!.id }, { db, createdById: move.by?.id ?? null, maxAttempts: 3, runAt: new Date(Date.now() + AUTO_SEND_GRACE_MS) })
    // Outreach after a reply. Arriving at Warm from an earlier stage (an Interested reply, or an inbound enquiry): the
    // booking emails, when the Warm stage has that action. Any other way out of Contacted or Warm (not interested, not
    // now, suppressed, a booked call…): the lead's lemlist emails are stopped. Putting a lead on hold doesn't stop them.
    const fromOut = !l.lane && (l.stage === "contacted" || l.stage === "warm")
    const toWarm = !l.lane && ["register", "target", "contacted"].includes(l.stage) && to.stage === "warm" && !to.lane && move.kind !== "undo"
    const stays = to.stage === l.stage && to.lane === l.lane
    // The Warm stage's booking emails: when the lead reaches it going forward (straight from the Interested reply, or
    // from the custom steps after Contacted). A custom step's own sequence: when the lead reaches that step.
    if (forward && actions.includes("booking_emails") && entered!.type === "warm") await this.queue.enqueue("lemlist.booking_push", { leadId: l.id }, { db, createdById: move.by?.id ?? null, maxAttempts: 3, runAt: new Date(Date.now() + AUTO_SEND_GRACE_MS) })
    if (forward && actions.includes("email_sequence") && entered!.type === "custom") await this.queue.enqueue("lemlist.step_push", { leadId: l.id, stageId: entered!.id }, { db, createdById: move.by?.id ?? null, maxAttempts: 3, runAt: new Date(Date.now() + AUTO_SEND_GRACE_MS) })
    if (toWarm) {
      // Interested: lemlist already stopped the sequence on the reply; nothing to stop.
    } else if ((fromOut && !stays && to.lane !== "on_hold") || (l.lane === "nurture" && to.lane !== "nurture")) {
      // (Leaving Nurture stops its nurture emails too.)
      await this.queue.enqueue("lemlist.stop_lead", { leadId: l.id, why: `${posLabel(l)} → ${posLabel(to)}` }, { db, createdById: move.by?.id ?? null, maxAttempts: 6 })
    }
    // The pipeline stages' own names, for the history ("Email Sequence Step → Form Only" rather than "Warm → Warm").
    const stepName = async (id: string | null) => (id ? ((await db.pipelineStage.findUnique({ where: { id }, select: { name: true } }))?.name ?? null) : null)
    const row = await db.leadMove.create({
      data: {
        leadId: l.id,
        moveKey: move.moveKey,
        kind: move.kind,
        fromStep: await stepName(l.pipelineStageId),
        toStep: await stepName(stageId),
        fromStage: l.stage,
        fromLane: l.lane,
        fromUntil: l.laneUntil,
        fromFlags: l.flags,
        toStage: to.stage,
        toLane: to.lane,
        toUntil,
        toFlags: flags,
        reasonCode: move.reasonCode ?? null,
        reason: move.reason ?? null,
        eventKey: move.eventKey ?? null,
        actorId: move.actorId,
        actorLabel: move.actorLabel,
        undoOfId: move.undoOfId ?? null,
        recommendation: move.recommendation ?? null,
        isOverride: move.isOverride ?? false,
      },
    })
    const before = [posLabel(l), showDate(l.laneUntil) && `Until ${showDate(l.laneUntil)}`, l.flags.length ? `Flags: ${l.flags.join(", ")}` : ""].filter(Boolean).join("\n")
    const after = [posLabel(to), toUntil && `Until ${showDate(toUntil)}`, flags.length ? `Flags: ${flags.join(", ")}` : ""].filter(Boolean).join("\n")
    await this.audit.record(
      {
        actor: move.by ?? { label: move.actorLabel },
        section: SECTION,
        action: `${l.brand.name}: ${move.kind === "undo" ? "undid the last move" : moveLabel(move.moveKey)}`,
        entityType: "lead",
        entityId: l.id,
        before,
        after,
        reason: [move.reasonCode, move.reason].filter(Boolean).join(": ") || null,
        ip,
      },
      db,
    )
    return row
  }

  /** A new journey for a brand, at Register. A brand has one open lead at a time. */
  async openIn(db: Db, brandId: string, opts: { personId?: string | null; source?: string; importBatchId?: string | null; gates?: Record<string, { value: GateValue; applies: boolean }>; gateNote?: string }, me: RequestUser, ip: string | null) {
    const b = await db.brand.findUnique({ where: { id: brandId }, select: { ...brandSelect, people: { where: { removedAt: null, isPrimary: true }, select: { personId: true } } } })
    if (!b) throw notFound("That brand")
    if (b.archivedAt) throw badRequest(`${b.name} is archived.`)
    if (b.organisation.excluded) throw badRequest(`${b.organisation.name} is excluded, so no lead can be opened for ${b.name}.`)
    const open = await db.lead.findFirst({ where: { brandId, closedAt: null } })
    if (open) throw conflict(`${b.name} already has an open lead at ${posLabel(open)}.`)
    let personId = opts.personId ?? b.people[0]?.personId ?? null
    if (opts.personId) {
      const link = await db.brandPerson.findFirst({ where: { brandId, personId: opts.personId, removedAt: null } })
      if (!link) throw badRequest("The main contact must be one of the brand's people.")
      personId = opts.personId
    }
    const lead = await db.lead.create({ data: { brandId, personId, source: opts.source ?? "outbound", stage: "register", importBatchId: opts.importBatchId ?? null, createdById: me.id } })
    await db.leadMove.create({ data: { leadId: lead.id, moveKey: "open", kind: "person", toStage: "register", actorId: me.id, actorLabel: actorLabel(me) } })
    const fromImport = opts.gates && Object.keys(opts.gates).length ? opts.gates : null
    await this.gates.initFor(db, lead.id, fromImport ?? {}, fromImport ? { me, note: opts.gateNote ?? "Brand Register import" } : null)
    await this.audit.record({ actor: me, section: SECTION, action: `${b.name}: lead opened at Register`, entityType: "lead", entityId: lead.id, after: `Source: ${lead.source}`, ip }, db)
    return lead
  }

  /**
   * An inbound enquiry accepted in Enquiries: the brand's lead goes to Warm in a pipeline (the form's, else the
   * default), and the Warm stage's actions run (the booking link). No open lead: one is opened straight at Warm. A
   * lead already at Warm or further, or in a side lane, stays where it is.
   */
  async enterInbound(brandId: string, personId: string, pipelineId: string | null, note: string, me: RequestUser, ip: string | null) {
    return this.prisma.$transaction(async (tx) => {
      const open = await tx.lead.findFirst({ where: { brandId, closedAt: null } })
      if (open && (open.lane || !["register", "target", "contacted"].includes(open.stage))) return { leadId: open.id, moved: false, at: posLabel(open), pipeline: null as string | null }
      const pid = open?.pipelineId ?? pipelineId
      const pl = pid ? await tx.pipeline.findFirst({ where: { id: pid, archivedAt: null } }) : await tx.pipeline.findFirst({ where: { isDefault: true, archivedAt: null, status: "live" } })
      if (!pl) throw badRequest("No pipeline is live yet (Settings \u2192 Pipelines).")
      if (!open && pl.status !== "live") throw badRequest(`${pl.name} isn't live, so leads can't join it.`)
      const warm = await this.pipelines.stageOfType(tx, pl.id, "warm")
      if (!warm) throw badRequest(`${pl.name} has no Warm stage.`)
      if (open) {
        await tx.lead.update({ where: { id: open.id }, data: { personId, source: open.stage === "register" ? "enquiry" : open.source } })
        const l = await this.lock(tx, open.id)
        await this.apply(tx, l, { stage: "warm", lane: null }, l.flags.filter((f) => f !== "reply_received"), null, { moveKey: "inbound", kind: "person", reason: note, actorId: me.id, actorLabel: actorLabel(me), by: me }, ip, { pipelineId: pl.id, stageId: warm.id })
        return { leadId: open.id, moved: true, at: "Warm", pipeline: pl.name }
      }
      const b = await tx.brand.findUnique({ where: { id: brandId }, select: { name: true } })
      const lead = await tx.lead.create({ data: { brandId, personId, source: "enquiry", stage: "warm", pipelineId: pl.id, pipelineStageId: warm.id, createdById: me.id } })
      await tx.leadMove.create({ data: { leadId: lead.id, moveKey: "inbound", kind: "person", toStage: "warm", reason: note, actorId: me.id, actorLabel: actorLabel(me) } })
      await this.gates.initFor(tx, lead.id, {}, null)
      await this.audit.record({ actor: me, section: SECTION, action: `${b?.name ?? "A brand"}: lead opened at Warm (inbound enquiry)`, entityType: "lead", entityId: lead.id, after: `Pipeline: ${pl.name}`, reason: note, ip }, tx)
      // A new lead at Warm: the stage's actions, as for a lead moving in.
      for (const a of (warm.actions ?? []) as StageAction[]) {
        if (a.type === "booking_emails") await this.queue.enqueue("lemlist.booking_push", { leadId: lead.id }, { db: tx, createdById: me.id, maxAttempts: 3, runAt: new Date(Date.now() + AUTO_SEND_GRACE_MS) })
        if (a.type === "form") await this.queue.enqueue("forms.invite", { leadId: lead.id, formId: a.formId, stageId: warm.id }, { db: tx, createdById: me.id, maxAttempts: 3, runAt: new Date(Date.now() + AUTO_SEND_GRACE_MS) })
      }
      return { leadId: lead.id, moved: true, at: "Warm", pipeline: pl.name }
    })
  }

  async open(brandId: string, dto: OpenLeadDto, me: RequestUser, ip: string | null) {
    const lead = await this.prisma.$transaction((tx) => this.openIn(tx, brandId, dto, me, ip))
    return this.get(lead.id, me)
  }

  /** Opens a Register lead for every active brand that never had one (brands added before leads existed). */
  async openMissing(me: RequestUser, ip: string | null) {
    const brands = await this.prisma.brand.findMany({ where: { archivedAt: null, leads: { none: {} }, organisation: { excluded: false, archivedAt: null } }, select: { id: true } })
    let opened = 0
    for (const b of brands) {
      await this.prisma.$transaction((tx) => this.openIn(tx, b.id, {}, me, ip))
      opened++
    }
    return { opened }
  }

  /** A person's move: checked against the journey, their permission, the required reason or date, and any check. */
  async move(id: string, dto: MoveDto, me: RequestUser, ip: string | null) {
    await this.prisma.$transaction((tx) => this.moveIn(tx, id, dto, me, ip))
    return this.get(id, me)
  }

  private async moveIn(db: Db, id: string, dto: MoveDto, me: RequestUser, ip: string | null) {
    if (dto.moveKey === PIPELINE_NEXT) return this.nextStepIn(db, id, dto, me, ip)
    const def: MoveDef | undefined = MOVES.find((m) => m.key === dto.moveKey)
    if (!def) throw badRequest(`There's no move called ${dto.moveKey}.`)
    if (!me.permissions.has(def.permission)) throw forbidden(`Your roles don't allow "${def.label}".`)
    const l = await this.lock(db, id)
    const from = pos(l)
    if (!def.from(from)) throw conflict(`${l.brand.name} is at ${posLabel(from)}, so "${def.label}" isn't possible. Reload to see where it is now.`)
    if (def.needsFlag && !l.flags.includes(def.needsFlag)) throw conflict(`No reply has come in for ${l.brand.name} yet. If they replied another way (phone, another inbox), record "Reply received" from the lead's ⋯ menu first.`)
    let reasonCode: string | null = null
    if (def.reasonList) {
      if (!dto.reasonCode) throw badRequest("Pick a reason.")
      const v = await db.listValue.findUnique({ where: { listKey_code: { listKey: def.reasonList, code: dto.reasonCode } } })
      if (!v || v.retiredAt) throw badRequest("Pick a reason from the list.")
      reasonCode = v.label
    }
    const reason = dto.reason?.trim() || null
    if (def.reasonRequired && !reason) throw badRequest("Say why.")
    const until = dateOnly(dto.until)
    if (def.untilRequired && !until) throw badRequest("Pick the date.")
    if (until && until.getTime() < Date.now() - 86_400_000) throw badRequest("The date is in the past.")
    if (def.check === "target_ready") {
      const r = await this.targetReady(db, l)
      if (r.blockers.length) throw badRequest(`${l.brand.name} isn't ready for Target: ${r.blockers.join(" ")}`)
    }
    let flags = [...new Set([...l.flags.filter((f) => !(def.clear ?? []).includes(f)), ...(def.set ?? [])])]
    // A decision against the gates' recommendation is allowed (gates never block) but is an override: it needs a
    // reason from Lists → Override reasons and one line, and the lead is flagged.
    let recommendation: string | null = null
    let isOverride = false
    let overrideNote: string | null = null
    if (def.decision) {
      const rec = (await this.gates.recommendations(db, id))[def.decision.stage]
      recommendation = rec.label
      if (!def.decision.agrees.includes(rec.value)) {
        if (!dto.overrideReasonCode || !dto.overrideReason?.trim()) throw badRequest(`The gates recommend ${rec.label} for ${l.brand.name} (${rec.reasons.join("; ") || "all pass"}). To ${def.label.toLowerCase()} anyway, pick an override reason and write one line.`)
        const v = await db.listValue.findUnique({ where: { listKey_code: { listKey: "override_reason", code: dto.overrideReasonCode } } })
        if (!v || v.retiredAt) throw badRequest("Pick an override reason from the list.")
        isOverride = true
        overrideNote = `Override (recommended ${rec.label}): ${v.label}: ${dto.overrideReason.trim()}`
        flags = [...new Set([...flags, "decision_override"])]
      }
    }
    // A forward move needs the current pipeline stage finished (checklist ticked, forms answered); otherwise it's an
    // override: an override reason and one line, flagged on the lead.
    if (isForward(from, def.to(from))) {
      const missing = await this.missing(db, l)
      if (missing.length) {
        const note = await this.stepOverride(db, dto, l.brand.name, missing)
        overrideNote = [overrideNote, note].filter(Boolean).join(" · ")
        isOverride = true
        flags = [...new Set([...flags, "step_override"])]
      }
    }
    // Move to Target puts the lead in a pipeline: the one picked, or the default.
    let pipe: { pipelineId: string; stageId: string } | undefined
    let pipeNote: string | null = null
    if (def.key === "to_target") {
      const t = await this.pipelines.forTarget(db, dto.pipelineId)
      pipe = { pipelineId: t.pipeline.id, stageId: t.stage.id }
      pipeNote = `Pipeline: ${t.pipeline.name}`
    }
    await this.apply(
      db,
      l,
      def.to(from),
      flags,
      until,
      { moveKey: def.key, kind: "person", reasonCode, reason: [reason, overrideNote, pipeNote].filter(Boolean).join(" · ") || null, actorId: me.id, actorLabel: actorLabel(me), by: me, recommendation, isOverride },
      ip,
      pipe,
    )
  }

  /** A custom step of the lead's pipeline: on to the next step, by hand. The stage and lane don't change. */
  private async nextStepIn(db: Db, id: string, dto: MoveDto, me: RequestUser, ip: string | null) {
    if (!me.permissions.has("records.edit")) throw forbidden(`Your roles don't allow moving leads between pipeline steps.`)
    const l = await this.lock(db, id)
    if (l.lane || isClosed(l)) throw conflict(`${l.brand.name} is at ${posLabel(l)}, so it can't move to a pipeline step.`)
    const missing = await this.missing(db, l)
    const note = missing.length ? await this.stepOverride(db, dto, l.brand.name, missing) : null
    let flags = missing.length ? [...new Set([...l.flags, "step_override"])] : l.flags
    const next = await this.pipelines.nextStep(db, l.pipelineId, l.pipelineStageId, l.stage)
    if (next) {
      const cur = l.pipelineStageId ? await db.pipelineStage.findUnique({ where: { id: l.pipelineStageId } }) : null
      // A step that sends emails moves on with the Interested reply: only once a reply has come in; it clears the flag.
      if (this.sendsSequence(cur)) {
        if (!l.flags.includes("reply_received")) throw conflict(`No reply has come in to ${l.brand.name}'s step emails yet. If they replied another way, record "Reply received" from the lead's ⋯ menu first.`)
        flags = flags.filter((f) => f !== "reply_received")
      }
      await this.apply(db, l, pos(l), flags, l.laneUntil, { moveKey: PIPELINE_NEXT, kind: missing.length ? "override" : "person", reason: [this.sendsSequence(cur) ? "Reply: Interested" : null, dto.reason?.trim(), `Step: ${next.name}`, note].filter(Boolean).join(" · "), actorId: me.id, actorLabel: actorLabel(me), by: me, isOverride: !!missing.length }, ip, { pipelineId: l.pipelineId, stageId: next.id })
      return
    }
    if (!(await this.outreachWaiting(db, l))) throw conflict(`${l.brand.name} has no next step here. Reload to see where it is now.`)
    if (missing.length) await db.lead.update({ where: { id: l.id }, data: { flags } })
    await this.startOutreach(db, l, me, [dto.reason?.trim(), note].filter(Boolean).join(" · ") || null, ip)
  }

  // ---------------------------------------------------------------- Stage requirements

  /** A custom step with "Send the email sequence": it waits for an Interested reply before the lead moves on. */
  private sendsSequence(stage: { type: string; actions: unknown } | null) {
    return stage?.type === "custom" && ((stage.actions ?? []) as StageAction[]).some((a) => a.type === "email_sequence")
  }

  /** Whether a stage asks for anything (a checklist or a form) before the lead moves on. */
  private hasRequirements(stage: { actions: unknown } | null) {
    return ((stage?.actions ?? []) as StageAction[]).some((a) => a.type === "checklist" || a.type === "form")
  }

  /** What the lead's current stage still needs: unticked checklist items, forms nobody has answered yet. */
  private async missing(db: Db, l: Pick<Lead, "id" | "pipelineStageId">) {
    if (!l.pipelineStageId) return []
    const stage = await db.pipelineStage.findUnique({ where: { id: l.pipelineStageId } })
    const out: string[] = []
    for (const a of (stage?.actions ?? []) as StageAction[]) {
      if (a.type === "checklist") {
        const ticks = await db.leadChecklistTick.findMany({ where: { leadId: l.id, stageId: stage!.id, undoneAt: null }, select: { item: true } })
        for (const item of a.items) if (!ticks.some((t) => t.item === item)) out.push(`Tick "${item}"`)
      }
      if (a.type === "form") {
        const answered = await db.formInvite.count({ where: { leadId: l.id, formId: a.formId, answeredAt: { not: null } } })
        if (!answered) {
          const f = await db.form.findUnique({ where: { id: a.formId }, select: { name: true } })
          out.push(`Get "${f?.name ?? "the form"}" answered`)
        }
      }
    }
    return out
  }

  /** Moving on with a stage not finished: an override reason from the list and one line. Returns the note. */
  private async stepOverride(db: Db, dto: { overrideReasonCode?: string | null; overrideReason?: string }, brand: string, missing: string[]) {
    if (!dto.overrideReasonCode || !dto.overrideReason?.trim()) throw badRequest(`${brand}'s stage isn't finished: ${missing.join("; ")}. To move on anyway, pick an override reason and write one line.`)
    const v = await db.listValue.findUnique({ where: { listKey_code: { listKey: "override_reason", code: dto.overrideReasonCode } } })
    if (!v || v.retiredAt) throw badRequest("Pick an override reason from the list.")
    return `Override (stage not finished: ${missing.join("; ")}): ${v.label}: ${dto.overrideReason.trim()}`
  }

  /** At the end of the Target part (no custom step after it), with the outreach sequence not sent yet. */
  private async outreachWaiting(db: Db, l: Pick<Lead, "id" | "stage" | "lane" | "pipelineId" | "pipelineStageId">) {
    if (l.stage !== "target" || l.lane || !l.pipelineId) return false
    if (await this.pipelines.nextStep(db, l.pipelineId, l.pipelineStageId)) return false
    // Already waiting for review, or approved and scheduled: nothing more to start here.
    if (await db.outreachRelease.findFirst({ where: { leadId: l.id, kind: "sequence", status: { in: ["review", "scheduled"] } } })) return false
    return !(await db.outreachSend.findFirst({ where: { leadId: l.id, kind: "sequence", status: { not: "failed" } } }))
  }

  /** Whether the pipeline's Target stage sends the email sequence by itself ("Send the email sequence"). */
  private async targetSends(db: Db, pipelineId: string | null) {
    const target = pipelineId ? await this.pipelines.stageOfType(db, pipelineId, "target") : null
    return ((target?.actions ?? []) as StageAction[]).some((a) => a.type === "email_sequence")
  }

  /** The Target part is finished: the email sequence goes to lemlist (once), even when the Target stage doesn't name
   *  a template (the template matrix picks it by category, sub-category and lane). */
  private async startOutreach(db: Db, l: Lead & { brand: { name: string } }, by: RequestUser | null, note: string | null, ip: string | null) {
    await this.queueForReview(db, l, by, note)
    await this.audit.record({ actor: by ?? { label: "System (pipeline)" }, section: SECTION, action: `${l.brand.name}: Target steps finished; outreach waiting for review`, entityType: "lead", entityId: l.id, reason: note, ip }, db)
  }

  /** The lead's outreach waits for review and a launch date (one open review per lead). */
  private async queueForReview(db: Db, l: Pick<Lead, "id" | "brandId">, by: RequestUser | null, note: string | null) {
    const open = await db.outreachRelease.findFirst({ where: { leadId: l.id, kind: "sequence", status: { in: ["review", "scheduled"] } } })
    if (open) return open
    const sent = await db.outreachSend.findFirst({ where: { leadId: l.id, kind: "sequence", status: { not: "failed" } } })
    if (sent) return null
    const r = await db.outreachRelease.create({ data: { leadId: l.id, brandId: l.brandId, kind: "sequence", status: "review", note } })
    await this.audit.record({ actor: by ?? { label: "System (pipeline)" }, section: SECTION, action: "Outreach waiting for review before sending", entityType: "lead", entityId: l.id, reason: note }, db)
    return r
  }

  /**
   * After a checklist tick or a form answer: when the lead's current stage asks for something and it's all done, the
   * lead moves on by itself: to the next custom step, or (at the end of the Target part) its outreach starts.
   */
  async stageDone(leadId: string, by: RequestUser | null) {
    await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, leadId)
      if (l.lane || isClosed(l) || !l.pipelineStageId) return
      const stage = await tx.pipelineStage.findUnique({ where: { id: l.pipelineStageId } })
      // A step that sends emails isn't finished by its checklist or form alone: it waits for the Interested reply.
      if (!this.hasRequirements(stage) || this.sendsSequence(stage) || (await this.missing(tx, l)).length) return
      const next = await this.pipelines.nextStep(tx, l.pipelineId, l.pipelineStageId, l.stage)
      if (next) {
        await this.apply(tx, l, pos(l), l.flags, l.laneUntil, { moveKey: PIPELINE_NEXT, kind: "system", reason: `${stage!.name} finished · Step: ${next.name}`, actorId: null, actorLabel: by ? `System (after ${actorLabel(by)})` : "System (form answered)", by }, null, { pipelineId: l.pipelineId, stageId: next.id })
      } else if ((await this.outreachWaiting(tx, l)) && (stage!.type === "custom" || (await this.targetSends(tx, l.pipelineId)))) {
        // The last step before Contacted is finished: outreach starts by itself, as Target used to start it (the
        // Target stage's template, or the template matrix by category, sub-category and lane). On the Target stage
        // itself (no steps after it), only when it has "Send the email sequence".
        await this.startOutreach(tx, l, null, `${stage!.name} finished`, null)
      }
    })
  }

  /**
   * An Interested reply to a custom step's own sequence (marked in lemlist): the lead moves on to its next stage, as
   * "Next step" would, when it is still at that step and the step's checklist and forms are done. Applied once.
   */
  async stepInterested(leadId: string, stageId: string, eventKey: string, note: string) {
    return this.prisma.$transaction(async (tx) => {
      if (await tx.leadMove.findUnique({ where: { eventKey } })) return "Already applied."
      const l = await this.lock(tx, leadId)
      if (l.lane || isClosed(l) || l.pipelineStageId !== stageId) return "Recorded (the lead has moved on from that step)."
      const next = await this.pipelines.nextStep(tx, l.pipelineId, l.pipelineStageId, l.stage)
      if (!next) return "Recorded (no next step after it; move the lead on by hand)."
      const missing = await this.missing(tx, l)
      if (missing.length) return `Recorded (interested, but the step isn't finished: ${missing.join("; ")}).`
      await this.apply(tx, l, pos(l), l.flags.filter((f) => f !== "reply_received"), l.laneUntil, { moveKey: PIPELINE_NEXT, kind: "system", reason: `${note} · Step: ${next.name}`, eventKey, actorId: null, actorLabel: "System (lemlist)", by: null }, null, { pipelineId: l.pipelineId, stageId: next.id })
      return `Interested: moved on to ${next.name}.`
    })
  }

  /** Ticks or unticks a checklist item of the lead's current pipeline stage. */
  async tick(id: string, dto: { item: string; done: boolean }, me: RequestUser, ip: string | null) {
    if (!me.permissions.has("records.edit")) throw forbidden("Your roles don't allow ticking checklists.")
    await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, id)
      const stage = l.pipelineStageId ? await tx.pipelineStage.findUnique({ where: { id: l.pipelineStageId } }) : null
      const list = ((stage?.actions ?? []) as StageAction[]).find((a) => a.type === "checklist")
      if (!stage || !list || list.type !== "checklist" || !list.items.includes(dto.item)) throw badRequest("That item isn't on this stage's checklist.")
      const open = await tx.leadChecklistTick.findFirst({ where: { leadId: id, stageId: stage.id, item: dto.item, undoneAt: null } })
      if (dto.done === !!open) return
      if (dto.done) await tx.leadChecklistTick.create({ data: { leadId: id, stageId: stage.id, item: dto.item, doneById: me.id, doneByLabel: actorLabel(me) } })
      else await tx.leadChecklistTick.update({ where: { id: open!.id }, data: { undoneAt: new Date() } })
      await this.audit.record({ actor: me, section: SECTION, action: `${l.brand.name}: ${dto.done ? "ticked" : "unticked"} "${dto.item}" (${stage.name})`, entityType: "lead", entityId: id, ip }, tx)
    })
    if (dto.done) await this.stageDone(id, me)
    return this.get(id, me)
  }

  /** The same move for many leads; each lead succeeds or fails on its own, with the reason. */
  async bulkMove(ids: string[], dto: MoveDto, me: RequestUser, ip: string | null) {
    const results: { id: string; ok: boolean; message: string }[] = []
    for (const id of [...new Set(ids)]) {
      try {
        await this.prisma.$transaction((tx) => this.moveIn(tx, id, dto, me, ip))
        results.push({ id, ok: true, message: "" })
      } catch (e) {
        results.push({ id, ok: false, message: e instanceof Error ? e.message : String(e) })
      }
    }
    return { moved: results.filter((r) => r.ok).length, refused: results.filter((r) => !r.ok).length, results }
  }

  /**
   * A buyer event (delivered, reply, booking…). Each event is applied once, keyed by its id. Outreach and bookings
   * will send these; until then people with "Override" can record one by hand to test the journey.
   */
  async event(id: string, dto: EventDto, actor: RequestUser | null, ip: string | null) {
    const def = EVENTS.find((e) => e.type === dto.type)
    if (!def) throw badRequest(`There's no event called ${dto.type}.`)
    const eventKey = dto.eventKey?.trim() || `manual:${randomUUID()}`
    const result = await this.prisma.$transaction(async (tx) => {
      if (await tx.leadMove.findUnique({ where: { eventKey } })) return { ignored: true }
      const l = await this.lock(tx, id)
      const from = pos(l)
      if (!def.from(from)) throw conflict(`"${def.label}" doesn't apply to a lead at ${posLabel(from)}.`)
      let flags = [...new Set([...l.flags.filter((f) => !(def.clear ?? []).includes(f)), ...(def.set ?? [])])]
      if (def.signerCheck && !(await this.hasSigner(tx, l.brandId))) flags = [...new Set([...flags, "no_signer"])]
      const label = actor ? `System (recorded by ${actor.name})` : "System"
      await this.apply(tx, l, def.to(from), flags, dateOnly(dto.until) ?? l.laneUntil, { moveKey: `event.${def.type}`, kind: "system", reason: dto.note?.trim() || null, eventKey, actorId: null, actorLabel: label, by: actor }, ip)
      return { ignored: false }
    })
    return actor ? { ...result, lead: await this.get(id, actor) } : result
  }

  /** Puts a lead anywhere, outside the journey's moves. Needs "Override" and a reason; flagged on the lead. */
  async override(id: string, dto: OverrideDto, me: RequestUser, ip: string | null) {
    if (!(STAGES as readonly string[]).includes(dto.stage)) throw badRequest("Pick a stage.")
    if (dto.lane && !(LANES as readonly string[]).includes(dto.lane)) throw badRequest("Pick a side lane, or none.")
    const reason = dto.reason?.trim()
    if (!reason) throw badRequest("Say why you're overriding.")
    const until = dateOnly(dto.until)
    await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, id)
      const to: Pos = { stage: dto.stage as Stage, lane: (dto.lane as Lane) || null }
      if (to.stage === l.stage && to.lane === l.lane) throw badRequest(`It's already at ${posLabel(to)}.`)
      if (isClosed(l) && !isClosed(to)) {
        const other = await tx.lead.findFirst({ where: { brandId: l.brandId, closedAt: null, id: { not: l.id } } })
        if (other) throw conflict(`${l.brand.name} already has another open lead at ${posLabel(other)}.`)
      }
      await this.apply(tx, l, to, [...new Set([...l.flags, "override"])], until, { moveKey: "override", kind: "override", reason, actorId: me.id, actorLabel: actorLabel(me), by: me }, ip)
    })
    return this.get(id, me)
  }

  /** Undoes the newest move that isn't undone yet: the lead goes back exactly where it was before it. */
  async undo(id: string, dto: UndoDto, me: RequestUser, ip: string | null) {
    const reason = dto.reason?.trim()
    if (!reason) throw badRequest("Say why you're undoing it.")
    await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, id)
      const last = await tx.leadMove.findFirst({ where: { leadId: id, undoneAt: null, kind: { not: "undo" } }, orderBy: { at: "desc" } })
      if (!last) throw badRequest("There's nothing to undo.")
      if (!last.fromStage) throw badRequest("Opening a lead can't be undone. Mark it Not pursued instead.")
      if (last.toStage !== l.stage || last.toLane !== l.lane) throw conflict("The lead moved since; reload and try again.")
      const back: Pos = { stage: last.fromStage as Stage, lane: (last.fromLane as Lane | null) ?? null }
      if (isClosed(l) && !isClosed(back)) {
        const other = await tx.lead.findFirst({ where: { brandId: l.brandId, closedAt: null, id: { not: l.id } } })
        if (other) throw conflict(`${l.brand.name} already has another open lead at ${posLabel(other)}.`)
      }
      await tx.leadMove.update({ where: { id: last.id }, data: { undoneAt: new Date(), undoneById: me.id } })
      // Undoing "Next step": back to the pipeline stage just before the current one.
      let pipe: { pipelineId: string | null; stageId: string | null } | undefined
      if (last.moveKey === PIPELINE_NEXT && l.pipelineId) {
        const stages = await tx.pipelineStage.findMany({ where: { pipelineId: l.pipelineId, removedAt: null }, orderBy: { position: "asc" } })
        const i = stages.findIndex((x) => x.id === l.pipelineStageId)
        pipe = { pipelineId: l.pipelineId, stageId: (i > 0 ? stages.at(i - 1)?.id : null) ?? l.pipelineStageId }
      }
      await this.apply(tx, l, back, last.fromFlags, last.fromUntil, { moveKey: "undo", kind: "undo", reason, actorId: me.id, actorLabel: actorLabel(me), undoOfId: last.id, by: me }, ip, pipe)
    })
    return this.get(id, me)
  }

  /** Changes the lead's main contact (one of the brand's people). */
  async setPerson(id: string, personId: string | null, me: RequestUser, ip: string | null) {
    await this.prisma.$transaction(async (tx) => {
      const l = await this.lock(tx, id)
      if (personId) {
        const link = await tx.brandPerson.findFirst({ where: { brandId: l.brandId, personId, removedAt: null }, include: { person: true } })
        if (!link) throw badRequest("The main contact must be one of the brand's people.")
      }
      if (l.personId === personId) return
      const names = await tx.person.findMany({ where: { id: { in: [l.personId, personId].filter((x): x is string => !!x) } }, select: { id: true, firstName: true, lastName: true } })
      const nameOf = (pid: string | null) => {
        const p = names.find((n) => n.id === pid)
        return p ? `${p.firstName} ${p.lastName}`.trim() : "—"
      }
      await tx.lead.update({ where: { id }, data: { personId } })
      await this.audit.record({ actor: me, section: SECTION, action: `${l.brand.name}: changed the lead's main contact`, entityType: "lead", entityId: id, before: nameOf(l.personId), after: nameOf(personId), ip }, tx)
    })
    return this.get(id, me)
  }

  // ---------------------------------------------------------------- Date rules (the daily lane check)

  /**
   * Applies the date rules for `today` (a local date in the company time zone): Nurture, Parked and On hold come
   * back on their date; Watch moves to Nurture after `watchDays`; Rested is flagged after `restMonths`. Each rule
   * applies once per lead per day (keyed), so running it twice changes nothing. Returns a one-line summary.
   */
  async runTimers(today: string, watchDays: number, restMonths: number) {
    const day = new Date(`${today}T00:00:00Z`)
    const watchCutoff = new Date(day.getTime() - watchDays * 86_400_000)
    const restCutoff = new Date(day)
    restCutoff.setUTCMonth(restCutoff.getUTCMonth() - restMonths)
    const due = await this.prisma.lead.findMany({
      where: {
        closedAt: null,
        OR: [
          { lane: { in: ["nurture", "parked", "on_hold"] }, laneUntil: { lte: day } },
          { lane: "watch", stageChangedAt: { lte: watchCutoff } },
          { lane: "rested", stageChangedAt: { lte: restCutoff }, NOT: { flags: { has: "eligible_again" } } },
        ],
      },
      select: { id: true, lane: true },
    })
    const counts: Record<string, number> = {}
    const errors: string[] = []
    for (const d of due) {
      const rule = d.lane === "nurture" ? "nurture_due" : d.lane === "parked" ? "parked_due" : d.lane === "on_hold" ? "hold_due" : d.lane === "watch" ? "watch_due" : "rest_over"
      try {
        const moved = await this.prisma.$transaction((tx) => this.timerIn(tx, d.id, rule, today))
        if (moved) counts[rule] = (counts[rule] ?? 0) + 1
      } catch (e) {
        errors.push(`${d.id}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (errors.length) throw new Error(`${errors.length} of ${due.length} leads failed: ${errors.slice(0, 3).join("; ")}`)
    const parts = Object.entries(counts).map(([k, n]) => `${n} × ${moveLabel(`timer.${k}`)}`)
    return parts.length ? parts.join("; ") : "Nothing due today."
  }

  private async timerIn(db: Db, id: string, rule: string, today: string) {
    const eventKey = `timer:${rule}:${id}:${today}`
    if (await db.leadMove.findUnique({ where: { eventKey } })) return false
    const l = await this.lock(db, id)
    const from = pos(l)
    let to: Pos = from
    let flags = l.flags
    if (rule === "nurture_due" && from.lane === "nurture") to = { ...from, lane: null }
    else if (rule === "parked_due" && from.lane === "parked") to = { stage: "register", lane: null }
    else if (rule === "hold_due" && from.lane === "on_hold") to = { ...from, lane: null }
    else if (rule === "watch_due" && from.lane === "watch") to = { ...from, lane: "nurture" }
    else if (rule === "rest_over" && from.lane === "rested" && !l.flags.includes("eligible_again")) flags = [...l.flags, "eligible_again"]
    else return false
    if (to.lane !== "rested") flags = flags.filter((f) => f !== "eligible_again")
    await this.apply(db, l, to, flags, null, { moveKey: `timer.${rule}`, kind: "system", eventKey, actorId: null, actorLabel: "System (daily lane check)", by: null }, null)
    return true
  }

  /** The journey for the screens: stages, lanes and labels. */
  journey() {
    return {
      stages: STAGES.map((s) => ({ key: s, label: STAGE_LABELS[s] })),
      lanes: LANES.map((l) => ({ key: l, label: LANE_LABELS[l] })),
      events: EVENTS.map((e) => ({ type: e.type, label: e.label })),
      flags: FLAG_LABELS,
    }
  }
}
