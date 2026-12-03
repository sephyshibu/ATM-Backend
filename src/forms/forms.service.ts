import { randomBytes } from "node:crypto"

import { Injectable } from "@nestjs/common"
import type { Form, Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, forbidden, notFound } from "../common/errors"
import { actorLabel, type RequestUser } from "../common/request-user"
import { appConfig } from "../config"
import { JobQueue } from "../jobs/job-queue.service"
import { JourneyService } from "../leads/journey.service"
import { MailService } from "../mail/mail.service"
import { PrismaService } from "../prisma/prisma.service"
import { PeopleService } from "../records/people.service"
import { emailOwner, normaliseDomain, oneBrandMessage, otherBrandOf } from "../records/records-common"
import { checkAnswers, cleanFields, FIELD_TYPES, MAP_LABELS, mapped, MAPS, publishProblems, readable, type FormField } from "./form-rules"

// Forms (Settings → Forms). Inbound forms are public enquiry forms: each answer waits in Enquiries until someone
// triages it; Accept makes (or finds) the brand and contact and puts the lead at Warm in a pipeline, where the Warm
// stage's actions run (the booking link). Stage forms are sent to a lead's contact with a personal link, by a
// pipeline stage or by hand; their answers (and score) show on the lead. Like pipelines: edited while draft, locked
// when live (duplicate to change), never erased.

const SECTION = "Forms"
const TRIAGE = { prospective: "Prospective (not now)", partner: "Partner", not_relevant: "Not relevant" } as const
type Db = Prisma.TransactionClient

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "form"

@Injectable()
export class FormsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: JobQueue,
    private readonly mail: MailService,
    private readonly journey: JourneyService,
    private readonly people: PeopleService,
  ) {
    this.queue.register("forms.invite", "Send a stage form to a lead's contact", (p) => this.inviteJob(String(p.leadId ?? ""), String(p.formId ?? ""), p.stageId ? String(p.stageId) : null))
  }

  // ---------------------------------------------------------------- Builder

  meta() {
    return { types: FIELD_TYPES, maps: MAPS.map((m) => ({ key: m, label: MAP_LABELS[m] })), triage: Object.entries(TRIAGE).map(([code, label]) => ({ code, label })) }
  }

  async list() {
    const rows = await this.prisma.form.findMany({ where: { archivedAt: null }, orderBy: [{ purpose: "asc" }, { createdAt: "asc" }] })
    const counts = await this.prisma.formSubmission.groupBy({ by: ["formId", "status"], where: { formId: { in: rows.map((r) => r.id) } }, _count: true })
    return rows.map((f) => this.view(f, counts.filter((c) => c.formId === f.id)))
  }

  async get(id: string) {
    const f = await this.load(id)
    const counts = await this.prisma.formSubmission.groupBy({ by: ["formId", "status"], where: { formId: id }, _count: true })
    return this.view(f, counts)
  }

  private view(f: Form, counts: { status: string; _count: number }[]) {
    const fields = (f.fields ?? []) as FormField[]
    return {
      ...f,
      fields,
      link: `${appConfig().frontendUrl}/f/${f.slug}`,
      editable: f.status === "draft",
      problems: publishProblems(f.purpose, fields),
      submissions: counts.reduce((a, c) => a + c._count, 0),
      waiting: counts.filter((c) => c.status === "new").reduce((a, c) => a + c._count, 0),
    }
  }

  async create(dto: { name: string; purpose: string }, me: RequestUser, ip: string | null) {
    const name = String(dto.name ?? "").trim()
    if (name.length < 2) throw badRequest("Give the form a name.")
    if (!["inbound", "stage"].includes(dto.purpose)) throw badRequest("Pick what the form is for.")
    const fields: FormField[] =
      dto.purpose === "inbound"
        ? [
            { key: "first_name", label: "First name", type: "text", required: true, maps: "firstName" },
            { key: "last_name", label: "Last name", type: "text", required: false, maps: "lastName" },
            { key: "email", label: "Work email", type: "email", required: true, maps: "email" },
            { key: "company", label: "Company", type: "text", required: false, maps: "organisationName" },
            { key: "brand", label: "Brand", type: "text", required: true, maps: "brandName" },
            { key: "website", label: "Brand website", type: "url", required: false, maps: "website" },
            { key: "message", label: "How can we help?", type: "textarea", required: false },
          ]
        : [{ key: "q1", label: "Your first question", type: "text", required: true }]
    const f = await this.prisma.$transaction(async (tx) => {
      const f = await tx.form.create({
        data: {
          name,
          purpose: dto.purpose,
          slug: await this.freeSlug(tx, name),
          fields: fields as Prisma.InputJsonValue,
          thankYou: "Thank you. We'll be in touch shortly.",
          inviteSubject: dto.purpose === "stage" ? `A few questions before our call` : null,
          inviteMessage: dto.purpose === "stage" ? "Hi {{firstName}},\n\nBefore we speak, could you answer a few quick questions about {{brandName}}? It takes about 3 minutes:\n{{link}}\n\nThank you." : null,
          createdById: me.id,
        },
      })
      await this.audit.record({ actor: me, section: SECTION, action: `Created the ${dto.purpose === "inbound" ? "enquiry" : "stage"} form ${name} (draft)`, entityType: "form", entityId: f.id, ip }, tx)
      return f
    })
    return this.get(f.id)
  }

  /** Everything the builder edits. Fields and the address only while draft; wording and settings any time. */
  async update(
    id: string,
    dto: { name?: string; slug?: string; intro?: string | null; thankYou?: string | null; inviteSubject?: string | null; inviteMessage?: string | null; pipelineId?: string | null; fields?: unknown },
    me: RequestUser,
    ip: string | null,
  ) {
    const f = await this.load(id)
    const data: Prisma.FormUpdateInput = {}
    if (dto.name !== undefined) {
      const name = dto.name.trim()
      if (name.length < 2 || name.length > 80) throw badRequest("Give the form a name of 2 to 80 characters.")
      data.name = name
    }
    const text = (v: string | null | undefined, max: number) => (v === undefined ? undefined : (v ?? "").trim().slice(0, max) || null)
    if (dto.intro !== undefined) data.intro = text(dto.intro, 2000)
    if (dto.thankYou !== undefined) data.thankYou = text(dto.thankYou, 1000)
    if (dto.inviteSubject !== undefined) data.inviteSubject = text(dto.inviteSubject, 150)
    if (dto.inviteMessage !== undefined) {
      const m = text(dto.inviteMessage, 3000)
      if (m && !m.includes("{{link}}")) throw badRequest("The invitation email needs {{link}}, where the form's link goes.")
      data.inviteMessage = m
    }
    if (dto.pipelineId !== undefined) {
      if (f.purpose !== "inbound" && dto.pipelineId) throw badRequest("Only enquiry forms pick a pipeline.")
      if (dto.pipelineId) {
        const p = await this.prisma.pipeline.findFirst({ where: { id: dto.pipelineId, archivedAt: null } })
        if (!p) throw badRequest("That pipeline wasn't found.")
      }
      data.pipelineId = dto.pipelineId || null
    }
    if (dto.fields !== undefined || dto.slug !== undefined) {
      if (f.status !== "draft") throw conflict(`${f.name} is ${f.status}, so its fields and address are locked. Duplicate it to change them.`)
      if (dto.fields !== undefined) {
        try {
          data.fields = cleanFields(dto.fields) as Prisma.InputJsonValue
        } catch (e) {
          throw badRequest(e instanceof Error ? e.message : String(e))
        }
      }
      if (dto.slug !== undefined && dto.slug.trim() !== f.slug) {
        const slug = slugify(dto.slug)
        if (slug.length < 3) throw badRequest("Use at least 3 letters or digits for the address.")
        if (await this.prisma.form.findFirst({ where: { slug, id: { not: id } } })) throw conflict(`/f/${slug} is taken.`)
        data.slug = slug
      }
    }
    if (!Object.keys(data).length) return this.get(id)
    await this.prisma.$transaction(async (tx) => {
      await tx.form.update({ where: { id }, data })
      await this.audit.record({ actor: me, section: SECTION, action: `Changed the form ${f.name}`, entityType: "form", entityId: id, after: Object.keys(data).join(", "), ip }, tx)
    })
    return this.get(id)
  }

  async publish(id: string, me: RequestUser, ip: string | null) {
    const f = await this.load(id)
    if (f.status !== "draft") throw conflict(`${f.name} is already ${f.status}.`)
    const problems = publishProblems(f.purpose, (f.fields ?? []) as FormField[])
    if (f.purpose === "stage" && !f.inviteMessage) problems.push("Write the invitation email (with {{link}}).")
    if (problems.length) throw badRequest(`${f.name} can't go live yet: ${problems.join(" ")}`)
    await this.prisma.$transaction(async (tx) => {
      await tx.form.update({ where: { id }, data: { status: "live", publishedAt: new Date() } })
      await this.audit.record({ actor: me, section: SECTION, action: `Published the form ${f.name}`, entityType: "form", entityId: id, before: "Draft", after: "Live", ip }, tx)
    })
    return this.get(id)
  }

  async duplicate(id: string, me: RequestUser, ip: string | null) {
    const f = await this.load(id)
    const name = `Copy of ${f.name}`.slice(0, 80)
    const copy = await this.prisma.$transaction(async (tx) => {
      const c = await tx.form.create({
        data: { name, purpose: f.purpose, slug: await this.freeSlug(tx, name), fields: (f.fields ?? []) as Prisma.InputJsonValue, intro: f.intro, thankYou: f.thankYou, inviteSubject: f.inviteSubject, inviteMessage: f.inviteMessage, pipelineId: f.pipelineId, createdById: me.id },
      })
      await this.audit.record({ actor: me, section: SECTION, action: `Duplicated the form ${f.name} as ${name}`, entityType: "form", entityId: c.id, ip }, tx)
      return c
    })
    return this.get(copy.id)
  }

  async setActive(id: string, active: boolean, me: RequestUser, ip: string | null) {
    const f = await this.load(id)
    if (active ? f.status !== "inactive" : f.status !== "live") throw conflict(`${f.name} is ${f.status}.`)
    await this.prisma.$transaction(async (tx) => {
      await tx.form.update({ where: { id }, data: { status: active ? "live" : "inactive" } })
      await this.audit.record({ actor: me, section: SECTION, action: `${active ? "Reactivated" : "Deactivated"} the form ${f.name}`, entityType: "form", entityId: id, before: f.status, after: active ? "live" : "inactive", ip }, tx)
    })
    return this.get(id)
  }

  /** Archived, never erased. Only a form nobody answered; otherwise deactivate it. */
  async remove(id: string, me: RequestUser, ip: string | null) {
    const f = await this.load(id)
    const used = await this.prisma.formSubmission.count({ where: { formId: id } })
    if (used) throw conflict(`${f.name} has ${used} answer${used === 1 ? "" : "s"}, so it's kept with them. Deactivate it instead.`)
    const stages = await this.prisma.pipelineStage.findMany({ where: { removedAt: null, pipeline: { archivedAt: null } }, select: { actions: true, name: true, pipeline: { select: { name: true } } } })
    const user = stages.find((s) => ((s.actions ?? []) as { type: string; formId?: string }[]).some((a) => a.type === "form" && a.formId === id))
    if (user) throw conflict(`${user.pipeline.name} → ${user.name} sends ${f.name}. Take it off that stage first.`)
    await this.prisma.$transaction(async (tx) => {
      await tx.form.update({ where: { id }, data: { archivedAt: new Date(), status: "inactive" } })
      await this.audit.record({ actor: me, section: SECTION, action: `Deleted the form ${f.name}`, entityType: "form", entityId: id, after: "Deleted (archived)", ip }, tx)
    })
    return { ok: true }
  }

  // ---------------------------------------------------------------- Public

  /** The form a visitor opens. A stage form needs its personal link (token). */
  async publicGet(slug: string, token?: string) {
    const f = await this.prisma.form.findFirst({ where: { slug, archivedAt: null, status: "live" } })
    if (!f) throw notFound("That form")
    let answered = false
    let firstName: string | null = null
    if (f.purpose === "stage") {
      const inv = token ? await this.prisma.formInvite.findUnique({ where: { token } }) : null
      if (!inv || inv.formId !== f.id) throw notFound("That form")
      answered = !!inv.answeredAt
      firstName = (await this.invitee(inv))?.firstName ?? null
    }
    return { name: f.name, purpose: f.purpose, intro: f.intro, thankYou: f.thankYou, fields: f.fields as FormField[], answered, firstName }
  }

  /** A visitor's answers. The hidden `hp` field is a trap for bots: filled in = quietly dropped. */
  async publicSubmit(slug: string, body: { answers?: unknown; token?: string; hp?: string }, ip: string | null) {
    const f = await this.prisma.form.findFirst({ where: { slug, archivedAt: null, status: "live" } })
    if (!f) throw notFound("That form")
    if (body.hp) return { ok: true, thankYou: f.thankYou }
    const fields = f.fields as FormField[]
    const r = checkAnswers(fields, body.answers)
    if (r.errors.length) throw badRequest(r.errors.join(" "))
    if (f.purpose === "inbound") {
      // The same email sending the same form again while its enquiry still waits (24 hours): kept as one enquiry.
      // The sender sees the same thank-you either way: the public page never says whether an email is known to ATM.
      const emailKey = fields.find((x) => x.maps === "email")?.key
      const email = mapped(fields, r.answers as Record<string, unknown>, "email")
      if (emailKey && email) {
        const repeat = await this.prisma.formSubmission.findFirst({ where: { formId: f.id, status: "new", createdAt: { gt: new Date(Date.now() - 86_400_000) }, answers: { path: [emailKey], equals: email } }, select: { id: true } })
        if (repeat) return { ok: true, thankYou: f.thankYou }
      }
      await this.prisma.formSubmission.create({ data: { formId: f.id, fieldsSnapshot: fields as Prisma.InputJsonValue, answers: r.answers as Prisma.InputJsonValue, score: r.score, maxScore: r.maxScore, status: "new", ip } })
      return { ok: true, thankYou: f.thankYou }
    }
    const answered = await this.prisma.$transaction(async (tx) => {
      const inv = body.token ? await tx.formInvite.findUnique({ where: { token: body.token } }) : null
      if (!inv || inv.formId !== f.id) throw notFound("That form")
      if (inv.answeredAt) throw conflict("This form was already answered. Thank you.")
      const lead = await tx.lead.findUnique({ where: { id: inv.leadId }, include: { brand: { select: { name: true } } } })
      const who = await this.invitee(inv)
      const s = await tx.formSubmission.create({
        data: { formId: f.id, fieldsSnapshot: fields as Prisma.InputJsonValue, answers: r.answers as Prisma.InputJsonValue, score: r.score, maxScore: r.maxScore, status: "answered", inviteId: inv.id, leadId: inv.leadId, brandId: lead?.brandId ?? null, personId: who?.id ?? null, ip },
      })
      await tx.formInvite.update({ where: { id: inv.id }, data: { answeredAt: new Date() } })
      await this.audit.record({ actor: { label: `Form (${inv.email})` }, section: SECTION, action: `${lead?.brand.name ?? "A lead"}: answered ${f.name}`, entityType: "lead", entityId: inv.leadId, after: r.score !== null ? `Score: ${r.score} of ${r.maxScore}` : null, ip }, tx)
      return s
    })
    // The stage asked for this form: when it was the last thing missing, the lead moves on by itself.
    if (answered.leadId) await this.journey.stageDone(answered.leadId, null).catch(() => undefined)
    return { ok: true, thankYou: f.thankYou }
  }

  // ---------------------------------------------------------------- Enquiries (triage)

  async enquiries(status: string) {
    const where: Prisma.FormSubmissionWhereInput = { form: { purpose: "inbound" }, ...(status === "all" ? {} : { status: status === "done" ? { in: ["accepted", "declined"] } : "new" }) }
    const rows = await this.prisma.formSubmission.findMany({ where, orderBy: { createdAt: "desc" }, take: 300, include: { form: { select: { id: true, name: true, pipelineId: true } } } })
    const out = []
    for (const s of rows) {
      const fields = s.fieldsSnapshot as FormField[]
      const answers = s.answers as Record<string, unknown>
      const contact = { firstName: mapped(fields, answers, "firstName"), lastName: mapped(fields, answers, "lastName"), email: mapped(fields, answers, "email"), phone: mapped(fields, answers, "phone"), jobTitle: mapped(fields, answers, "jobTitle") }
      const brandName = mapped(fields, answers, "brandName")
      const website = mapped(fields, answers, "website")
      const organisationName = mapped(fields, answers, "organisationName")
      // Who and what it may already be: the live contact with that email, and brands with that website or name.
      const owner = s.status === "new" && contact.email ? await emailOwner(this.prisma, contact.email) : null
      const ownerBrands = owner ? await this.prisma.brandPerson.findMany({ where: { personId: owner.id, removedAt: null, brand: { archivedAt: null } }, select: { brand: { select: { id: true, name: true } } } }) : []
      let domain: string | null = null
      try {
        domain = normaliseDomain(website)
      } catch {
        domain = null
      }
      const brands =
        s.status === "new" && (domain || brandName)
          ? await this.prisma.brand.findMany({ where: { archivedAt: null, OR: [...(domain ? [{ domain }] : []), ...(brandName ? [{ name: { equals: brandName, mode: "insensitive" as const } }] : [])] }, select: { id: true, name: true, organisation: { select: { id: true, name: true } } }, take: 5 })
          : []
      out.push({
        id: s.id,
        form: s.form,
        createdAt: s.createdAt,
        status: s.status,
        triageCode: s.triageCode,
        triageLabel: s.triageCode && s.triageCode !== "fit" ? TRIAGE[s.triageCode as keyof typeof TRIAGE] : s.triageCode === "fit" ? "Fit" : null,
        triageNote: s.triageNote,
        triagedBy: s.triagedByLabel,
        triagedAt: s.triagedAt,
        brandId: s.brandId,
        leadId: s.leadId,
        score: s.score,
        maxScore: s.maxScore,
        answers: readable(fields, answers),
        contact,
        brandName,
        website,
        organisationName,
        matches: { person: owner ? { id: owner.id, name: `${owner.firstName} ${owner.lastName}`.trim(), organisationId: owner.organisationId, organisation: owner.organisation.name, brands: ownerBrands.map((b) => b.brand) } : null, brands },
      })
    }
    return out
  }

  /**
   * Fit: the brand (picked, or just added from the Enquiries screen), the contact (an existing person, or a new one
   * from the answers), and the lead put at Warm in the pipeline, where the Warm stage's actions run.
   */
  async accept(id: string, dto: { brandId: string; personId?: string | null; pipelineId?: string | null }, me: RequestUser, ip: string | null) {
    if (!me.permissions.has("outreach.triage")) throw forbidden("Your roles don't allow triaging enquiries.")
    const s = await this.prisma.formSubmission.findUnique({ where: { id }, include: { form: true } })
    if (!s || s.form.purpose !== "inbound") throw notFound("That enquiry")
    if (s.status !== "new") throw conflict("This enquiry was already triaged.")
    const brand = await this.prisma.brand.findFirst({ where: { id: dto.brandId, archivedAt: null }, include: { organisation: true } })
    if (!brand) throw badRequest("Pick an active brand.")
    if (brand.organisation.excluded) throw badRequest(`${brand.organisation.name} is excluded: don't approach it.`)
    const fields = s.fieldsSnapshot as FormField[]
    const answers = s.answers as Record<string, unknown>
    let personId = dto.personId ?? null
    if (personId) {
      const p = await this.prisma.person.findFirst({ where: { id: personId, archivedAt: null } })
      if (!p || p.organisationId !== brand.organisationId) throw badRequest(`Pick someone at ${brand.organisation.name}.`)
    } else {
      const email = mapped(fields, answers, "email")
      const owner = email ? await emailOwner(this.prisma, email) : null
      if (owner && owner.organisationId !== brand.organisationId) throw conflict(`${email} belongs to ${owner.firstName} ${owner.lastName} at ${owner.organisation.name}. Pick that brand, or change the email first.`)
      if (owner) personId = owner.id
      else {
        const p = await this.people.create(
          { organisationId: brand.organisationId, brandIds: [brand.id], firstName: mapped(fields, answers, "firstName") ?? "Unknown", lastName: mapped(fields, answers, "lastName") ?? "", email, phone: mapped(fields, answers, "phone"), jobTitle: mapped(fields, answers, "jobTitle") ?? "" },
          me,
          ip,
        )
        personId = p.id
      }
    }
    // The contact works on this brand.
    const link = await this.prisma.brandPerson.findFirst({ where: { brandId: brand.id, personId, removedAt: null } })
    if (!link) {
      const elsewhere = await otherBrandOf(this.prisma, personId!, brand.id)
      if (elsewhere) throw conflict(oneBrandMessage(elsewhere))
      await this.prisma.brandPerson.create({ data: { brandId: brand.id, personId: personId!, addedById: me.id } })
    }
    // A brand without an owner at ATM gets the person accepting: the emails are signed by the owner ("Sender first name").
    if (!brand.ownerId) {
      await this.prisma.brand.update({ where: { id: brand.id }, data: { ownerId: me.id } })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: owner at ATM set (accepted its enquiry)`, entityType: "brand", entityId: brand.id, after: `Owner at ATM: ${actorLabel(me)}`, ip })
    }
    const r = await this.journey.enterInbound(brand.id, personId!, dto.pipelineId ?? s.form.pipelineId, `Enquiry via ${s.form.name}`, me, ip)
    await this.prisma.$transaction(async (tx) => {
      await tx.formSubmission.update({ where: { id }, data: { status: "accepted", triageCode: "fit", triagedAt: new Date(), triagedById: me.id, triagedByLabel: actorLabel(me), brandId: brand.id, personId, leadId: r.leadId } })
      await this.audit.record({ actor: me, section: SECTION, action: `Accepted an enquiry for ${brand.name}`, entityType: "brand", entityId: brand.id, after: r.moved ? `Lead at Warm (${r.pipeline})` : `Lead stays at ${r.at}`, ip }, tx)
    })
    return { ...r, brandId: brand.id }
  }

  async decline(id: string, dto: { code: string; note?: string }, me: RequestUser, ip: string | null) {
    if (!me.permissions.has("outreach.triage")) throw forbidden("Your roles don't allow triaging enquiries.")
    if (!(dto.code in TRIAGE)) throw badRequest("Pick Prospective, Partner or Not relevant.")
    const s = await this.prisma.formSubmission.findUnique({ where: { id }, include: { form: true } })
    if (!s || s.form.purpose !== "inbound") throw notFound("That enquiry")
    if (s.status !== "new") throw conflict("This enquiry was already triaged.")
    await this.prisma.$transaction(async (tx) => {
      await tx.formSubmission.update({ where: { id }, data: { status: "declined", triageCode: dto.code, triageNote: dto.note?.trim().slice(0, 1000) || null, triagedAt: new Date(), triagedById: me.id, triagedByLabel: actorLabel(me) } })
      await this.audit.record({ actor: me, section: SECTION, action: `Triaged an enquiry: ${TRIAGE[dto.code as keyof typeof TRIAGE]}`, entityType: "form_submission", entityId: id, reason: dto.note?.trim() || null, ip }, tx)
    })
    return { ok: true }
  }

  // ---------------------------------------------------------------- Stage forms on a lead

  /**
   * The Forms box on a lead: the forms already sent (answers and score), and what can be sent now: the forms set on
   * the lead's current pipeline stage ("Send a form" actions), to any of the brand's contacts with an email.
   */
  async forLead(leadId: string) {
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } })
    if (!lead) throw notFound("That lead")
    const invites = await this.prisma.formInvite.findMany({ where: { leadId }, orderBy: { createdAt: "desc" } })
    const stageFormIds = await this.stageForms(lead.pipelineStageId)
    const forms = await this.prisma.form.findMany({ where: { id: { in: [...new Set([...invites.map((i) => i.formId), ...stageFormIds])] } }, select: { id: true, name: true, status: true, archivedAt: true } })
    const subs = await this.prisma.formSubmission.findMany({ where: { leadId, status: "answered" } })
    const stages = await this.prisma.pipelineStage.findMany({ where: { id: { in: invites.map((i) => i.stageId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })
    const links = lead.closedAt ? [] : await this.prisma.brandPerson.findMany({ where: { brandId: lead.brandId, removedAt: null, person: { archivedAt: null, email: { not: null } } }, include: { person: true }, orderBy: { addedAt: "asc" } })
    return {
      sent: invites.map((i) => {
        const s = subs.find((x) => x.inviteId === i.id)
        return {
          id: i.id,
          form: forms.find((f) => f.id === i.formId)?.name ?? "Form",
          /** The pipeline stage it was sent for. */
          stage: stages.find((x) => x.id === i.stageId)?.name ?? null,
          email: i.email,
          sentAt: i.sentAt,
          sentBy: i.sentByLabel,
          answeredAt: i.answeredAt,
          score: s?.score ?? null,
          maxScore: s?.maxScore ?? null,
          answers: s ? readable(s.fieldsSnapshot as FormField[], s.answers as Record<string, unknown>) : [],
        }
      }),
      /** This stage's forms that are live (a stage may name a form that was closed since). */
      stageForms: lead.closedAt ? [] : forms.filter((f) => stageFormIds.includes(f.id) && f.status === "live" && !f.archivedAt).map((f) => ({ id: f.id, name: f.name })),
      contacts: links.map((l) => ({ id: l.person.id, name: `${l.person.firstName} ${l.person.lastName}`.trim(), email: l.person.email!, main: l.person.id === lead.personId })),
    }
  }

  /** Live stage forms: what a pipeline stage can be set to send (Settings → Pipelines). */
  liveStageForms() {
    return this.prisma.form.findMany({ where: { purpose: "stage", status: "live", archivedAt: null }, select: { id: true, name: true }, orderBy: { name: "asc" } })
  }

  /** The form ids a pipeline stage sends ("Send a form" actions). */
  private async stageForms(stageId: string | null) {
    if (!stageId) return []
    const stage = await this.prisma.pipelineStage.findUnique({ where: { id: stageId } })
    return ((stage?.actions ?? []) as { type: string; formId?: string }[]).filter((a) => a.type === "form" && a.formId).map((a) => a.formId!)
  }

  /** By hand, from the lead card: one of the current stage's forms, to the contacts picked (one email each). */
  async sendByHand(leadId: string, formId: string, personIds: string[], me: RequestUser) {
    if (!me.permissions.has("records.edit")) throw forbidden("Your roles don't allow sending forms.")
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } })
    if (!lead) throw notFound("That lead")
    if (!(await this.stageForms(lead.pipelineStageId)).includes(formId)) throw badRequest("That form isn't set on this lead's current stage (Settings \u2192 Pipelines).")
    const ids = [...new Set(personIds)]
    if (!ids.length) throw badRequest("Pick at least one contact.")
    const messages: string[] = []
    for (const id of ids) messages.push(await this.invite(leadId, formId, lead.pipelineStageId, me, id))
    return { ok: true, message: messages.join(" ") }
  }

  /** Queued by the journey when a lead enters a stage with "Send a form": to the main contact. */
  private inviteJob(leadId: string, formId: string, stageId: string | null) {
    return this.invite(leadId, formId, stageId, null, null)
  }

  /**
   * One invite per lead, form and contact while it's unanswered (sending again re-sends the same link). `personId`:
   * one of the brand's contacts; null = the lead's main contact.
   */
  private async invite(leadId: string, formId: string, stageId: string | null, me: RequestUser | null, personId: string | null) {
    const f = await this.prisma.form.findFirst({ where: { id: formId, archivedAt: null } })
    if (!f || f.purpose !== "stage") throw badRequest("That form can't be sent.")
    if (f.status !== "live") throw badRequest(`${f.name} isn't live.`)
    const lead = await this.prisma.lead.findUnique({ where: { id: leadId }, include: { brand: { select: { name: true } } } })
    if (!lead) return "Gone."
    if (lead.closedAt) throw badRequest(`${lead.brand.name}'s lead is closed.`)
    const pid = personId ?? lead.personId
    const link = pid ? await this.prisma.brandPerson.findFirst({ where: { brandId: lead.brandId, personId: pid, removedAt: null }, include: { person: true } }) : null
    const person = link && !link.person.archivedAt ? link.person : null
    if (!person?.email) throw badRequest(personId ? "Pick one of the brand's contacts with an email." : `${lead.brand.name} has no main contact with an email.`)
    const open = await this.prisma.formInvite.findFirst({ where: { leadId, formId, email: person.email, answeredAt: null } })
    const inv = open ?? (await this.prisma.formInvite.create({ data: { formId, leadId, stageId, token: randomBytes(24).toString("base64url"), email: person.email, sentById: me?.id ?? null, sentByLabel: me ? actorLabel(me) : "System (pipeline stage)" } }))
    const url = `${appConfig().frontendUrl}/f/${f.slug}?t=${inv.token}`
    const fill = (s: string, html: boolean) =>
      s
        .replace(/\{\{\s*firstName\s*\}\}/g, html ? escape(person.firstName) : person.firstName)
        .replace(/\{\{\s*brandName\s*\}\}/g, html ? escape(lead.brand.name) : lead.brand.name)
        .replace(/\{\{\s*link\s*\}\}/g, html ? `<a href="${escape(url)}">${escape(url)}</a>` : url)
    const subject = fill(f.inviteSubject || f.name, false)
    const message = f.inviteMessage || "{{link}}"
    await this.mail.send(person.email, subject, fill(message, false), `<p>${fill(escape(message), true).replace(/\n/g, "<br>")}</p>`)
    await this.prisma.formInvite.update({ where: { id: inv.id }, data: { sentAt: new Date() } })
    await this.audit.record({ actor: me ?? { label: "System (pipeline stage)" }, section: SECTION, action: `${lead.brand.name}: sent ${f.name} to ${person.email}`, entityType: "lead", entityId: leadId, ip: null })
    return `${f.name} sent to ${person.email}${open ? " again" : ""}.`
  }

  // ---------------------------------------------------------------- Helpers

  /** The contact an invite went to: the brand's person with that email. */
  private async invitee(inv: { leadId: string; email: string }) {
    const lead = await this.prisma.lead.findUnique({ where: { id: inv.leadId }, select: { brandId: true } })
    if (!lead) return null
    const link = await this.prisma.brandPerson.findFirst({ where: { brandId: lead.brandId, removedAt: null, person: { email: inv.email, archivedAt: null } }, include: { person: { select: { id: true, firstName: true } } } })
    return link?.person ?? null
  }

  private async load(id: string) {
    const f = await this.prisma.form.findFirst({ where: { id, archivedAt: null } })
    if (!f) throw notFound("That form")
    return f
  }

  private async freeSlug(db: Db, name: string) {
    const base = slugify(name)
    for (let i = 0; i < 5; i++) {
      const slug = `${base}-${randomBytes(3).toString("hex")}`
      if (!(await db.form.findFirst({ where: { slug } }))) return slug
    }
    return `${base}-${randomBytes(6).toString("hex")}`
  }
}
