import { Injectable, Logger, type OnModuleInit } from "@nestjs/common"
import type { Pipeline, PipelineStage, Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, notFound } from "../common/errors"
import type { RequestUser } from "../common/request-user"
import { PrismaService } from "../prisma/prisma.service"
import {
  ACTION_LABELS,
  ACTION_STAGES,
  cleanActions,
  CORE_TYPES,
  publishProblems,
  STAGE_TYPE_HELP,
  STAGE_TYPE_LABELS,
  STAGE_TYPES,
  type StageAction,
  type StageType,
} from "./pipeline-rules"

// Lead pipelines (Settings → Pipelines). A pipeline is a list of stages built from the journey's building blocks,
// each with the actions that run when a lead enters it. Built while draft; once live it is locked (duplicate it to
// change it); inactive pipelines aren't offered at Target but their leads carry on. Nothing is hard-deleted.

const SECTION = "Pipelines"
type Db = Prisma.TransactionClient
type StageInput = { id?: string; type?: string; name?: string; description?: string | null; actions?: unknown }

const DEFAULT_STAGES: { type: StageType; name: string; description: string }[] = [
  { type: "register", name: "Register", description: "Researched brands, gates 01–03 captured. The system recommends which to pursue." },
  { type: "target", name: "Target", description: "Released for outreach and assigned to this pipeline." },
  { type: "contacted", name: "Contacted", description: "The first email is delivered; the sequence carries on." },
  { type: "warm", name: "Warm", description: "Interested reply (or an inbound enquiry). The booking link goes out." },
  { type: "hot", name: "Hot", description: "A qualifying call is booked." },
  { type: "sql", name: "SQL", description: "Qualified on the call (gates 04–06). Ready for the Deal pipeline." },
]

@Injectable()
export class PipelinesService implements OnModuleInit {
  private readonly log = new Logger("Pipelines")

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** The first start after this feature: a live "Default pipeline" from today's stages and Outreach switches. */
  async onModuleInit() {
    try {
      await this.ensureDefault()
    } catch (e) {
      this.log.warn(`Pipelines not ready (run the migration?): ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private async ensureDefault() {
    let def = await this.prisma.pipeline.findFirst({ where: { isDefault: true, archivedAt: null } })
    if (!def && !(await this.prisma.pipeline.count())) {
      const state = async (key: string) => ((await this.prisma.integrationState.findUnique({ where: { key } }))?.value as { on?: boolean } | null)?.on === true
      const [auto, booking] = [await state("outreach.auto"), await state("outreach.booking_auto")]
      def = await this.prisma.$transaction(async (tx) => {
        const p = await tx.pipeline.create({ data: { name: "Default pipeline", description: "Today's journey: outbound from Register, inbound from Warm.", status: "live", isDefault: true, publishedAt: new Date() } })
        for (const [i, s] of DEFAULT_STAGES.entries()) {
          const actions: StageAction[] = []
          if (s.type === "target" && auto) actions.push({ type: "email_sequence", template: "matrix" })
          if (s.type === "warm" && booking) actions.push({ type: "booking_emails", template: "matrix", reminders: 1, waitDays: 3 })
          await tx.pipelineStage.create({ data: { pipelineId: p.id, type: s.type, name: s.name, description: s.description, position: i, actions: actions as Prisma.InputJsonValue } })
        }
        await this.audit.record({ actor: { label: "System (pipelines)" }, section: SECTION, action: "Created the Default pipeline from today's stages", entityType: "pipeline", entityId: p.id, after: `Send automatically: ${auto ? "on" : "off"}\nBooking emails: ${booking ? "on" : "off"}`, ip: null }, tx)
        return p
      })
      this.log.log("Created the Default pipeline.")
    }
    if (!def) return
    // Leads already past Register before pipelines existed run in the Default pipeline.
    const stages = await this.prisma.pipelineStage.findMany({ where: { pipelineId: def.id, removedAt: null, type: { in: [...CORE_TYPES] } } })
    for (const s of stages) {
      if (s.type === "register") continue
      await this.prisma.lead.updateMany({ where: { pipelineId: null, stage: s.type }, data: { pipelineId: def.id, pipelineStageId: s.id } })
    }
  }

  // ---------------------------------------------------------------- Reading

  buildingBlocks() {
    return {
      types: STAGE_TYPES.map((t) => ({ type: t, label: STAGE_TYPE_LABELS[t], help: STAGE_TYPE_HELP[t], core: t !== "custom" })),
      actions: Object.entries(ACTION_STAGES).map(([type, stages]) => ({ type, label: ACTION_LABELS[type], stages })),
    }
  }

  async list() {
    const rows = await this.prisma.pipeline.findMany({ where: { archivedAt: null }, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }], include: { stages: { where: { removedAt: null }, orderBy: { position: "asc" } } } })
    const counts = await this.prisma.lead.groupBy({ by: ["pipelineId"], where: { pipelineId: { in: rows.map((r) => r.id) }, closedAt: null }, _count: true })
    const used = await this.prisma.lead.groupBy({ by: ["pipelineId"], where: { pipelineId: { in: rows.map((r) => r.id) } }, _count: true })
    return rows.map((p) => this.view(p, counts.find((c) => c.pipelineId === p.id)?._count ?? 0, used.find((c) => c.pipelineId === p.id)?._count ?? 0))
  }

  async get(id: string) {
    const p = await this.prisma.pipeline.findFirst({ where: { id, archivedAt: null }, include: { stages: { where: { removedAt: null }, orderBy: { position: "asc" } } } })
    if (!p) throw notFound("That pipeline")
    const open = await this.prisma.lead.count({ where: { pipelineId: id, closedAt: null } })
    const used = await this.prisma.lead.count({ where: { pipelineId: id } })
    return this.view(p, open, used)
  }

  private view(p: Pipeline & { stages: PipelineStage[] }, openLeads: number, usedBy: number) {
    return {
      ...p,
      openLeads,
      usedBy,
      editable: p.status === "draft",
      problems: publishProblems(p.stages),
      stages: p.stages.map((s) => ({ ...s, typeLabel: STAGE_TYPE_LABELS[s.type as StageType] ?? s.type, actions: (s.actions ?? []) as StageAction[] })),
    }
  }

  /** Live pipelines, default first: what Move to Target offers. */
  async live() {
    return this.prisma.pipeline.findMany({ where: { status: "live", archivedAt: null }, orderBy: [{ isDefault: "desc" }, { name: "asc" }], select: { id: true, name: true, isDefault: true } })
  }

  // ---------------------------------------------------------------- Building

  async create(dto: { name: string; description?: string | null }, me: RequestUser, ip: string | null) {
    const name = await this.freeName(dto.name)
    const p = await this.prisma.$transaction(async (tx) => {
      const p = await tx.pipeline.create({ data: { name, description: dto.description?.trim() || null, status: "draft", createdById: me.id } })
      for (const [i, s] of DEFAULT_STAGES.entries()) await tx.pipelineStage.create({ data: { pipelineId: p.id, type: s.type, name: s.name, description: s.description, position: i } })
      await this.audit.record({ actor: me, section: SECTION, action: `Created the pipeline ${name} (draft)`, entityType: "pipeline", entityId: p.id, ip }, tx)
      return p
    })
    return this.get(p.id)
  }

  async rename(id: string, dto: { name?: string; description?: string | null }, me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    const name = dto.name !== undefined && dto.name.trim() !== p.name ? await this.freeName(dto.name, id) : p.name
    const description = dto.description === undefined ? p.description : dto.description?.trim() || null
    if (name === p.name && description === p.description) return this.get(id)
    await this.prisma.$transaction(async (tx) => {
      await tx.pipeline.update({ where: { id }, data: { name, description } })
      await this.audit.record({ actor: me, section: SECTION, action: `Renamed the pipeline ${p.name}`, entityType: "pipeline", entityId: id, before: `${p.name}\n${p.description ?? ""}`.trim(), after: `${name}\n${description ?? ""}`.trim(), ip }, tx)
    })
    return this.get(id)
  }

  /**
   * The whole list of stages, in order, as the builder shows it: stages with an id are kept and changed, new ones
   * added, missing ones removed. Only while the pipeline is a draft. Building-block order is checked on publish.
   */
  async setStages(id: string, input: StageInput[], me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    if (p.status !== "draft") throw conflict(`${p.name} is ${p.status}, so its stages are locked. Duplicate it to make changes.`)
    if (!Array.isArray(input) || !input.length) throw badRequest("A pipeline needs stages.")
    if (input.length > 30) throw badRequest("A pipeline holds up to 30 stages.")
    const current = await this.prisma.pipelineStage.findMany({ where: { pipelineId: id, removedAt: null } })
    const clean: { id?: string; type: StageType; name: string; description: string | null; actions: StageAction[] }[] = []
    for (const [i, s] of input.entries()) {
      const type = String(s.type ?? "") as StageType
      if (!(STAGE_TYPES as readonly string[]).includes(type)) throw badRequest(`Stage ${i + 1}: pick a building block.`)
      const name = String(s.name ?? "").trim()
      if (!name) throw badRequest(`Stage ${i + 1}: give it a name.`)
      if (name.length > 60) throw badRequest(`Stage ${i + 1}: keep the name under 60 characters.`)
      if (s.id && !current.some((c) => c.id === s.id)) throw badRequest(`Stage ${i + 1} isn't part of this pipeline.`)
      if (s.id && current.find((c) => c.id === s.id)!.type !== type) throw badRequest(`"${name}": a stage's building block can't change. Remove it and add a new one.`)
      let actions: StageAction[]
      try {
        actions = cleanActions(type, s.actions)
      } catch (e) {
        throw badRequest(`"${name}": ${e instanceof Error ? e.message : String(e)}`)
      }
      await this.checkTemplates(name, actions)
      clean.push({ id: s.id, type, name, description: String(s.description ?? "").trim().slice(0, 300) || null, actions })
    }
    const before = current.sort((a, b) => a.position - b.position).map((s) => `${s.name} (${STAGE_TYPE_LABELS[s.type as StageType]})`).join(" → ")
    await this.prisma.$transaction(async (tx) => {
      const keep = new Set(clean.map((s) => s.id).filter(Boolean))
      await tx.pipelineStage.updateMany({ where: { pipelineId: id, removedAt: null, id: { notIn: [...keep] as string[] } }, data: { removedAt: new Date() } })
      for (const [i, s] of clean.entries()) {
        const data = { name: s.name, description: s.description, position: i, actions: s.actions as Prisma.InputJsonValue }
        if (s.id) await tx.pipelineStage.update({ where: { id: s.id }, data })
        else await tx.pipelineStage.create({ data: { ...data, pipelineId: id, type: s.type } })
      }
      const after = clean.map((s) => `${s.name} (${STAGE_TYPE_LABELS[s.type]})${s.actions.length ? ` [${s.actions.map((a) => a.type).join(", ")}]` : ""}`).join(" → ")
      await this.audit.record({ actor: me, section: SECTION, action: `Changed the stages of ${p.name}`, entityType: "pipeline", entityId: id, before, after, ip }, tx)
    })
    return this.get(id)
  }

  /** Draft → live: checked against the building-block rules. The first live pipeline becomes the default. */
  async publish(id: string, me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    if (p.status !== "draft") throw conflict(`${p.name} is already ${p.status}.`)
    const stages = await this.prisma.pipelineStage.findMany({ where: { pipelineId: id, removedAt: null }, orderBy: { position: "asc" } })
    const problems = publishProblems(stages)
    for (const s of stages) {
      try {
        await this.checkTemplates(s.name, (s.actions ?? []) as StageAction[])
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e))
      }
    }
    if (problems.length) throw badRequest(`${p.name} can't go live yet: ${problems.join(" ")}`)
    await this.prisma.$transaction(async (tx) => {
      const hasDefault = await tx.pipeline.count({ where: { isDefault: true, archivedAt: null, status: "live" } })
      await tx.pipeline.update({ where: { id }, data: { status: "live", publishedAt: new Date(), isDefault: !hasDefault } })
      await this.audit.record({ actor: me, section: SECTION, action: `Published the pipeline ${p.name}`, entityType: "pipeline", entityId: id, before: "Draft", after: `Live${hasDefault ? "" : " (default)"}`, ip }, tx)
    })
    return this.get(id)
  }

  /** A new draft with the same stages and actions: how a live pipeline is changed. */
  async duplicate(id: string, me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    const stages = await this.prisma.pipelineStage.findMany({ where: { pipelineId: id, removedAt: null }, orderBy: { position: "asc" } })
    const name = await this.freeName(`Copy of ${p.name}`)
    const copy = await this.prisma.$transaction(async (tx) => {
      const c = await tx.pipeline.create({ data: { name, description: p.description, status: "draft", createdById: me.id } })
      for (const s of stages) await tx.pipelineStage.create({ data: { pipelineId: c.id, type: s.type, name: s.name, description: s.description, position: s.position, actions: (s.actions ?? []) as Prisma.InputJsonValue } })
      await this.audit.record({ actor: me, section: SECTION, action: `Duplicated the pipeline ${p.name} as ${name}`, entityType: "pipeline", entityId: c.id, ip }, tx)
      return c
    })
    return this.get(copy.id)
  }

  /** Live ⇄ inactive. Inactive = not offered at Target; leads already in it carry on. */
  async setActive(id: string, active: boolean, me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    if (active ? p.status !== "inactive" : p.status !== "live") throw conflict(`${p.name} is ${p.status}.`)
    if (!active && p.isDefault) throw conflict(`${p.name} is the default. Make another live pipeline the default first.`)
    await this.prisma.$transaction(async (tx) => {
      await tx.pipeline.update({ where: { id }, data: { status: active ? "live" : "inactive" } })
      await this.audit.record({ actor: me, section: SECTION, action: `${active ? "Reactivated" : "Deactivated"} the pipeline ${p.name}`, entityType: "pipeline", entityId: id, before: p.status, after: active ? "live" : "inactive", ip }, tx)
    })
    return this.get(id)
  }

  async makeDefault(id: string, me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    if (p.status !== "live") throw conflict("Only a live pipeline can be the default.")
    if (p.isDefault) return this.get(id)
    await this.prisma.$transaction(async (tx) => {
      const old = await tx.pipeline.findFirst({ where: { isDefault: true } })
      await tx.pipeline.updateMany({ where: { isDefault: true }, data: { isDefault: false } })
      await tx.pipeline.update({ where: { id }, data: { isDefault: true } })
      await this.audit.record({ actor: me, section: SECTION, action: `Made ${p.name} the default pipeline`, entityType: "pipeline", entityId: id, before: old?.name ?? null, after: p.name, ip }, tx)
    })
    return this.get(id)
  }

  /** Archived, never erased. Only a pipeline no lead has used; otherwise deactivate it. */
  async remove(id: string, me: RequestUser, ip: string | null) {
    const p = await this.load(id)
    if (p.isDefault) throw conflict(`${p.name} is the default. Make another live pipeline the default first.`)
    const used = await this.prisma.lead.count({ where: { pipelineId: id } })
    if (used) throw conflict(`${used} lead${used === 1 ? " has" : "s have"} run in ${p.name}, so it's kept for their history. Deactivate it instead.`)
    await this.prisma.$transaction(async (tx) => {
      await tx.pipeline.update({ where: { id }, data: { archivedAt: new Date(), status: "inactive" } })
      await this.audit.record({ actor: me, section: SECTION, action: `Deleted the pipeline ${p.name}`, entityType: "pipeline", entityId: id, before: p.status, after: "Deleted (archived)", ip }, tx)
    })
    return { ok: true }
  }

  // ---------------------------------------------------------------- For the journey

  /** The live pipeline a lead joins at Target (the default when none is picked) and its Target stage. */
  async forTarget(db: Db, pipelineId: string | null | undefined) {
    const p = pipelineId
      ? await db.pipeline.findFirst({ where: { id: pipelineId, archivedAt: null } })
      : await db.pipeline.findFirst({ where: { isDefault: true, archivedAt: null, status: "live" } })
    if (!p) throw badRequest(pipelineId ? "That pipeline wasn't found." : "No pipeline is live yet (Settings → Pipelines).")
    if (p.status !== "live") throw badRequest(`${p.name} isn't live, so leads can't join it.`)
    const stage = await db.pipelineStage.findFirst({ where: { pipelineId: p.id, type: "target", removedAt: null } })
    if (!stage) throw badRequest(`${p.name} has no Target stage.`)
    return { pipeline: p, stage }
  }

  /** The pipeline's stage of a core type (a lead moving to Contacted, Warm…). */
  stageOfType(db: Db, pipelineId: string, type: string) {
    return db.pipelineStage.findFirst({ where: { pipelineId, type, removedAt: null }, orderBy: { position: "asc" } })
  }

  /**
   * Where "Next step" goes from the lead's current stage: the stage after it when that is a custom step, or the core
   * stage the lead is already in (`core`: a step after Contacted holds an interested lead, so it goes on to Warm).
   * Never from Contacted itself: the stage after Contacted is reached by an Interested reply.
   */
  async nextStep(db: Db, pipelineId: string | null, stageId: string | null, core?: string | null) {
    if (!pipelineId || !stageId) return null
    const stages = await db.pipelineStage.findMany({ where: { pipelineId, removedAt: null }, orderBy: { position: "asc" } })
    const i = stages.findIndex((s) => s.id === stageId)
    const cur = i >= 0 ? stages.at(i) : undefined
    const next = i >= 0 ? stages.at(i + 1) : undefined
    if (!cur || !next || cur.type === "contacted") return null
    return next.type === "custom" || (!!core && next.type === core) ? next : null
  }

  /** The stage an Interested reply moves a lead to: the custom step right after Contacted, else the Warm stage. */
  async afterContacted(db: Db, pipelineId: string) {
    const stages = await db.pipelineStage.findMany({ where: { pipelineId, removedAt: null }, orderBy: { position: "asc" } })
    const i = stages.findIndex((s) => s.type === "contacted")
    const next = i >= 0 ? stages.at(i + 1) : undefined
    return next?.type === "custom" ? next : (stages.find((s) => s.type === "warm") ?? null)
  }

  // ---------------------------------------------------------------- Helpers

  private async load(id: string) {
    const p = await this.prisma.pipeline.findFirst({ where: { id, archivedAt: null } })
    if (!p) throw notFound("That pipeline")
    return p
  }

  private async freeName(raw: string, exceptId?: string) {
    const name = String(raw ?? "").trim()
    if (name.length < 2) throw badRequest("Give the pipeline a name.")
    if (name.length > 80) throw badRequest("Keep the name under 80 characters.")
    const clash = await this.prisma.pipeline.findFirst({ where: { name: { equals: name, mode: "insensitive" }, archivedAt: null, ...(exceptId ? { id: { not: exceptId } } : {}) } })
    if (clash) throw conflict(`There's already a pipeline called ${clash.name}.`)
    return name
  }

  /** A stage that names a template: it must exist, be the right kind and have an approved version. */
  private async checkTemplates(stageName: string, actions: StageAction[]) {
    for (const a of actions) {
      if (a.type === "form") {
        const f = await this.prisma.form.findFirst({ where: { id: a.formId, archivedAt: null } })
        if (!f || f.purpose !== "stage") throw badRequest(`"${stageName}": pick a stage form (Settings \u2192 Forms).`)
        if (f.status !== "live") throw badRequest(`"${stageName}": ${f.name} isn't live yet. Publish it in Settings \u2192 Forms.`)
        continue
      }
      if (a.type === "booking_emails" && a.noBooking === "nurture" && a.nurtureTemplate && a.nurtureTemplate !== "none") {
        if (!/^[0-9a-f-]{36}$/i.test(a.nurtureTemplate)) throw badRequest(`"${stageName}": pick the nurture emails from the list.`)
        const n = await this.prisma.emailTemplate.findFirst({ where: { id: a.nurtureTemplate, archivedAt: null, kind: "sequence" }, include: { versions: { where: { status: "approved" }, select: { id: true } } } })
        if (!n) throw badRequest(`"${stageName}": the nurture emails must be an outreach sequence template.`)
        if (!n.versions.length) throw badRequest(`"${stageName}": ${n.name} has no approved version yet.`)
      }
      if (a.type === "checklist" || a.template === "matrix") continue
      const kind = a.type === "booking_emails" ? "booking" : "sequence"
      if (!/^[0-9a-f-]{36}$/i.test(a.template)) throw badRequest(`"${stageName}": pick a template from the list.`)
      const t = await this.prisma.emailTemplate.findFirst({ where: { id: a.template, archivedAt: null }, include: { versions: { where: { status: "approved" }, select: { id: true } } } })
      if (!t || t.kind !== kind) throw badRequest(`"${stageName}": pick ${kind === "booking" ? "a booking" : "an outreach"} template, or the template matrix.`)
      if (!t.versions.length) throw badRequest(`"${stageName}": ${t.name} has no approved version yet.`)
    }
  }
}
