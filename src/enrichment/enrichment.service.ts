import { Injectable, Logger, OnModuleInit } from "@nestjs/common"
import type { EnrichmentResult, Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { appConfig } from "../config"
import { badRequest, conflict, notFound } from "../common/errors"
import { actorLabel, type RequestUser } from "../common/request-user"
import { JobQueue } from "../jobs/job-queue.service"
import { PrismaService } from "../prisma/prisma.service"
import { emailOwner, normaliseDomain } from "../records/records-common"
import { PeopleService } from "../records/people.service"
import { ClayClient, ClayError } from "./clay-client"

// Finding people and their work emails with Clay, into a review list (nothing reaches Records by itself).
//
//   ICP search          Clay's people database, by job titles, industry and company size (query mode), or a query
//                       written by hand. Names, titles and companies come back; emails are found afterwards.
//   Company → people    The "Find People at Company" function (CLAY_PEOPLE_ROUTINE) on a company website or LinkedIn
//                       page: the people there with their positions.
//   Contact → email     The "Work Email" function (CLAY_WORK_EMAIL_ROUTINE) on a name + company website.
//   Find emails         The same Work Email function on picked rows of any search.
//
// Functions run asynchronously in Clay: the run is started, then a job reads its results every 20 seconds.
// "Add to CRM" puts a row on an existing brand as a new person, through the usual person checks (required fields,
// one email one brand). Every search and every add is in the change log. Searches and email lookups use Clay credits.

const SECTION = "Records"
const POLL_MS = 20_000
const POLL_TRIES = 45 // about 15 minutes
const MAX_ROWS = 500

// The input names of the Clay-managed functions. If Clay names them differently on your account, change them here.
// Clay's error message names the inputs a function needs, so a wrong name shows up on the row as "Lookup failed: …".
const WORK_EMAIL_INPUTS = { fullName: "Full Name", domain: "Company Domain", companyName: "Company Name" }
const PEOPLE_INPUTS = { domain: "Company Domain", linkedin: "Company LinkedIn URL" }

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "")
/** Quotes for Clay's query grammar: the user's words can't break out of the string. */
const q = (s: string) => `"${s.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim()}"`
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/** The first value under a key matching `test`, searched a few levels deep. */
function findValue(v: unknown, test: (key: string, value: unknown) => boolean, depth = 0): unknown {
  if (depth > 4) return undefined
  if (Array.isArray(v)) {
    for (const x of v) {
      const r = findValue(x, test, depth + 1)
      if (r !== undefined) return r
    }
    return undefined
  }
  if (!isObj(v)) return undefined
  for (const [k, x] of Object.entries(v)) if (test(k.toLowerCase(), x)) return x
  for (const x of Object.values(v)) {
    const r = findValue(x, test, depth + 1)
    if (r !== undefined) return r
  }
  return undefined
}

/** The first array of person-like objects (with a name) inside a function's result. */
function findPeople(v: unknown, depth = 0): Json[] {
  if (depth > 5) return []
  if (Array.isArray(v)) {
    const objs = v.filter(isObj)
    if (objs.length && objs.some((o) => str(o.name) || str(o.full_name) || str(o.first_name) || str(o.fullName))) return objs
    for (const x of v) {
      const r = findPeople(x, depth + 1)
      if (r.length) return r
    }
    return []
  }
  if (!isObj(v)) return []
  for (const x of Object.values(v)) {
    const r = findPeople(x, depth + 1)
    if (r.length) return r
  }
  return []
}

/** A person record from Clay (search row or function output), in the review list's shape. */
function personRow(p: Json, fallbackCompany?: { name: string; domain: string | null }) {
  const exp = (Array.isArray(p.matched_experiences) ? p.matched_experiences : Array.isArray(p.experiences) ? p.experiences : []).filter(isObj)
  const current = exp.find((e) => e.is_current === true) ?? exp[0]
  const company = current?.company
  const companyName = str(isObj(company) ? company.name : company) || str(p.company_name) || str(p.companyName) || str(p.company) || str(p.organization_name) || fallbackCompany?.name || ""
  const companyDomain = str(isObj(company) ? (company.domain ?? company.website) : "") || str(p.company_domain) || str(p.companyDomain) || str(p.domain) || fallbackCompany?.domain || ""
  const first = str(p.first_name) || str(p.firstName)
  const last = str(p.last_name) || str(p.lastName)
  const full = str(p.name) || str(p.full_name) || str(p.fullName) || `${first} ${last}`.trim()
  const parts = full.split(/\s+/)
  const loc = !isObj(p.location) && str(p.country) && str(p.location) && !str(p.location).includes(str(p.country)) ? `${str(p.location)}, ${str(p.country)}` : isObj(p.location) ? str(p.location.name) || [str(p.location.city), str(p.location.state_or_province), str(p.location.country)].filter(Boolean).join(", ") : str(p.location)
  const email = [p.email, p.work_email, p.workEmail].map(str).find((e) => EMAIL_RE.test(e)) ?? null
  return {
    fullName: full.slice(0, 200),
    firstName: (first || parts[0] || "").slice(0, 100),
    lastName: (last || parts.slice(1).join(" ")).slice(0, 100),
    title: (str(current?.title) || str(p.title) || str(p.job_title) || str(p.jobTitle) || str(p.headline)).slice(0, 150),
    companyName: companyName.slice(0, 200),
    companyDomain: companyDomain ? companyDomain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "").slice(0, 200) : null,
    linkedinUrl: (str(p.linkedin_url) || str(p.linkedinUrl) || str(p.linkedInUrl) || str(p.profile_url) || str(p.url)).slice(0, 300) || null,
    location: loc.slice(0, 200),
    email: email?.toLowerCase() ?? null,
  }
}

export type IcpInput = { titles?: string[]; industry?: string; minEmployees?: number; maxEmployees?: number; query?: string; limit?: number }

@Injectable()
export class EnrichmentService implements OnModuleInit {
  private readonly log = new Logger("Clay")

  constructor(
    private readonly prisma: PrismaService,
    private readonly clay: ClayClient,
    private readonly queue: JobQueue,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
  ) {}

  onModuleInit() {
    this.queue.register("clay.poll", "Read a Clay function's results", (p) => this.pollJob(String(p.searchId ?? ""), String(p.runId ?? ""), p.kind === "people" ? "people" : "email", Number(p.tries ?? 0)))
  }

  // ---------------------------------------------------------------- Status

  status() {
    const c = appConfig().clay
    return { configured: this.clay.configured, keyHint: this.clay.keyHint(), workEmailRoutine: !!c.workEmailRoutine, peopleRoutine: !!c.peopleRoutine }
  }

  /** "Test the connection": who Clay says the key belongs to. */
  async test() {
    try {
      const r = await this.clay.call<Json>("GET", "/me")
      const d = r.data ?? {}
      const who = str(findValue(d, (k, v) => k === "email" && typeof v === "string")) || str(findValue(d, (k, v) => k === "name" && typeof v === "string"))
      return { ok: true, message: `Connected to Clay${who ? ` as ${who}` : ""}.` }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  }

  /** Clay's search query reference (the fields and grammar), for writing a query by hand. */
  async reference() {
    const r = await this.clay.call<unknown>("GET", "/search/query-mode/reference").catch((e) => this.fail(e))
    const d = r.data
    return { text: typeof d === "string" ? d : str(isObj(d) ? (d.reference ?? d.markdown ?? d.content) : "") || JSON.stringify(d, null, 2) }
  }

  private fail(e: unknown): never {
    if (e instanceof ClayError) throw badRequest(e.message)
    throw e
  }

  // ---------------------------------------------------------------- Lists

  async searches() {
    const rows = await this.prisma.enrichmentSearch.findMany({ orderBy: { createdAt: "desc" }, take: 40, include: { _count: { select: { results: true } } } })
    return rows.map(({ _count, ...s }) => ({ ...s, results: _count.results }))
  }

  async search(id: string) {
    const s = await this.prisma.enrichmentSearch.findUnique({ where: { id } })
    if (!s) throw notFound("That search")
    const rows = await this.prisma.enrichmentResult.findMany({ where: { searchId: id }, orderBy: { createdAt: "asc" } })
    // Already in the CRM: the email belongs to a live contact.
    const emails = [...new Set(rows.map((r) => r.email).filter((e): e is string => !!e))]
    const owners = emails.length
      ? await this.prisma.person.findMany({ where: { email: { in: emails }, archivedAt: null }, select: { id: true, email: true, firstName: true, lastName: true, organisation: { select: { name: true } } } })
      : []
    const byEmail = new Map(owners.map((o) => [o.email!, o]))
    const brands = await this.prisma.brand.findMany({ where: { id: { in: rows.map((r) => r.brandId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })
    const brandName = new Map(brands.map((b) => [b.id, b.name]))
    return {
      ...s,
      results: rows.map(({ raw: _raw, ...r }) => {
        const o = r.email ? byEmail.get(r.email) : undefined
        return { ...r, brandName: r.brandId ? (brandName.get(r.brandId) ?? null) : null, inCrm: o && o.id !== r.personId ? `${`${o.firstName} ${o.lastName}`.trim()} at ${o.organisation.name}` : null }
      }),
    }
  }

  // ---------------------------------------------------------------- Searches

  /** ICP search: people in Clay's database matching the titles, industry and size (or a hand-written query). */
  async icp(dto: IcpInput, me: RequestUser, ip: string | null) {
    const query = dto.query?.trim() || this.buildQuery(dto)
    const limit = Math.min(Math.max(dto.limit ?? 25, 1), 100)
    const label = dto.query?.trim()
      ? "Custom query"
      : [dto.titles?.filter(Boolean).join(" / "), dto.industry, dto.minEmployees || dto.maxEmployees ? `${dto.minEmployees ?? 0}–${dto.maxEmployees ?? "any"} employees` : ""].filter(Boolean).join(" · ")
    const created = await this.clay.call<Json>("POST", "/search/query-mode", { query }).catch((e) => this.fail(e))
    const clayId = str(created.data?.search_id) || str(created.data?.id)
    if (!clayId) throw badRequest("Clay didn't return a search id.")
    const s = await this.prisma.enrichmentSearch.create({ data: { kind: "icp", label: label.slice(0, 300) || "ICP search", query, input: dto as Prisma.InputJsonValue, clayId, status: "running", createdById: me.id, createdByLabel: actorLabel(me) } })
    await this.audit.record({ actor: me, section: SECTION, action: `Searched Clay for people: ${s.label}`, entityType: "enrichment_search", entityId: s.id, after: query, ip })
    return this.nextPage(s.id, limit)
  }

  /** The next page of an ICP search's results. */
  async more(id: string, limit = 25) {
    const s = await this.prisma.enrichmentSearch.findUnique({ where: { id } })
    if (!s || s.kind !== "icp" || !s.clayId) throw notFound("That search")
    if (!s.hasMore && s.status === "done") throw badRequest("Clay has no more results for this search.")
    return this.nextPage(id, Math.min(Math.max(limit, 1), 100))
  }

  private async nextPage(id: string, limit: number) {
    const s = await this.prisma.enrichmentSearch.findUniqueOrThrow({ where: { id } })
    const count = await this.prisma.enrichmentResult.count({ where: { searchId: id } })
    if (count >= MAX_ROWS) throw badRequest(`A search keeps at most ${MAX_ROWS} people. Narrow it and search again.`)
    try {
      const r = await this.clay.call<Json>("POST", `/search/query-mode/${encodeURIComponent(s.clayId!)}/run`, { limit })
      const rows = (Array.isArray(r.data?.data) ? r.data.data : []).filter(isObj).map((p) => ({ ...personRow(p), raw: p as Prisma.InputJsonValue }))
      await this.prisma.$transaction(async (tx) => {
        if (rows.length) await tx.enrichmentResult.createMany({ data: rows.filter((x) => x.fullName).map((x) => ({ ...x, searchId: id, emailState: x.email ? "found" : "none" })) })
        await tx.enrichmentSearch.update({ where: { id }, data: { status: "done", hasMore: r.data?.has_more === true, found: { increment: rows.length }, error: null } })
      })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      await this.prisma.enrichmentSearch.update({ where: { id }, data: { status: count ? "done" : "failed", error: message.slice(0, 500) } })
      this.fail(e)
    }
    return this.search(id)
  }

  private buildQuery(dto: IcpInput) {
    const titles = (dto.titles ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 10)
    const conds = ["is_current = true"]
    if (titles.length) conds.push(`(${titles.map((t) => `job_title is_similar_to (${q(t)})`).join(" or ")})`)
    if (dto.industry?.trim()) conds.push(`company.industry = ${q(dto.industry)}`)
    if (dto.minEmployees) conds.push(`company.estimated_employee_count >= ${Math.floor(dto.minEmployees)}`)
    if (dto.maxEmployees) conds.push(`company.estimated_employee_count <= ${Math.floor(dto.maxEmployees)}`)
    if (conds.length === 1) throw badRequest("Add at least a job title, an industry or a company size.")
    return `select from people where experiences.any(${conds.join(" and ")})`
  }

  /** Company → people: Clay's "Find People at Company" function on a website or LinkedIn page. */
  async companyPeople(dto: { companyName?: string; domain?: string; linkedinUrl?: string }, me: RequestUser, ip: string | null) {
    const routine = appConfig().clay.peopleRoutine
    if (!routine) throw badRequest("Add CLAY_PEOPLE_ROUTINE (the id of Clay's \"Find People at Company\" function) to the backend .env and restart.")
    const domain = dto.domain ? normaliseDomain(dto.domain, "Company website") : null
    const linkedin = dto.linkedinUrl?.trim() || null
    if (!domain && !linkedin) throw badRequest("Add the company's website or LinkedIn page: Clay looks people up by those, not by name alone.")
    const label = `${dto.companyName?.trim() || domain || linkedin}`
    const inputs: Json = {}
    // The website is what Clay's function takes; the LinkedIn page is sent only when there's no website.
    if (domain) inputs[PEOPLE_INPUTS.domain] = domain
    else if (linkedin) inputs[PEOPLE_INPUTS.linkedin] = linkedin
    const s = await this.prisma.enrichmentSearch.create({
      data: { kind: "company", label: label.slice(0, 300), input: { ...dto, domain } as Prisma.InputJsonValue, status: "running", createdById: me.id, createdByLabel: actorLabel(me) },
    })
    try {
      const runId = await this.startRun(routine, [{ id: s.id, inputs }])
      await this.prisma.enrichmentSearch.update({ where: { id: s.id }, data: { clayId: runId } })
      await this.queue.enqueue("clay.poll", { searchId: s.id, runId, kind: "people", tries: 0 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3, createdById: me.id })
    } catch (e) {
      await this.prisma.enrichmentSearch.update({ where: { id: s.id }, data: { status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 500) } })
      this.fail(e)
    }
    await this.audit.record({ actor: me, section: SECTION, action: `Asked Clay for the people at ${label}`, entityType: "enrichment_search", entityId: s.id, ip })
    return this.search(s.id)
  }

  /** Contact → email: one person by name and company, then the Work Email function. */
  async contactEmail(dto: { fullName: string; domain?: string; companyName?: string; linkedinUrl?: string }, me: RequestUser, ip: string | null) {
    const full = dto.fullName.trim().replace(/\s+/g, " ")
    if (!full.includes(" ")) throw badRequest("Write the person's first and last name.")
    const domain = dto.domain ? normaliseDomain(dto.domain, "Company website") : null
    if (!domain) throw badRequest("Add the company's website: Clay finds emails from a name + company website.")
    const parts = full.split(" ")
    const s = await this.prisma.enrichmentSearch.create({
      data: { kind: "contact", label: `${full}${dto.companyName?.trim() || domain ? ` · ${dto.companyName?.trim() || domain}` : ""}`.slice(0, 300), input: { ...dto, domain } as Prisma.InputJsonValue, status: "running", createdById: me.id, createdByLabel: actorLabel(me) },
    })
    const r = await this.prisma.enrichmentResult.create({
      data: { searchId: s.id, fullName: full.slice(0, 200), firstName: parts[0].slice(0, 100), lastName: parts.slice(1).join(" ").slice(0, 100), companyName: (dto.companyName?.trim() || "").slice(0, 200), companyDomain: domain, linkedinUrl: dto.linkedinUrl?.trim() || null },
    })
    await this.audit.record({ actor: me, section: SECTION, action: `Asked Clay for the work email of ${s.label}`, entityType: "enrichment_search", entityId: s.id, ip })
    try {
      await this.findEmails([r.id], me, null, false)
    } catch (e) {
      await this.prisma.enrichmentSearch.update({ where: { id: s.id }, data: { status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 500) } })
      throw e
    }
    return this.search(s.id)
  }

  /** Find emails: the Work Email function on picked rows (up to 100 at a time). */
  async findEmails(ids: string[], me: RequestUser, ip: string | null, log = true) {
    const routine = appConfig().clay.workEmailRoutine
    if (!routine) throw badRequest("Add CLAY_WORK_EMAIL_ROUTINE (the id of Clay's \"Work Email\" function) to the backend .env and restart.")
    const rows = await this.prisma.enrichmentResult.findMany({ where: { id: { in: [...new Set(ids)] } } })
    const todo = rows.filter((r) => r.status === "new" && !r.email && r.emailState !== "pending")
    const usable = todo.filter((r) => r.fullName && r.companyDomain)
    const skipped = todo.length - usable.length
    if (!usable.length) throw badRequest(skipped ? "Those rows have no company website, so Clay can't look their emails up." : "Nothing to look up: those rows have an email already, are being looked up, or were added.")
    const searchIds = new Set(usable.map((r) => r.searchId))
    for (let i = 0; i < usable.length; i += 100) {
      const chunk = usable.slice(i, i + 100)
      const items = chunk.map((r) => {
        // Clay asks for the company name too; the domain stands in when the name is unknown.
        const inputs: Json = { [WORK_EMAIL_INPUTS.fullName]: r.fullName, [WORK_EMAIL_INPUTS.domain]: r.companyDomain, [WORK_EMAIL_INPUTS.companyName]: r.companyName || r.companyDomain }
        return { id: r.id, inputs }
      })
      let runId: string
      try {
        runId = await this.startRun(routine, items)
      } catch (e) {
        await this.prisma.enrichmentResult.updateMany({ where: { id: { in: chunk.map((r) => r.id) } }, data: { emailState: "failed", emailNote: (e instanceof Error ? e.message : String(e)).slice(0, 300) } })
        this.fail(e)
      }
      await this.prisma.enrichmentResult.updateMany({ where: { id: { in: chunk.map((r) => r.id) } }, data: { emailState: "pending", runId, emailNote: null } })
      await this.queue.enqueue("clay.poll", { searchId: chunk[0].searchId, runId, kind: "email", tries: 0 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3, createdById: me.id })
    }
    if (log) for (const sid of searchIds) await this.audit.record({ actor: me, section: SECTION, action: `Asked Clay for ${usable.filter((r) => r.searchId === sid).length} work email(s)`, entityType: "enrichment_search", entityId: sid, ip })
    return { started: usable.length, skipped, message: `Looking up ${usable.length} email${usable.length === 1 ? "" : "s"} in Clay; results show in a minute or two.${skipped ? ` ${skipped} skipped (no company website).` : ""}` }
  }

  private async startRun(routine: string, items: { id: string; inputs: Json }[]) {
    const r = await this.clay.call<Json>("POST", `/routines/${encodeURIComponent(routine)}/run`, { items })
    const runId = str(r.data?.routine_run_id) || str(r.data?.id) || str(r.data?.run_id)
    if (!runId) throw new ClayError(0, "Clay didn't return a run id.")
    return runId
  }

  // ---------------------------------------------------------------- Results of a run

  private async pollJob(searchId: string, runId: string, kind: "email" | "people", tries: number) {
    const items: Json[] = []
    let cursor: string | undefined
    let first: Json | null = null
    for (let page = 0; page < 20; page++) {
      const r = await this.clay.call<Json>("GET", `/routines/run/${encodeURIComponent(runId)}/results`, undefined, { cursor, limit: 100 })
      first ??= r.data ?? {}
      const status = str(r.data?.status)
      if (r.status === 202 || status === "in_progress" || status === "queued" || status === "running") {
        if (tries + 1 >= POLL_TRIES) return this.giveUp(searchId, runId, kind, "Clay hadn't finished after 15 minutes.")
        await this.queue.enqueue("clay.poll", { searchId, runId, kind, tries: tries + 1 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3 })
        return `Run ${runId}: still running (${str(r.data?.finished) || 0} of ${str(r.data?.total) || "?"} done).`
      }
      if (status === "failed" || status === "error") return this.giveUp(searchId, runId, kind, str(findValue(r.data, (k) => k === "message")) || "Clay couldn't run the function.")
      for (const x of Array.isArray(r.data?.data) ? r.data.data : []) if (isObj(x)) items.push(x)
      cursor = str(r.data?.cursor) || undefined
      if (!cursor) break
    }
    return kind === "email" ? this.applyEmails(runId, items) : this.applyPeople(searchId, items)
  }

  private async giveUp(searchId: string, runId: string, kind: "email" | "people", why: string) {
    if (kind === "email") await this.prisma.enrichmentResult.updateMany({ where: { runId, emailState: "pending" }, data: { emailState: "failed", emailNote: why.slice(0, 300) } })
    else await this.prisma.enrichmentSearch.update({ where: { id: searchId }, data: { status: "failed", error: why.slice(0, 500) } })
    return `Run ${runId}: ${why}`
  }

  private async applyEmails(runId: string, items: Json[]) {
    const rows = await this.prisma.enrichmentResult.findMany({ where: { runId, emailState: "pending" } })
    const byId = new Map(items.map((x) => [str(x.id), x]))
    let found = 0
    for (const row of rows) {
      const item = byId.get(row.id)
      const data: Prisma.EnrichmentResultUpdateInput = {}
      if (!item) Object.assign(data, { emailState: "not_found", emailNote: "Clay returned nothing for this person." })
      else if (str(item.status) === "failed" || item.error) Object.assign(data, { emailState: "failed", emailNote: (str(isObj(item.error) ? item.error.message : item.error) || "Clay couldn't look this up.").slice(0, 300) })
      else {
        const result = item.result ?? item.output ?? item
        const email = str(findValue(result, (k, v) => k.includes("email") && typeof v === "string" && EMAIL_RE.test(v.trim()))).toLowerCase()
        const title = str(findValue(result, (k, v) => (k === "title" || k === "job_title" || k === "jobtitle") && typeof v === "string"))
        const linkedin = str(findValue(result, (k, v) => k.includes("linkedin") && typeof v === "string" && /linkedin\.com/i.test(v)))
        const verdict = str(findValue(result, (k, v) => (k === "status" || k.includes("verif") || k.includes("valid")) && (typeof v === "string" || typeof v === "boolean")))
        if (email) {
          found++
          Object.assign(data, { email, emailState: "found", emailNote: verdict ? `Clay: ${verdict}`.slice(0, 300) : null })
        } else Object.assign(data, { emailState: "not_found", emailNote: "Clay found no work email." })
        if (title && !row.title) data.title = title.slice(0, 150)
        if (linkedin && !row.linkedinUrl) data.linkedinUrl = linkedin.slice(0, 300)
        data.raw = { ...(isObj(row.raw) ? row.raw : {}), clay_email_result: result } as Prisma.InputJsonValue
      }
      await this.prisma.enrichmentResult.update({ where: { id: row.id }, data })
    }
    // A contact lookup is one row: its search is done once the row is.
    const searchIds = [...new Set(rows.map((r) => r.searchId))]
    await this.prisma.enrichmentSearch.updateMany({ where: { id: { in: searchIds }, kind: "contact" }, data: { status: "done", found } })
    return `Run ${runId}: ${found} of ${rows.length} email(s) found.`
  }

  private async applyPeople(searchId: string, items: Json[]) {
    const s = await this.prisma.enrichmentSearch.findUnique({ where: { id: searchId } })
    if (!s) return "The search was not found."
    const input = (isObj(s.input) ? s.input : {}) as { companyName?: string; domain?: string | null }
    const item = items.find((x) => str(x.id) === searchId) ?? items[0]
    if (item && (str(item.status) === "failed" || item.error)) {
      const why = str(isObj(item.error) ? item.error.message : item.error) || "Clay couldn't find people at this company."
      await this.prisma.enrichmentSearch.update({ where: { id: searchId }, data: { status: "failed", error: why.slice(0, 500) } })
      return why
    }
    const people = findPeople(item?.result ?? item?.output ?? item).slice(0, MAX_ROWS)
    const rows = people.map((p) => ({ ...personRow(p, { name: input.companyName ?? "", domain: input.domain ?? null }), raw: p as Prisma.InputJsonValue })).filter((r) => r.fullName)
    await this.prisma.$transaction(async (tx) => {
      if (rows.length) await tx.enrichmentResult.createMany({ data: rows.map((r) => ({ ...r, searchId, emailState: r.email ? "found" : "none" })) })
      await tx.enrichmentSearch.update({ where: { id: searchId }, data: { status: "done", found: rows.length, error: rows.length ? null : "Clay found no people at this company." } })
    })
    return `${rows.length} people found at ${s.label}.`
  }

  // ---------------------------------------------------------------- Review

  /** Adds a row to an existing brand as a new person, through the usual checks. */
  async add(id: string, dto: { brandId: string; firstName?: string; lastName?: string; jobTitle?: string; email?: string | null }, me: RequestUser, ip: string | null) {
    const r = await this.prisma.enrichmentResult.findUnique({ where: { id } })
    if (!r) throw notFound("That result")
    if (r.status === "added") throw conflict(`${r.fullName} was already added.`)
    const brand = await this.prisma.brand.findUnique({ where: { id: dto.brandId }, select: { id: true, name: true, organisationId: true, archivedAt: true } })
    if (!brand || brand.archivedAt) throw badRequest("That brand doesn't exist or was archived.")
    const email = (dto.email !== undefined ? dto.email : r.email)?.trim().toLowerCase() || null
    if (email) {
      const owner = await emailOwner(this.prisma, email)
      if (owner) throw conflict(`${email} already belongs to ${`${owner.firstName} ${owner.lastName}`.trim()} at ${owner.organisation.name}. One email, one brand.`)
    }
    const person = await this.people.create(
      {
        organisationId: brand.organisationId,
        brandIds: [brand.id],
        firstName: (dto.firstName ?? r.firstName).trim() || r.fullName.split(" ")[0],
        lastName: (dto.lastName ?? r.lastName).trim(),
        jobTitle: (dto.jobTitle ?? r.title).trim(),
        email,
        linkedinUrl: r.linkedinUrl,
        notes: `Found with Clay (${r.companyName || r.companyDomain || "search"}).`,
      },
      me,
      ip,
    )
    const personId = person.id
    await this.prisma.enrichmentResult.update({ where: { id }, data: { status: "added", personId, brandId: brand.id, addedAt: new Date(), addedByLabel: actorLabel(me) } })
    return { personId, message: `${r.fullName} was added to ${brand.name}.` }
  }

  async dismiss(id: string, dismissed: boolean) {
    const r: EnrichmentResult | null = await this.prisma.enrichmentResult.findUnique({ where: { id } })
    if (!r) throw notFound("That result")
    if (r.status === "added") throw badRequest("It was added to the CRM already.")
    await this.prisma.enrichmentResult.update({ where: { id }, data: { status: dismissed ? "dismissed" : "new" } })
    return { ok: true }
  }
}
