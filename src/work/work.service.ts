import { createHash, randomBytes, randomUUID } from "node:crypto"

import { Injectable } from "@nestjs/common"
import type { Prisma, ReplyDraft, WorkTask } from "@prisma/client"

import { AuditService } from "../audit/audit.service"
import { badRequest, conflict, forbidden, notFound } from "../common/errors"
import { appConfig } from "../config"
import type { RequestUser } from "../common/request-user"
import { utf8Name, type UploadedFile } from "../knowledge/dossiers.service"
import { mb, safeFileName } from "../knowledge/file-check"
import { StorageService } from "../knowledge/storage.service"
import { LemlistClient, LemlistError } from "../outreach/lemlist-client"
import { PrismaService } from "../prisma/prisma.service"
import { NotificationsService } from "./notifications.service"
import { checkTaskFile, TASK_FILE_EXTS, TASK_FILE_TYPES } from "./task-files"

// Replies, tasks and reply drafts.
//   - The conversation: every email sent to a brand's contact and every reply, read from lemlist's inbox, so the
//     whole thread shows in the CRM as it does in lemlist. Nothing is copied: lemlist stays the record.
//   - A reply with no task behaves as before (Interested, Not interested… on the lead). One that asks for something
//     gets tasks: each has an assignee and a due date; the assignee is notified, and whoever set it is notified when
//     it's done.
//   - A reply draft is written in the CRM (by the assignee or whoever handles replies), checked by someone with
//     "Approve the weekly batch", and only then sent by lemlist in the same thread, from the same mailbox.

const SECTION = "Replies and tasks"
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

type InboxMessage = {
  _id: string
  type: string
  createdAt?: string
  subject?: string
  message?: string
  fromEmail?: string
  leadEmail?: string
  sendUserId?: string
  sendUserName?: string
  sendUserEmail?: string
  sendUserMailboxId?: string
  campaignId?: string
  sequenceStep?: number
  contactId?: string
}

/** Readable text from an email's HTML: line breaks kept, tags and quoted styles dropped, entities decoded. */
export function htmlToText(html: string | undefined | null) {
  if (!html) return ""
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .replace(/[\s\S]+/, (t) => decodeEntities(decodeEntities(t)))
}

/** HTML entities to characters: named ones mail clients use, and numbers (&#60; &#x3C;). Twice catches double-encoded quotes. */
const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" }
function decodeEntities(t: string) {
  return t.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (m, e: string) => {
    const k = e.toLowerCase()
    if (k.startsWith("#x") || k.startsWith("#")) {
      const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10)
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m
    }
    return NAMED[k] ?? m
  })
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
/** Plain text written in the CRM, as the email's HTML (paragraphs and line breaks). */
const textToHtml = (t: string) =>
  t
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${escape(p).replace(/\n/g, "<br>")}</p>`)
    .join("")
const clip = (s: string | null | undefined, n: number) => (s ?? "").trim().slice(0, n)

/** Who can be given a task: someone whose active roles hold "Do tasks given to you" or "Handle replies". */
const TASK_KEYS = ["work.tasks", "outreach.handle_replies"]
const DOES_TASKS = { roles: { some: { revokedAt: null, role: { archivedAt: null, permissions: { some: { permissionKey: { in: TASK_KEYS } } } } } } }
const doesTasks = (me: RequestUser) => TASK_KEYS.some((k) => me.permissions.has(k))
/** A task's files: up to 20, each up to 25 MB. */
const TASK_FILE_LIMIT = 20
const TASK_FILE_MB = 25
/** How long a file link in a sent reply works. */
const SHARE_DAYS = 30
const tokenHash = (t: string) => createHash("sha256").update(t).digest("hex")
const sizeLabel = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`)

@Injectable()
export class WorkService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly lemlist: LemlistClient,
    private readonly notes: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  // ================================================================ The conversation

  private async brandOrFail(brandId: string) {
    const b = await this.prisma.brand.findUnique({ where: { id: brandId }, select: { id: true, name: true } })
    if (!b) throw notFound("That brand")
    return b
  }

  private async leadOf(brandId: string) {
    return this.prisma.lead.findFirst({ where: { brandId, closedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true } })
  }

  /** The brand's emails in lemlist: the addresses the CRM sent to, newest first. */
  private async emailsOf(brandId: string) {
    const sends = await this.prisma.outreachSend.findMany({ where: { brandId, lemlistLeadId: { not: null } }, orderBy: { pushedAt: "desc" }, select: { email: true } })
    return [...new Set(sends.map((s) => s.email.trim().toLowerCase()))]
  }

  /**
   * The brand's contacts in lemlist (ctc_…). In order: the ids lemlist put on its events for this brand, then lemlist's
   * lead record for each email the CRM sent to, then lemlist's contact record for that email.
   */
  private async contactIdsOf(brandId: string) {
    const ids = new Set<string>()
    const events = await this.prisma.lemlistEvent.findMany({ where: { brandId }, orderBy: { receivedAt: "desc" }, take: 50, select: { payload: true } })
    for (const e of events) {
      const id = (e.payload as { contactId?: unknown } | null)?.contactId
      if (typeof id === "string" && id.startsWith("ctc_")) ids.add(id)
    }
    for (const email of await this.emailsOf(brandId)) {
      try {
        const leads = await this.lemlist.call<{ contactId?: string }[] | { contactId?: string }>("GET", `/leads/${encodeURIComponent(email)}`, undefined, { version: "v2" })
        for (const l of Array.isArray(leads) ? leads : [leads]) if (l?.contactId) ids.add(l.contactId)
      } catch (e) {
        if (!(e instanceof LemlistError && (e.status === 404 || e.status === 400))) throw e
      }
      if (ids.size) continue
      try {
        const c = await this.lemlist.call<{ _id?: string }>("GET", `/contacts/${encodeURIComponent(email)}`)
        if (c?._id) ids.add(c._id)
      } catch (e) {
        if (!(e instanceof LemlistError && (e.status === 404 || e.status === 400))) throw e
      }
    }
    return [...ids]
  }

  /** Every message with the brand's contacts, from lemlist's inbox, oldest first. */
  private async messagesOf(brandId: string): Promise<InboxMessage[]> {
    if (!this.lemlist.configured) return []
    const out: InboxMessage[] = []
    for (const contactId of await this.contactIdsOf(brandId)) {
      const r = await this.lemlist.call<{ data?: InboxMessage[] } | InboxMessage[]>("GET", `/inbox/${encodeURIComponent(contactId)}`, undefined, { limit: "100" })
      const rows = Array.isArray(r) ? r : (r?.data ?? [])
      for (const m of rows) out.push({ ...m, contactId: m.contactId ?? contactId })
    }
    const seen = new Set<string>()
    return out.filter((m) => m._id && !seen.has(m._id) && seen.add(m._id)).sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""))
  }

  async conversation(brandId: string) {
    const brand = await this.brandOrFail(brandId)
    let messages: InboxMessage[] = []
    let error: string | null = null
    try {
      messages = await this.messagesOf(brandId)
    } catch (e) {
      error = e instanceof Error ? e.message : "lemlist couldn't be reached."
    }
    const [tasks, drafts] = await Promise.all([this.tasksOf(brandId), this.draftsOf(brandId)])
    return {
      brand,
      lemlistConnected: this.lemlist.configured,
      error,
      messages: messages
        .filter((m) => m.type === "emailsSent" || m.type === "emailsReplied")
        .map((m) => ({
          id: m._id,
          kind: m.type === "emailsReplied" ? ("reply" as const) : ("sent" as const),
          at: m.createdAt ?? null,
          subject: m.subject ?? "",
          text: htmlToText(m.message),
          from: m.type === "emailsReplied" ? (m.fromEmail ?? m.leadEmail ?? "") : (m.sendUserEmail ?? ""),
          fromName: m.type === "emailsReplied" ? null : (m.sendUserName ?? null),
          to: m.type === "emailsReplied" ? (m.sendUserEmail ?? "") : (m.leadEmail ?? ""),
          step: typeof m.sequenceStep === "number" ? m.sequenceStep + 1 : null,
          fromCampaign: !!m.campaignId,
        })),
      tasks,
      drafts,
    }
  }

  // ================================================================ Tasks

  private async people(ids: (string | null | undefined)[]) {
    const list = ids.filter((x): x is string => !!x)
    if (!list.length) return new Map<string, { id: string; name: string; email: string }>()
    const users = await this.prisma.user.findMany({ where: { id: { in: [...new Set(list)] } }, select: { id: true, name: true, email: true } })
    return new Map(users.map((u) => [u.id, u]))
  }

  private async taskViews(rows: WorkTask[]) {
    const users = await this.people(rows.flatMap((t) => [t.assigneeId, t.createdById, t.doneById]))
    const brands = await this.prisma.brand.findMany({ where: { id: { in: rows.map((t) => t.brandId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })
    return rows.map((t) => ({
      ...t,
      assignee: t.assigneeId ? (users.get(t.assigneeId) ?? null) : null,
      createdBy: users.get(t.createdById) ?? null,
      doneBy: t.doneById ? (users.get(t.doneById) ?? null) : null,
      brand: brands.find((b) => b.id === t.brandId) ?? null,
    }))
  }

  private async tasksOf(brandId: string) {
    return this.taskViews(await this.prisma.workTask.findMany({ where: { brandId, status: { not: "cancelled" } }, orderBy: [{ status: "asc" }, { createdAt: "desc" }] }))
  }

  /** The people a task can be given to. */
  async assignable() {
    return this.prisma.user.findMany({ where: { status: "active", ...DOES_TASKS }, orderBy: { name: "asc" }, select: { id: true, name: true, email: true } })
  }

  private async checkAssignee(id: string | null | undefined) {
    if (!id) return null
    const u = await this.prisma.user.findFirst({ where: { id, status: "active", ...DOES_TASKS }, select: { id: true, name: true } })
    if (!u) throw badRequest("Pick someone who can sign in and whose role lets them do tasks (Do tasks given to you, or Handle replies).")
    return u
  }

  private checkDue(d: string | null | undefined) {
    if (!d) return null
    if (!DATE_RE.test(d)) throw badRequest("The due date isn't a date.")
    return d
  }

  async createTask(dto: { brandId: string; title: string; details?: string; assigneeId?: string | null; dueDate?: string | null; sourceActivityId?: string | null; sourceExcerpt?: string | null }, me: RequestUser, ip: string | null) {
    const brand = await this.brandOrFail(dto.brandId)
    const title = clip(dto.title, 200)
    if (title.length < 2) throw badRequest("Give the task a title.")
    const assignee = await this.checkAssignee(dto.assigneeId)
    const dueDate = this.checkDue(dto.dueDate)
    const lead = await this.leadOf(brand.id)
    const t = await this.prisma.$transaction(async (tx) => {
      const row = await tx.workTask.create({
        data: { brandId: brand.id, leadId: lead?.id ?? null, title, details: clip(dto.details, 5000), assigneeId: assignee?.id ?? null, dueDate, sourceActivityId: dto.sourceActivityId || null, sourceExcerpt: clip(dto.sourceExcerpt, 500) || null, createdById: me.id },
      })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: task "${title}"${assignee ? ` for ${assignee.name}` : ""}`, entityType: "brand", entityId: brand.id, after: dueDate ? `Due ${dueDate}` : null, ip }, tx)
      return row
    })
    if (assignee) await this.notes.notify([assignee.id], { kind: "task_assigned", title: `New task for ${brand.name}: ${title}`, body: `${me.name} gave you this task${dueDate ? `, due ${dueDate}` : ""}.${dto.details ? `\n\n${clip(dto.details, 1000)}` : ""}`, link: `/tasks/${t.id}` }, me.id)
    return (await this.taskViews([t]))[0]
  }

  private async taskOrFail(id: string) {
    const t = await this.prisma.workTask.findUnique({ where: { id } })
    if (!t) throw notFound("That task")
    return t
  }

  async updateTask(id: string, dto: { title?: string; details?: string; assigneeId?: string | null; dueDate?: string | null }, me: RequestUser, ip: string | null) {
    const t = await this.taskOrFail(id)
    if (t.status !== "open") throw conflict("Only an open task can be changed.")
    const data: Prisma.WorkTaskUncheckedUpdateInput = {}
    if (dto.title !== undefined) {
      const title = clip(dto.title, 200)
      if (title.length < 2) throw badRequest("Give the task a title.")
      data.title = title
    }
    if (dto.details !== undefined) data.details = clip(dto.details, 5000)
    if (dto.dueDate !== undefined) data.dueDate = this.checkDue(dto.dueDate)
    let newAssignee: { id: string; name: string } | null = null
    if (dto.assigneeId !== undefined && (dto.assigneeId || null) !== t.assigneeId) {
      newAssignee = await this.checkAssignee(dto.assigneeId)
      data.assigneeId = newAssignee?.id ?? null
    }
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.workTask.update({ where: { id }, data })
      await this.audit.record({ actor: me, section: SECTION, action: `Changed task "${r.title}"${newAssignee ? `: now ${newAssignee.name}'s` : ""}`, entityType: "brand", entityId: t.brandId ?? undefined, ip }, tx)
      return r
    })
    const brand = row.brandId ? await this.prisma.brand.findUnique({ where: { id: row.brandId }, select: { name: true } }) : null
    if (newAssignee) await this.notes.notify([newAssignee.id], { kind: "task_assigned", title: `New task${brand ? ` for ${brand.name}` : ""}: ${row.title}`, body: `${me.name} gave you this task${row.dueDate ? `, due ${row.dueDate}` : ""}.`, link: `/tasks/${row.id}` }, me.id)
    return (await this.taskViews([row]))[0]
  }

  /** Done (by the assignee, whoever set it, or someone who handles replies): whoever set it is notified. */
  async completeTask(id: string, note: string | undefined, me: RequestUser, ip: string | null) {
    const t = await this.taskOrFail(id)
    if (t.status !== "open") throw conflict("That task isn't open.")
    const handles = me.permissions.has("outreach.handle_replies")
    if (t.createdById !== me.id && !handles && !(t.assigneeId === me.id && doesTasks(me))) throw forbidden("Only the assignee or whoever set it can mark it done.")
    // A reply written for the task but never sent for approval would be stuck: nobody can approve a draft. Finish it first.
    const unsent = await this.prisma.replyDraft.findFirst({ where: { taskId: id, status: { in: ["draft", "rejected", "failed"] } }, select: { status: true } })
    if (unsent) throw conflict(unsent.status === "draft" ? "This task has a reply that hasn't been sent for approval. Open it and click Send for approval (or discard it), then mark the task done." : "This task's reply was sent back or didn't go out. Fix it and send it for approval again (or discard it), then mark the task done.")
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.workTask.update({ where: { id }, data: { status: "done", doneAt: new Date(), doneById: me.id, doneNote: clip(note, 2000) || null } })
      await this.audit.record({ actor: me, section: SECTION, action: `Done: task "${t.title}"`, entityType: "brand", entityId: t.brandId ?? undefined, reason: clip(note, 2000) || null, ip }, tx)
      return r
    })
    const brand = row.brandId ? await this.prisma.brand.findUnique({ where: { id: row.brandId }, select: { name: true } }) : null
    await this.notes.notify([t.createdById, t.assigneeId], { kind: "task_done", title: `Task done${brand ? ` for ${brand.name}` : ""}: ${t.title}`, body: `${me.name} marked it done.${note ? `\n\n${clip(note, 1000)}` : ""}`, link: `/tasks/${row.id}` }, me.id)
    return (await this.taskViews([row]))[0]
  }

  async reopenTask(id: string, me: RequestUser, ip: string | null) {
    const t = await this.taskOrFail(id)
    if (t.status === "open") return (await this.taskViews([t]))[0]
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.workTask.update({ where: { id }, data: { status: "open", doneAt: null, doneById: null, doneNote: null } })
      await this.audit.record({ actor: me, section: SECTION, action: `Reopened task "${t.title}"`, entityType: "brand", entityId: t.brandId ?? undefined, ip }, tx)
      return r
    })
    await this.notes.notify([t.assigneeId], { kind: "task_assigned", title: `Task reopened: ${t.title}`, body: `${me.name} reopened it.`, link: `/tasks/${t.id}` }, me.id)
    return (await this.taskViews([row]))[0]
  }

  async cancelTask(id: string, reason: string | undefined, me: RequestUser, ip: string | null) {
    const t = await this.taskOrFail(id)
    if (t.status !== "open") throw conflict("That task isn't open.")
    await this.prisma.$transaction(async (tx) => {
      await tx.workTask.update({ where: { id }, data: { status: "cancelled", doneAt: new Date(), doneById: me.id, doneNote: clip(reason, 2000) || null } })
      await this.audit.record({ actor: me, section: SECTION, action: `Cancelled task "${t.title}"`, entityType: "brand", entityId: t.brandId ?? undefined, reason: clip(reason, 2000) || null, ip }, tx)
    })
    await this.notes.notify([t.assigneeId], { kind: "task_cancelled", title: `Task cancelled: ${t.title}`, body: `${me.name} cancelled it.${reason ? `\n\n${clip(reason, 1000)}` : ""}`, link: "/my-day" }, me.id)
    return { ok: true }
  }

  // ================================================================ One task, on its own page

  /**
   * Who can open a task: whoever can see every record, whoever handles replies, whoever set it, or its assignee (while
   * their role lets them do tasks). Everyone else gets "not found", so a task's existence isn't given away.
   */
  private canSeeTask(t: WorkTask, me: RequestUser) {
    if (me.permissions.has("records.view") || me.permissions.has("outreach.handle_replies") || me.permissions.has("outreach.approve_batch")) return true
    if (t.createdById === me.id) return true
    return t.assigneeId === me.id && doesTasks(me)
  }

  private async visibleTask(id: string, me: RequestUser) {
    const t = await this.taskOrFail(id)
    if (!this.canSeeTask(t, me)) throw notFound("That task")
    return t
  }

  /**
   * Everything needed to do one task, on one page: the task, the brand in brief (read only: its stage, the main
   * contact), the lemlist conversation, the replies written for this task, and its files.
   */
  async taskPage(id: string, me: RequestUser) {
    const t = await this.visibleTask(id, me)
    const brand = t.brandId ? await this.prisma.brand.findUnique({ where: { id: t.brandId }, select: { id: true, name: true, domain: true, categoryCode: true, subCategoryCode: true } }) : null
    const lead = t.brandId ? await this.prisma.lead.findFirst({ where: { brandId: t.brandId, closedAt: null }, orderBy: { createdAt: "desc" }, select: { stage: true, lane: true, personId: true, pipelineId: true } }) : null
    const [person, pipeline] = await Promise.all([
      lead?.personId ? this.prisma.person.findUnique({ where: { id: lead.personId }, select: { firstName: true, lastName: true, jobTitle: true, email: true } }) : null,
      lead?.pipelineId ? this.prisma.pipeline.findUnique({ where: { id: lead.pipelineId }, select: { name: true } }) : null,
    ])
    let messages: InboxMessage[] = []
    let error: string | null = null
    if (t.brandId) {
      try {
        messages = await this.messagesOf(t.brandId)
      } catch (e) {
        error = e instanceof Error ? e.message : "lemlist couldn't be reached."
      }
    }
    const drafts = await this.draftViews(await this.prisma.replyDraft.findMany({ where: { taskId: t.id }, orderBy: { createdAt: "desc" }, take: 50 }))
    const open = t.status === "open"
    const mine = t.assigneeId === me.id
    const handles = me.permissions.has("outreach.handle_replies")
    return {
      task: (await this.taskViews([t]))[0],
      brand: brand && {
        ...brand,
        stage: lead?.stage ?? null,
        lane: lead?.lane ?? null,
        pipeline: pipeline?.name ?? null,
        contact: person ? { name: `${person.firstName} ${person.lastName}`.trim(), jobTitle: person.jobTitle, email: person.email } : null,
        // Only someone who can see every record gets the link to the full brand page.
        canOpen: me.permissions.has("records.view"),
      },
      conversation: { error, messages: messages.filter((m) => m.type === "emailsSent" || m.type === "emailsReplied").map((m) => this.messageView(m)) },
      drafts,
      files: await this.filesOf(t.id, me),
      fileTypes: TASK_FILE_EXTS,
      maxFileMb: TASK_FILE_MB,
      can: {
        draft: open && !!t.brandId && (handles || (mine && doesTasks(me))),
        done: open && (t.createdById === me.id || handles || (mine && doesTasks(me))),
        edit: open && handles,
        attach: open && (t.createdById === me.id || handles || (mine && doesTasks(me))),
        approve: me.permissions.has("outreach.approve_batch"),
      },
    }
  }

  private messageView(m: InboxMessage) {
    return {
      id: m._id,
      kind: m.type === "emailsReplied" ? ("reply" as const) : ("sent" as const),
      at: m.createdAt ?? null,
      subject: m.subject ?? "",
      text: htmlToText(m.message),
      from: m.type === "emailsReplied" ? (m.fromEmail ?? m.leadEmail ?? "") : (m.sendUserEmail ?? ""),
      fromName: m.type === "emailsReplied" ? null : (m.sendUserName ?? null),
      to: m.type === "emailsReplied" ? (m.sendUserEmail ?? "") : (m.leadEmail ?? ""),
      step: typeof m.sequenceStep === "number" ? m.sequenceStep + 1 : null,
      fromCampaign: !!m.campaignId,
    }
  }

  // ================================================================ A task's files

  private async filesOf(taskId: string, me: RequestUser) {
    const rows = await this.prisma.workTaskFile.findMany({ where: { taskId, removedAt: null, status: "stored" }, orderBy: { createdAt: "asc" } })
    const users = await this.people(rows.map((f) => f.uploadedById))
    const handles = me.permissions.has("outreach.handle_replies")
    return rows.map((f) => ({ id: f.id, fileName: f.fileName, fileType: f.fileType, label: TASK_FILE_TYPES[f.fileType as keyof typeof TASK_FILE_TYPES]?.label ?? f.fileType, sizeBytes: f.sizeBytes, createdAt: f.createdAt, uploadedBy: users.get(f.uploadedById) ?? null, canRemove: f.uploadedById === me.id || handles }))
  }

  /** Attaches a file (held in memory, checked by its content, stored encrypted in S3). Open tasks only. */
  async attachFile(taskId: string, file: UploadedFile | undefined, me: RequestUser, ip: string | null) {
    const t = await this.visibleTask(taskId, me)
    if (t.status !== "open") throw conflict("Files can be added to open tasks only.")
    if (!(t.createdById === me.id || me.permissions.has("outreach.handle_replies") || (t.assigneeId === me.id && doesTasks(me)))) throw forbidden("Only the assignee or whoever set the task can add files.")
    if (!this.storage.configured) throw badRequest("File storage isn't set up yet: add S3_BUCKET (and S3_REGION) to the server's .env and restart it.")
    if (!file?.buffer) throw badRequest("Choose a file to attach.")
    const count = await this.prisma.workTaskFile.count({ where: { taskId, removedAt: null, status: "stored" } })
    if (count >= TASK_FILE_LIMIT) throw badRequest(`A task can hold ${TASK_FILE_LIMIT} files. Remove one first.`)
    const fileName = safeFileName(utf8Name(file.originalname), "file")
    const checked = checkTaskFile(file.buffer, fileName, TASK_FILE_MB * 1024 * 1024)
    if ("error" in checked) throw badRequest(`${fileName}: ${checked.error}`)
    const type = TASK_FILE_TYPES[checked.type]
    const sha = createHash("sha256").update(file.buffer).digest("hex")
    const key = this.storage.key("tasks", taskId, `${randomUUID()}.${type.ext}`)
    // The row first (uploading), then the file: a failed upload is visible, never a file nobody knows about.
    const row = await this.prisma.workTaskFile.create({ data: { taskId, fileName, fileType: checked.type, contentType: type.contentType, sizeBytes: file.buffer.length, sha256: sha, fileKey: key, uploadedById: me.id } })
    try {
      await this.storage.put(key, file.buffer, type.contentType, { task: taskId, file: row.id, "uploaded-by": me.email })
    } catch (e) {
      await this.prisma.workTaskFile.update({ where: { id: row.id }, data: { status: "failed" } })
      throw e
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.workTaskFile.update({ where: { id: row.id }, data: { status: "stored" } })
      await this.audit.record({ actor: me, section: SECTION, action: `Task "${t.title}": attached ${fileName}`, entityType: "brand", entityId: t.brandId ?? undefined, after: `${type.label}, ${mb(file.buffer.length)}\nSHA-256 ${sha}`, ip }, tx)
    })
    const others = [t.createdById, t.assigneeId].filter((x) => x && x !== me.id)
    if (others.length) await this.notes.notify(others, { kind: "task_file", title: `File added to "${t.title}"`, body: `${me.name} attached ${fileName}.`, link: `/tasks/${t.id}` }, me.id)
    return this.filesOf(taskId, me)
  }

  /** A link that downloads the file for 5 minutes. Each download is in the change log. */
  async fileLink(fileId: string, me: RequestUser, ip: string | null) {
    const f = await this.prisma.workTaskFile.findUnique({ where: { id: fileId } })
    if (!f || f.removedAt || f.status !== "stored") throw notFound("That file")
    const t = await this.visibleTask(f.taskId, me)
    const link = await this.storage.downloadLink(f.fileKey, f.fileName, f.contentType)
    await this.audit.record({ actor: me, section: SECTION, action: `Task "${t.title}": downloaded ${f.fileName}`, entityType: "brand", entityId: t.brandId ?? undefined, ip })
    return link
  }

  /**
   * A file link from a sent reply (no sign-in): a 5-minute download link, if the token is right, not expired, not
   * revoked, and the file is still on the task. Every download is counted and written to the change log.
   */
  async sharedFile(token: string, ip: string | null) {
    const gone = notFound("This link")
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) throw gone
    const s = await this.prisma.workFileShare.findUnique({ where: { tokenHash: tokenHash(token) }, include: { file: true } })
    if (!s || s.revokedAt || s.file.removedAt || s.file.status !== "stored") throw gone
    if (s.expiresAt < new Date()) throw badRequest("This link has expired. Ask the sender for the file again.")
    const link = await this.storage.downloadLink(s.file.fileKey, s.file.fileName, s.file.contentType)
    await this.prisma.workFileShare.update({ where: { id: s.id }, data: { downloads: { increment: 1 }, lastDownloadAt: new Date() } })
    const t = await this.prisma.workTask.findUnique({ where: { id: s.file.taskId }, select: { title: true, brandId: true } })
    await this.audit.record({ actor: { label: "Recipient (file link in a reply)" }, section: SECTION, action: `${t ? `Task "${t.title}": ` : ""}${s.file.fileName} downloaded from the reply's link`, entityType: "brand", entityId: t?.brandId ?? undefined, ip })
    return { fileName: s.file.fileName, url: link.url }
  }

  /** Hidden from the task (kept in storage and in the change log). By whoever attached it, or someone who handles replies. */
  async removeFile(fileId: string, me: RequestUser, ip: string | null) {
    const f = await this.prisma.workTaskFile.findUnique({ where: { id: fileId } })
    if (!f || f.removedAt) throw notFound("That file")
    const t = await this.visibleTask(f.taskId, me)
    if (f.uploadedById !== me.id && !me.permissions.has("outreach.handle_replies")) throw forbidden("Only whoever attached it can remove it.")
    await this.prisma.$transaction(async (tx) => {
      await tx.workTaskFile.update({ where: { id: fileId }, data: { removedAt: new Date(), removedById: me.id } })
      // Its links in sent replies stop working too.
      await tx.workFileShare.updateMany({ where: { fileId, revokedAt: null }, data: { revokedAt: new Date() } })
      await this.audit.record({ actor: me, section: SECTION, action: `Task "${t.title}": removed ${f.fileName}`, entityType: "brand", entityId: t.brandId ?? undefined, ip }, tx)
    })
    return this.filesOf(f.taskId, me)
  }

  // ================================================================ Reply drafts

  private async draftViews(rows: ReplyDraft[]) {
    const users = await this.people(rows.flatMap((d) => [d.authorId, d.reviewedById]))
    const brands = await this.prisma.brand.findMany({ where: { id: { in: rows.map((d) => d.brandId) } }, select: { id: true, name: true } })
    const taskIds = rows.map((d) => d.taskId).filter((x): x is string => !!x)
    const tasks = await this.prisma.workTask.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true } })
    const files = await this.prisma.workTaskFile.findMany({ where: { taskId: { in: taskIds }, status: "stored", removedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, taskId: true, fileName: true, fileType: true, sizeBytes: true } })
    const view = (f: (typeof files)[number]) => ({ id: f.id, fileName: f.fileName, label: TASK_FILE_TYPES[f.fileType as keyof typeof TASK_FILE_TYPES]?.label ?? f.fileType, sizeBytes: f.sizeBytes })
    return rows.map((d) => ({
      ...d,
      author: users.get(d.authorId) ?? null,
      reviewedBy: d.reviewedById ? (users.get(d.reviewedById) ?? null) : null,
      brand: brands.find((b) => b.id === d.brandId) ?? null,
      task: tasks.find((x) => x.id === d.taskId) ?? null,
      // The files going with this reply, and every file of its task (to choose from when editing).
      files: files.filter((f) => d.fileIds.includes(f.id)).map(view),
      taskFiles: files.filter((f) => f.taskId === d.taskId).map(view),
      missingFiles: d.fileIds.filter((x) => !files.some((f) => f.id === x)).length,
    }))
  }

  private async draftsOf(brandId: string) {
    return this.draftViews(await this.prisma.replyDraft.findMany({ where: { brandId }, orderBy: { createdAt: "desc" }, take: 50 }))
  }

  private async draftOrFail(id: string) {
    const d = await this.prisma.replyDraft.findUnique({ where: { id } })
    if (!d) throw notFound("That draft")
    return d
  }

  /** The chosen files, checked: each must be a stored, not removed, file of the reply's task. */
  private async checkFiles(taskId: string | null | undefined, ids: string[] | undefined) {
    const list = [...new Set(ids ?? [])]
    if (!list.length) return []
    if (!taskId) throw badRequest("Files can only go with a reply written for a task.")
    const found = await this.prisma.workTaskFile.findMany({ where: { id: { in: list }, taskId, status: "stored", removedAt: null }, select: { id: true } })
    if (found.length !== list.length) throw badRequest("One of the files isn't on this task any more. Choose the files again.")
    return list
  }

  /** Who may write a reply: someone who handles replies, or the assignee of the task it's for. */
  private async canDraft(me: RequestUser, taskId: string | null | undefined) {
    if (me.permissions.has("outreach.handle_replies")) return
    if (taskId && doesTasks(me)) {
      const t = await this.prisma.workTask.findUnique({ where: { id: taskId }, select: { assigneeId: true, status: true } })
      if (t?.assigneeId === me.id && t.status === "open") return
    }
    throw forbidden("Only the task's assignee or someone who handles replies can write a reply.")
  }

  async createDraft(dto: { brandId: string; taskId?: string | null; replyToActivityId?: string | null; message: string; fileIds?: string[] }, me: RequestUser, ip: string | null) {
    const brand = await this.brandOrFail(dto.brandId)
    await this.canDraft(me, dto.taskId)
    if (dto.taskId) {
      const t = await this.taskOrFail(dto.taskId)
      if (t.brandId !== brand.id) throw badRequest("That task is for another brand.")
    }
    const message = clip(dto.message, 20000)
    if (message.length < 2) throw badRequest("Write the reply first.")
    const fileIds = await this.checkFiles(dto.taskId, dto.fileIds)
    const lead = await this.leadOf(brand.id)
    const d = await this.prisma.$transaction(async (tx) => {
      const row = await tx.replyDraft.create({ data: { brandId: brand.id, leadId: lead?.id ?? null, taskId: dto.taskId || null, replyToActivityId: dto.replyToActivityId || null, message, fileIds, authorId: me.id } })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: reply drafted`, entityType: "brand", entityId: brand.id, ip }, tx)
      return row
    })
    return (await this.draftViews([d]))[0]
  }

  async updateDraft(id: string, message: string, fileIds: string[] | undefined, me: RequestUser) {
    const d = await this.draftOrFail(id)
    if (d.authorId !== me.id) throw forbidden("Only its author can change a draft.")
    if (!["draft", "rejected", "failed"].includes(d.status)) throw conflict("It's waiting for approval or already sent.")
    const text = clip(message, 20000)
    if (text.length < 2) throw badRequest("Write the reply first.")
    const files = fileIds === undefined ? undefined : await this.checkFiles(d.taskId, fileIds)
    return (await this.draftViews([await this.prisma.replyDraft.update({ where: { id }, data: { message: text, ...(files ? { fileIds: files } : {}), status: "draft", error: null } })]))[0]
  }

  /** Sent for approval: everyone who can approve is notified. */
  async submitDraft(id: string, me: RequestUser, ip: string | null) {
    const d = await this.draftOrFail(id)
    if (d.authorId !== me.id) throw forbidden("Only its author can send a draft for approval.")
    if (!["draft", "rejected", "failed"].includes(d.status)) throw conflict("It's already waiting for approval or sent.")
    const brand = await this.brandOrFail(d.brandId)
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.replyDraft.update({ where: { id }, data: { status: "pending", submittedAt: new Date(), reviewNote: null, error: null } })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: reply sent for approval`, entityType: "brand", entityId: brand.id, ip }, tx)
      return r
    })
    await this.notes.notify(await this.notes.holders("outreach.approve_batch"), { kind: "draft_review", title: `Reply to approve: ${brand.name}`, body: `${me.name} wrote a reply for ${brand.name}. Read it and approve it to send it in the lemlist thread.`, link: d.taskId ? `/tasks/${d.taskId}` : "/my-day" }, me.id)
    return (await this.draftViews([row]))[0]
  }

  /** Approved and sent by lemlist, as a reply in the thread, from the mailbox that sent the outreach. */
  async approveDraft(id: string, me: RequestUser, ip: string | null) {
    const d = await this.draftOrFail(id)
    if (d.status !== "pending") throw conflict("That draft isn't waiting for approval.")
    if (!this.lemlist.configured) throw badRequest("lemlist isn't connected.")
    const brand = await this.brandOrFail(d.brandId)
    const messages = await this.messagesOf(d.brandId)
    if (!messages.length) throw badRequest(`There's no lemlist conversation with ${brand.name} to reply in yet.`)
    const target = (d.replyToActivityId && messages.find((m) => m._id === d.replyToActivityId)) || [...messages].reverse().find((m) => m.type === "emailsReplied") || messages[messages.length - 1]
    const sender = [...messages].reverse().find((m) => m.sendUserId && m.sendUserMailboxId && m.sendUserEmail)
    if (!sender) throw badRequest("lemlist didn't say which mailbox sent the emails, so the reply can't go in the thread.")
    const self = d.authorId === me.id
    // The files: lemlist's inbox can't attach files, so each goes in the email as a private download link (30 days).
    const files = d.fileIds.length ? await this.prisma.workTaskFile.findMany({ where: { id: { in: d.fileIds }, status: "stored", removedAt: null } }) : []
    if (files.length !== d.fileIds.length) throw conflict("A file chosen for this reply was removed from the task. Send it back so its author can choose the files again.")
    const shares = files.map((f) => ({ file: f, token: randomBytes(32).toString("base64url"), id: randomUUID() }))
    if (shares.length) {
      const expiresAt = new Date(Date.now() + SHARE_DAYS * 864e5)
      await this.prisma.workFileShare.createMany({ data: shares.map((x) => ({ id: x.id, tokenHash: tokenHash(x.token), fileId: x.file.id, draftId: d.id, expiresAt })) })
    }
    const fileList = shares.length
      ? `<p>${shares.length === 1 ? "Attached file" : "Attached files"} (download links, valid for ${SHARE_DAYS} days):</p><ul>${shares.map((x) => `<li><a href="${appConfig().frontendUrl}/files/${x.token}">${escape(x.file.fileName)}</a> (${escape(TASK_FILE_TYPES[x.file.fileType as keyof typeof TASK_FILE_TYPES]?.label ?? x.file.fileType)}, ${sizeLabel(x.file.sizeBytes)})</li>`).join("")}</ul>`
      : ""
    try {
      const r = await this.lemlist.call<{ ok?: boolean; contactId?: string }>("POST", "/inbox/email", {
        sendUserId: sender.sendUserId,
        sendUserEmail: sender.sendUserEmail,
        sendUserMailboxId: sender.sendUserMailboxId,
        contactId: target.contactId,
        message: textToHtml(d.message) + fileList,
        replyToActivityId: target._id,
      })
      if (r && r.ok === false) throw new Error("lemlist didn't send it.")
    } catch (e) {
      const error = e instanceof Error ? e.message : "lemlist didn't send it."
      if (shares.length) await this.prisma.workFileShare.updateMany({ where: { id: { in: shares.map((x) => x.id) } }, data: { revokedAt: new Date() } })
      await this.prisma.replyDraft.update({ where: { id }, data: { status: "failed", error, reviewedById: me.id, reviewedAt: new Date() } })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: reply not sent`, entityType: "brand", entityId: brand.id, reason: error, ip })
      await this.notes.notify([d.authorId], { kind: "draft_failed", title: `Reply not sent: ${brand.name}`, body: error, link: d.taskId ? `/tasks/${d.taskId}` : `/records/brands/${brand.id}?tab=conversation` }, me.id)
      throw badRequest(`lemlist didn't send it: ${error}`)
    }
    const to = target.type === "emailsReplied" ? (target.fromEmail ?? target.leadEmail ?? "") : (target.leadEmail ?? "")
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.replyDraft.update({ where: { id }, data: { status: "sent", sentAt: new Date(), sentTo: to || null, reviewedById: me.id, reviewedAt: new Date(), error: null } })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: reply approved${self ? " (self-approved)" : ""} and sent in the lemlist thread${files.length ? ` with ${files.length} file link${files.length === 1 ? "" : "s"}` : ""}`, entityType: "brand", entityId: brand.id, after: [to, ...files.map((f) => f.fileName)].filter(Boolean).join("\n") || null, ip }, tx)
      return r
    })
    await this.notes.notify([d.authorId], { kind: "draft_sent", title: `Reply sent: ${brand.name}`, body: `${me.name} approved your reply and it went in the lemlist thread${to ? ` to ${to}` : ""}.`, link: d.taskId ? `/tasks/${d.taskId}` : `/records/brands/${brand.id}?tab=conversation` }, me.id)
    return (await this.draftViews([row]))[0]
  }

  /** Back to its author with a note. */
  async rejectDraft(id: string, note: string | undefined, me: RequestUser, ip: string | null) {
    const d = await this.draftOrFail(id)
    if (d.status !== "pending") throw conflict("That draft isn't waiting for approval.")
    const brand = await this.brandOrFail(d.brandId)
    const why = clip(note, 2000) || null
    const row = await this.prisma.$transaction(async (tx) => {
      const r = await tx.replyDraft.update({ where: { id }, data: { status: "rejected", reviewedById: me.id, reviewedAt: new Date(), reviewNote: why } })
      await this.audit.record({ actor: me, section: SECTION, action: `${brand.name}: reply sent back`, entityType: "brand", entityId: brand.id, reason: why, ip }, tx)
      return r
    })
    await this.notes.notify([d.authorId], { kind: "draft_rejected", title: `Reply sent back: ${brand.name}`, body: `${me.name} sent your reply back.${why ? `\n\n${why}` : ""}`, link: d.taskId ? `/tasks/${d.taskId}` : `/records/brands/${brand.id}?tab=conversation` }, me.id)
    return (await this.draftViews([row]))[0]
  }

  async deleteDraft(id: string, me: RequestUser) {
    const d = await this.draftOrFail(id)
    if (d.authorId !== me.id) throw forbidden("Only its author can discard a draft.")
    if (d.status === "sent" || d.status === "pending") throw conflict("A draft waiting for approval or sent can't be discarded.")
    await this.prisma.replyDraft.delete({ where: { id } })
    return { ok: true }
  }

  // ================================================================ My day

  async myDay(me: RequestUser) {
    const weekAgo = new Date(Date.now() - 7 * 864e5)
    const [mine, setByMe, myDrafts, toApprove] = await Promise.all([
      this.prisma.workTask.findMany({ where: { assigneeId: me.id, OR: [{ status: "open" }, { status: "done", doneAt: { gte: weekAgo } }] }, orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }], take: 200 }),
      this.prisma.workTask.findMany({ where: { createdById: me.id, NOT: { assigneeId: me.id }, OR: [{ status: "open" }, { status: "done", doneAt: { gte: weekAgo } }] }, orderBy: [{ status: "asc" }, { createdAt: "desc" }], take: 200 }),
      this.prisma.replyDraft.findMany({ where: { authorId: me.id, OR: [{ status: { in: ["draft", "pending", "rejected", "failed"] } }, { status: "sent", sentAt: { gte: weekAgo } }] }, orderBy: { updatedAt: "desc" }, take: 100 }),
      me.permissions.has("outreach.approve_batch") ? this.prisma.replyDraft.findMany({ where: { status: "pending" }, orderBy: { submittedAt: "asc" }, take: 100 }) : Promise.resolve([]),
    ])
    return {
      myTasks: await this.taskViews(mine),
      setByMe: await this.taskViews(setByMe),
      myDrafts: await this.draftViews(myDrafts),
      toApprove: await this.draftViews(toApprove),
      canApprove: me.permissions.has("outreach.approve_batch"),
    }
  }
}
