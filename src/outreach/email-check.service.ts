import { Injectable, Logger, OnModuleInit } from "@nestjs/common"

import { AuditService } from "../audit/audit.service"
import { badRequest, notFound } from "../common/errors"
import type { RequestUser } from "../common/request-user"
import { JobQueue } from "../jobs/job-queue.service"
import { PrismaService } from "../prisma/prisma.service"
import { LemlistClient } from "./lemlist-client"

// The email address check, through lemlist's verification (POST /enrich?verifyEmail=true, then GET /enrich/{id}).
// lemlist answers deliverable, risky or undeliverable. Each address is checked once, before the first send, and the
// answer is kept (each check uses lemlist credits): undeliverable is never sent, risky is sent with a note. A new
// check happens only when the email is changed, when someone clicks "Check email", or never again after a bounce
// (a bounce marks it undeliverable).
// If lemlist can't check (no credits, an outage), sending isn't held up: the send goes, with a note.

export type CheckVerdict = "deliverable" | "risky" | "undeliverable" | "unknown"
export type Gate = { state: CheckVerdict | "pending" | "unavailable"; note: string | null }

const PENDING_MS = 15 * 60_000
const POLL_MS = 20_000
const POLL_TRIES = 15
const SECTION = "Records"

export class EmailCheckPending extends Error {}

const nameOf = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim()

@Injectable()
export class EmailCheckService implements OnModuleInit {
  private readonly log = new Logger("EmailCheck")

  constructor(
    private readonly prisma: PrismaService,
    private readonly lemlist: LemlistClient,
    private readonly queue: JobQueue,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.queue.register("email.check_poll", "Read an email address check from lemlist", (p) => this.pollJob(String(p.personId ?? ""), String(p.enrichId ?? ""), String(p.email ?? ""), Number(p.tries ?? 0)))
  }

  /** "Check email" on a contact: starts a check now (even if a recent one exists). */
  async checkNow(personId: string, me: RequestUser, ip: string | null) {
    if (!this.lemlist.configured) throw badRequest("lemlist isn't connected: add LEMLIST_API_KEY to the backend .env.")
    const p = await this.prisma.person.findUnique({ where: { id: personId } })
    if (!p || p.archivedAt) throw notFound("That person")
    if (!p.email) throw badRequest(`${nameOf(p)} has no email to check.`)
    if (p.emailCheck === "pending" && p.emailCheckedAt && Date.now() - p.emailCheckedAt.getTime() < PENDING_MS) return { state: "pending", message: `${p.email} is being checked; the result shows in a minute or so.` }
    await this.start(p.id, p.email, me, ip)
    return { state: "pending", message: `Checking ${p.email} with lemlist; the result shows in a minute or so.` }
  }

  /**
   * Before a send: may this contact's email be sent to? A fresh result answers; otherwise a check starts and the
   * send waits ("pending"). lemlist unable to check: "unavailable" (the send goes, with a note).
   */
  async gate(personId: string): Promise<Gate> {
    if (!this.lemlist.configured) return { state: "unavailable", note: null }
    const p = await this.prisma.person.findUnique({ where: { id: personId } })
    if (!p?.email) return { state: "unavailable", note: null }
    const age = p.emailCheckedAt ? Date.now() - p.emailCheckedAt.getTime() : Infinity
    if (p.emailCheck && ["deliverable", "risky", "undeliverable", "unknown"].includes(p.emailCheck)) {
      const v = p.emailCheck as CheckVerdict
      return { state: v, note: v === "risky" ? `lemlist rated ${p.email} risky (it may bounce).` : v === "unknown" ? `lemlist couldn't decide on ${p.email}.` : null }
    }
    if (p.emailCheck === "pending" && age < PENDING_MS) return { state: "pending", note: null }
    if (p.emailCheck === "error" && age < 86_400_000) return { state: "unavailable", note: `${p.email} wasn't checked (lemlist couldn't check it today).` }
    const ok = await this.start(p.id, p.email, null, null)
    return ok ? { state: "pending", note: null } : { state: "unavailable", note: `${p.email} wasn't checked (lemlist couldn't check it).` }
  }

  /** Asks lemlist to verify the address; the result is read by the poll job. False when lemlist refused. */
  private async start(personId: string, email: string, me: RequestUser | null, ip: string | null) {
    try {
      const r = await this.lemlist.call<{ id?: string; _id?: string; enrichmentId?: string; enrichId?: string }>("POST", "/enrich", undefined, { verifyEmail: true, email })
      const enrichId = r?.id ?? r?.enrichmentId ?? r?.enrichId ?? r?._id
      if (!enrichId) throw new Error("lemlist didn't return a check id.")
      await this.prisma.person.update({ where: { id: personId }, data: { emailCheck: "pending", emailCheckedAt: new Date() } })
      await this.queue.enqueue("email.check_poll", { personId, enrichId, email, tries: 0 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3, createdById: me?.id ?? null })
      if (me) await this.audit.record({ actor: me, section: SECTION, action: `Asked lemlist to check ${email}`, entityType: "person", entityId: personId, ip })
      return true
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      this.log.warn(`Email check for ${email} couldn't start: ${message}`)
      await this.prisma.person.update({ where: { id: personId }, data: { emailCheck: "error", emailCheckedAt: new Date() } }).catch(() => undefined)
      if (me) throw badRequest(`lemlist couldn't check ${email}: ${message}`)
      return false
    }
  }

  private async pollJob(personId: string, enrichId: string, email: string, tries: number) {
    const r = await this.lemlist.call<{ enrichmentStatus?: string; data?: { email?: { status?: string } } }>("GET", `/enrich/${encodeURIComponent(enrichId)}`)
    const done = r?.enrichmentStatus === "done" || !!r?.data?.email?.status
    if (!done && !/error|fail/i.test(r?.enrichmentStatus ?? "")) {
      if (tries + 1 >= POLL_TRIES) {
        await this.prisma.person.updateMany({ where: { id: personId, email }, data: { emailCheck: "error", emailCheckedAt: new Date() } })
        return `${email}: lemlist hadn't finished after ${POLL_TRIES} tries.`
      }
      await this.queue.enqueue("email.check_poll", { personId, enrichId, email, tries: tries + 1 }, { runAt: new Date(Date.now() + POLL_MS), maxAttempts: 3 })
      return `${email}: still checking.`
    }
    const raw = String(r?.data?.email?.status ?? "").toLowerCase()
    const verdict: CheckVerdict = raw === "deliverable" || raw === "risky" || raw === "undeliverable" ? raw : "unknown"
    // Only if the person still has that email (it may have been changed while lemlist checked).
    const p = await this.prisma.person.findUnique({ where: { id: personId } })
    if (!p || p.email !== email) return `${email}: the person's email changed meanwhile; result not used.`
    const emailStatus = verdict === "deliverable" ? (p.emailStatus === "bounced" ? p.emailStatus : "verified") : verdict === "undeliverable" ? "invalid" : p.emailStatus
    await this.prisma.person.update({ where: { id: personId }, data: { emailCheck: verdict, emailCheckedAt: new Date(), emailStatus } })
    await this.audit.record({ actor: { label: "System (lemlist email check)" }, section: SECTION, action: `${nameOf(p)}: email check ${verdict}`, entityType: "person", entityId: personId, before: p.emailStatus, after: `${email}: ${verdict}${emailStatus !== p.emailStatus ? ` · Email check: ${emailStatus}` : ""}`, ip: null })
    return `${email}: ${verdict}.`
  }
}
