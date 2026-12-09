import { Injectable, Logger, OnModuleInit } from "@nestjs/common"
import type { EnrichmentResult, Prisma } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { appConfig } from "../config"
import { badRequest, conflict, notFound } from "../common/errors"
import { COUNTRY_CODES } from "../common/countries"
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
//   Enrich brands       From Records: up to 100 brands at once. Find People at Company on each brand's website and
//                       Enrich Company (CLAY_COMPANY_ROUTINE) for the company details. Emails are not looked up
//                       automatically: on the brand, people are picked by designation and "Find email" runs Work Email
//                       on those only, at most 4 per brand. Everything waits on the brand for Verify: verified people are added to that
//                       brand; verified company details fill only the brand's empty fields (nothing is overwritten).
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
const COMPANY_INPUTS = { domain: "Company Identifier" }
const MAX_BRANDS = 100
/** Email lookups per brand: only the 2–4 people that matter get one (each costs credits). */
const MAX_EMAILS_PER_BRAND = 4

type Kind = "email" | "people" | "company"
type BrandOptions = { people: boolean; emails: boolean; company: boolean }
const regionNames = new Intl.DisplayNames(["en"], { type: "region" })
/** A Clay country (a code, or a name like "United States") as an ISO code, or null. */
function countryCode(v: string): string | null {
  const t = v.trim()
  if (!t) return null
  if (t.length === 2 && COUNTRY_CODES.has(t.toUpperCase())) return t.toUpperCase()
  const low = t.toLowerCase().replace(/^the /, "")
  const alias: Record<string, string> = { usa: "US", "united states of america": "US", uk: "GB", "united kingdom": "GB", "south korea": "KR", "korea": "KR", uae: "AE", vietnam: "VN", russia: "RU" }
  if (alias[low]) return alias[low]
  for (const c of COUNTRY_CODES) if ((regionNames.of(c) ?? "").toLowerCase() === low) return c
  return null
}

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
    this.queue.register("clay.poll", "Read a Clay function's results", (p) =>
      this.pollJob(String(p.searchId ?? ""), String(p.runId ?? ""), p.kind === "people" || p.kind === "company" ? p.kind : "email", Number(p.tries ?? 0)),
    )
  }

  // ---------------------------------------------------------------- Status

  status() {
    const c = appConfig().clay
    return { configured: this.clay.configured, keyHint: this.clay.keyHint(), workEmailRoutine: !!c.workEmailRoutine, peopleRoutine: !!c.peopleRoutine, companyRoutine: !!c.companyRoutine }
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
  async findEmails(ids: string[], me: Pick<RequestUser, "id"> & Partial<RequestUser>, ip: string | null, log = true) {
    const routine = appConfig().clay.workEmailRoutine
    if (!routine) throw badRequest("Add CLAY_WORK_EMAIL_ROUTINE (the id of Clay's \"Work Email\" function) to the backend .env and restart.")
    const rows = await this.prisma.enrichmentResult.findMany({ where: { id: { in: [...new Set(ids)] } } })
    const todo = rows.filter((r) => r.status === "new" && !r.email && r.emailState !== "pending")
    const usable = todo.filter((r) => r.fullName && r.companyDomain)
    const skipped = todo.length - usable.length
    if (!usable.length) throw badRequest(skipped ? "Those rows have no company website, so Clay can't look their emails up." : "Nothing to look up: those rows have an email already, are being looked up, or were added.")
    // At most MAX_EMAILS_PER_BRAND lookups per brand (counting earlier ones), so credits go only to the people that matter.
    const perBrand = new Map<string, number>()
    for (const r of usable) if (r.forBrandId) perBrand.set(r.forBrandId, (perBrand.get(r.forBrandId) ?? 0) + 1)
    for (const [brandId, asked] of perBrand) {
      const used = await this.prisma.enrichmentResult.count({ where: { forBrandId: brandId, emailState: { not: "none" }, runId: { not: null } } })
      if (used + asked > MAX_EMAILS_PER_BRAND) {
        const left = Math.max(MAX_EMAILS_PER_BRAND - used, 0)
        throw badRequest(left ? `Up to ${MAX_EMAILS_PER_BRAND} email lookups per brand: ${left} left for this brand. Pick ${left === 1 ? "one person" : `${left} people`}.` : `This brand has used its ${MAX_EMAILS_PER_BRAND} email lookups.`)
      }
    }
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
    if (log) for (const sid of searchIds) await this.audit.record({ actor: me as RequestUser, section: SECTION, action: `Asked Clay for ${usable.filter((r) => r.searchId === sid).length} work email(s)`, entityType: "enrichment_search", entityId: sid, ip })
    return { started: usable.length, skipped, message: `Looking up ${usable.length} email${usable.length === 1 ? "" : "s"} in Clay; results show in a minute or two.${skipped ? ` ${skipped} skipped (no company website).` : ""}` }
  }

  private async startRun(routine: string, items: { id: string; inputs: Json }[]) {
    const r = await this.clay.call<Json>("POST", `/routines/${encodeURIComponent(routine)}/run`, { items })
    const runId = str(r.data?.routine_run_id) || str(r.data?.id) || str(r.data?.run_id)
    if (!runId) throw new ClayError(0, "Clay didn't return a run id.")
    return runId
  }

  // ---------------------------------------------------------------- Results of a run

  private async pollJob(searchId: string, runId: string, kind: Kind, tries: number) {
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
    return kind === "email" ? this.applyEmails(runId, items) : kind === "company" ? this.applyCompanies(runId, items) : this.applyPeople(searchId, runId, items)
  }

  private async giveUp(searchId: string, runId: string, kind: Kind, why: string) {
    if (kind === "email") await this.prisma.enrichmentResult.updateMany({ where: { runId, emailState: "pending" }, data: { emailState: "failed", emailNote: why.slice(0, 300) } })
    else if (kind === "company") await this.prisma.enrichmentCompany.updateMany({ where: { runId, status: "pending" }, data: { status: "failed", note: why.slice(0, 300) } })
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

  private async applyPeople(searchId: string, runId: string, items: Json[]) {
    const s = await this.prisma.enrichmentSearch.findUnique({ where: { id: searchId } })
    if (!s) return "The search was not found."
    if (s.kind === "brands") return this.applyBrandPeople(s, items)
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

  // ---------------------------------------------------------------- Enrich brands

  /** Enrich brands: people + emails + company details for up to 100 brands, each by its website. */
  async enrichBrands(dto: { brandIds: string[] } & Partial<BrandOptions>, me: RequestUser, ip: string | null) {
    const c = appConfig().clay
    const opts: BrandOptions = { people: dto.people !== false, emails: dto.emails === true && dto.people !== false, company: dto.company !== false }
    if (!opts.people && !opts.company) throw badRequest("Pick what to look up: people, company details, or both.")
    if (!this.clay.configured) throw badRequest("Clay isn't connected: add CLAY_API_KEY to the backend .env and restart.")
    if (opts.people && !c.peopleRoutine) throw badRequest("Add CLAY_PEOPLE_ROUTINE (Clay's \"Find People at Company\" function) to the backend .env and restart.")
    if (opts.emails && !c.workEmailRoutine) throw badRequest("Add CLAY_WORK_EMAIL_ROUTINE (Clay's \"Work Email\" function) to the backend .env and restart, or untick emails.")
    if (opts.company && !c.companyRoutine) throw badRequest("Add CLAY_COMPANY_ROUTINE (Clay's \"Enrich Company\" function) to the backend .env and restart, or untick company details.")
    const ids = [...new Set(dto.brandIds)]
    if (!ids.length) throw badRequest("Pick at least one brand.")
    if (ids.length > MAX_BRANDS) throw badRequest(`Enrich up to ${MAX_BRANDS} brands at a time.`)
    const brands = await this.prisma.brand.findMany({ where: { id: { in: ids }, archivedAt: null }, select: { id: true, name: true, domain: true } })
    const usable = brands.filter((b) => b.domain)
    const noSite = brands.filter((b) => !b.domain).map((b) => b.name)
    if (!usable.length) throw badRequest("None of those brands has a website, and Clay looks companies up by website.")

    const label = usable.length === 1 ? usable[0].name : `${usable.length} brands`
    const s = await this.prisma.enrichmentSearch.create({
      data: { kind: "brands", label, input: { brandIds: usable.map((b) => b.id), skipped: noSite } as Prisma.InputJsonValue, options: opts as Prisma.InputJsonValue, status: opts.people ? "running" : "done", createdById: me.id, createdByLabel: actorLabel(me) },
    })
    try {
      if (opts.people) {
        const runId = await this.startRun(c.peopleRoutine, usable.map((b) => ({ id: b.id, inputs: { [PEOPLE_INPUTS.domain]: b.domain } })))
        await this.prisma.enrichmentSearch.update({ where: { id: s.id }, data: { clayId: runId } })
        await this.queue.enqueue("clay.poll", { searchId: s.id, runId, kind: "people", tries: 0 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3, createdById: me.id })
      }
      if (opts.company) {
        const runId = await this.startRun(c.companyRoutine, usable.map((b) => ({ id: b.id, inputs: { [COMPANY_INPUTS.domain]: b.domain } })))
        await this.prisma.enrichmentCompany.createMany({ data: usable.map((b) => ({ searchId: s.id, brandId: b.id, runId })) })
        await this.queue.enqueue("clay.poll", { searchId: s.id, runId, kind: "company", tries: 0 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3, createdById: me.id })
      }
    } catch (e) {
      await this.prisma.enrichmentSearch.update({ where: { id: s.id }, data: { status: "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 500) } })
      this.fail(e)
    }
    const what = [opts.people && "people", opts.emails && "emails", opts.company && "company details"].filter(Boolean).join(", ")
    await this.audit.record({ actor: me, section: SECTION, action: `Asked Clay to enrich ${label} (${what})`, entityType: "enrichment_search", entityId: s.id, after: usable.map((b) => b.name).join(", ").slice(0, 2000), ip })
    return {
      searchId: s.id,
      started: usable.length,
      skipped: noSite,
      message: `Enriching ${label} with Clay (${what}). Results show on each brand in a few minutes, waiting for you to verify.${noSite.length ? ` Skipped ${noSite.length} without a website: ${noSite.slice(0, 5).join(", ")}${noSite.length > 5 ? "…" : ""}.` : ""}`,
    }
  }

  /** Find People at Company results for a brand batch: one item per brand (its id is the brand's). */
  private async applyBrandPeople(s: { id: string; options: Prisma.JsonValue; createdById: string | null }, items: Json[]) {
    const opts = (isObj(s.options) ? s.options : {}) as Partial<BrandOptions>
    const brandIds = items.map((x) => str(x.id)).filter(Boolean)
    const brands = await this.prisma.brand.findMany({ where: { id: { in: brandIds } }, select: { id: true, name: true, domain: true } })
    const brandById = new Map(brands.map((b) => [b.id, b]))
    // Skip people already waiting on, or added to, the same brand (a brand enriched twice doesn't double up).
    const existing = await this.prisma.enrichmentResult.findMany({ where: { forBrandId: { in: brandIds }, status: { in: ["new", "added"] } }, select: { forBrandId: true, fullName: true, linkedinUrl: true } })
    const seen = new Set(existing.flatMap((e) => [`${e.forBrandId}|${e.fullName.toLowerCase()}`, e.linkedinUrl ? `${e.forBrandId}|${e.linkedinUrl.toLowerCase()}` : ""]).filter(Boolean))
    const rows: Prisma.EnrichmentResultCreateManyInput[] = []
    let failed = 0
    for (const item of items) {
      const b = brandById.get(str(item.id))
      if (!b) continue
      if (str(item.status) === "failed" || item.error) {
        failed++
        continue
      }
      for (const p of findPeople(item.result ?? item.output ?? item).slice(0, 50)) {
        const r = personRow(p, { name: b.name, domain: b.domain })
        if (!r.fullName) continue
        const keys = [`${b.id}|${r.fullName.toLowerCase()}`, r.linkedinUrl ? `${b.id}|${r.linkedinUrl.toLowerCase()}` : ""].filter(Boolean)
        if (keys.some((k) => seen.has(k))) continue
        keys.forEach((k) => seen.add(k))
        rows.push({ ...r, companyDomain: r.companyDomain || b.domain, searchId: s.id, forBrandId: b.id, emailState: r.email ? "found" : "none", raw: p as Prisma.InputJsonValue })
      }
    }
    const created = rows.length ? await this.prisma.enrichmentResult.createManyAndReturn({ data: rows, select: { id: true } }) : []
    await this.prisma.enrichmentSearch.update({ where: { id: s.id }, data: { status: "done", found: { increment: created.length }, error: failed ? `Clay couldn't look up ${failed} brand(s).` : null } })
    let emails = ""
    if (opts.emails && created.length) {
      try {
        const r = await this.findEmails(created.map((x) => x.id), { id: s.createdById, label: "System (Clay enrich)" } as unknown as RequestUser, null, false)
        emails = ` Looking up ${r.started} email(s).`
      } catch (e) {
        emails = ` Emails not looked up: ${e instanceof Error ? e.message : String(e)}`
      }
    }
    return `${created.length} people found for ${brands.length} brand(s).${emails}`
  }

  /** Enrich Company results: the details are kept per brand for Verify. */
  private async applyCompanies(runId: string, items: Json[]) {
    const rows = await this.prisma.enrichmentCompany.findMany({ where: { runId, status: "pending" } })
    const byBrand = new Map(items.map((x) => [str(x.id), x]))
    let found = 0
    for (const row of rows) {
      const item = byBrand.get(row.brandId)
      if (!item) {
        await this.prisma.enrichmentCompany.update({ where: { id: row.id }, data: { status: "not_found", note: "Clay returned nothing for this company." } })
        continue
      }
      if (str(item.status) === "failed" || item.error) {
        await this.prisma.enrichmentCompany.update({ where: { id: row.id }, data: { status: "failed", note: (str(isObj(item.error) ? item.error.message : item.error) || "Clay couldn't look this up.").slice(0, 300) } })
        continue
      }
      const result = item.result ?? item.output ?? item
      const pick = (test: (k: string) => boolean) => {
        const v = findValue(result, (k, x) => test(k) && (typeof x === "string" || typeof x === "number"))
        return str(v)
      }
      const country = pick((k) => k === "country" || k === "hq_country" || k === "headquarters_country" || k === "country_name")
      const fields = {
        name: pick((k) => k === "name" || k === "company_name"),
        industry: pick((k) => k.includes("industry")),
        employees: pick((k) => k.includes("employee") || k.includes("headcount") || k === "size"),
        revenue: pick((k) => k.includes("revenue")),
        country,
        countryCode: country ? countryCode(country) : null,
        description: pick((k) => k.includes("description") || k === "about" || k === "summary").slice(0, 2000),
        linkedinUrl: str(findValue(result, (k, v) => k.includes("linkedin") && typeof v === "string" && /linkedin\.com/i.test(v))),
        website: str(findValue(result, (k, v) => (k === "website" || k === "domain" || k === "url" || k === "website_url") && typeof v === "string" && !/linkedin\.com/i.test(v))),
      }
      const any = Object.entries(fields).some(([k, v]) => k !== "countryCode" && !!v)
      if (any) found++
      await this.prisma.enrichmentCompany.update({ where: { id: row.id }, data: { status: any ? "found" : "not_found", note: any ? null : "Clay found no details.", fields: fields as Prisma.InputJsonValue, raw: result as Prisma.InputJsonValue } })
    }
    return `Company details found for ${found} of ${rows.length} brand(s).`
  }

  /** What Clay found for one brand and hasn't been verified yet. */
  async brandResults(brandId: string) {
    const [people, companies, running] = await Promise.all([
      this.prisma.enrichmentResult.findMany({ where: { forBrandId: brandId, status: "new" }, orderBy: { createdAt: "asc" } }),
      this.prisma.enrichmentCompany.findMany({ where: { brandId, status: { in: ["pending", "found", "failed", "not_found"] } }, orderBy: { createdAt: "desc" }, take: 1 }),
      this.prisma.enrichmentSearch.count({ where: { kind: "brands", status: "running", input: { path: ["brandIds"], array_contains: [brandId] } } }),
    ])
    const emails = [...new Set(people.map((r) => r.email).filter((e): e is string => !!e))]
    const owners = emails.length ? await this.prisma.person.findMany({ where: { email: { in: emails }, archivedAt: null }, select: { email: true, firstName: true, lastName: true, organisation: { select: { name: true } } } }) : []
    const byEmail = new Map(owners.map((o) => [o.email!, o]))
    const emailLookups = await this.prisma.enrichmentResult.count({ where: { forBrandId: brandId, emailState: { not: "none" }, runId: { not: null } } })
    return {
      running: running > 0,
      emailLookups,
      maxEmailLookups: MAX_EMAILS_PER_BRAND,
      people: people.map(({ raw: _raw, ...r }) => {
        const o = r.email ? byEmail.get(r.email) : undefined
        return { ...r, brandName: null, inCrm: o ? `${`${o.firstName} ${o.lastName}`.trim()} at ${o.organisation.name}` : null }
      }),
      company: companies[0] ? { id: companies[0].id, status: companies[0].status, note: companies[0].note, fields: companies[0].fields, createdAt: companies[0].createdAt } : null,
    }
  }

  /** Verify people: each picked row is added to the brand it was found for (or the given brand). */
  async verifyMany(ids: string[], me: RequestUser, ip: string | null) {
    const rows = await this.prisma.enrichmentResult.findMany({ where: { id: { in: [...new Set(ids)] } } })
    const added: string[] = []
    const failed: { name: string; reason: string }[] = []
    for (const r of rows) {
      if (!r.forBrandId) {
        failed.push({ name: r.fullName, reason: "Not found for a brand: use Add to CRM and pick the brand." })
        continue
      }
      try {
        await this.add(r.id, { brandId: r.forBrandId }, me, ip)
        added.push(r.fullName)
      } catch (e) {
        failed.push({ name: r.fullName, reason: e instanceof Error ? e.message : String(e) })
      }
    }
    return {
      added: added.length,
      failed,
      message: `${added.length} ${added.length === 1 ? "person" : "people"} verified and added.${failed.length ? ` ${failed.length} not added: ${failed.map((f) => `${f.name} (${f.reason})`).join("; ")}` : ""}`.slice(0, 1500),
    }
  }

  /** Verify company details: fill only the brand's empty fields with what was picked. */
  async applyCompany(id: string, pick: string[], me: RequestUser, ip: string | null) {
    const row = await this.prisma.enrichmentCompany.findUnique({ where: { id } })
    if (!row) throw notFound("Those company details")
    if (row.status !== "found") throw badRequest(row.status === "applied" ? "Already verified." : "There are no details to verify.")
    const f = (isObj(row.fields) ? row.fields : {}) as Record<string, string | null>
    const brand = await this.prisma.brand.findUnique({ where: { id: row.brandId }, select: { id: true, name: true, description: true, linkedinUrl: true, homeCountry: true, archivedAt: true } })
    if (!brand || brand.archivedAt) throw badRequest("That brand doesn't exist or was archived.")
    const data: Prisma.BrandUpdateInput = {}
    const changed: string[] = []
    if (pick.includes("description") && f.description && !brand.description.trim()) {
      data.description = f.description
      changed.push("About")
    }
    if (pick.includes("linkedinUrl") && f.linkedinUrl && !brand.linkedinUrl) {
      data.linkedinUrl = f.linkedinUrl.slice(0, 300)
      changed.push("LinkedIn")
    }
    if (pick.includes("country") && f.countryCode && !brand.homeCountry) {
      data.homeCountry = f.countryCode
      changed.push("Home country")
    }
    await this.prisma.$transaction(async (tx) => {
      if (changed.length) await tx.brand.update({ where: { id: brand.id }, data: { ...data, updatedById: me.id } })
      await tx.enrichmentCompany.update({ where: { id }, data: { status: "applied", appliedAt: new Date(), appliedByLabel: actorLabel(me) } })
    })
    await this.audit.record({
      actor: me,
      section: SECTION,
      action: changed.length ? `${brand.name}: verified Clay company details (${changed.join(", ")})` : `${brand.name}: verified Clay company details (no empty fields to fill)`,
      entityType: "brand",
      entityId: brand.id,
      after: JSON.stringify(Object.fromEntries(Object.entries(f).filter(([, v]) => v))).slice(0, 2000),
      ip,
    })
    return { changed, message: changed.length ? `Filled ${changed.join(", ")} on ${brand.name}.` : `Verified. ${brand.name} already had those fields, so nothing was changed.` }
  }

  async dismissCompany(id: string) {
    const row = await this.prisma.enrichmentCompany.findUnique({ where: { id } })
    if (!row) throw notFound("Those company details")
    if (row.status === "applied") throw badRequest("Already verified.")
    await this.prisma.enrichmentCompany.update({ where: { id }, data: { status: "dismissed" } })
    return { ok: true }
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
