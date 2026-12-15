import { Injectable, Logger } from "@nestjs/common"

import type { RequestUser } from "../common/request-user"
import { appConfig } from "../config"
import { MailService } from "../mail/mail.service"
import { PrismaService } from "../prisma/prisma.service"

// Each person's notifications: shown under the bell and on My day, and emailed to them as well (best-effort: a mail
// problem never stops the change that caused it).

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

export type NotifyInput = { kind: string; title: string; body?: string; link?: string | null }

@Injectable()
export class NotificationsService {
  private readonly log = new Logger("notifications")

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  /** Notifies these people (never the one who did it). */
  async notify(userIds: (string | null | undefined)[], n: NotifyInput, except?: string | null) {
    const ids = [...new Set(userIds.filter((x): x is string => !!x && x !== except))]
    if (!ids.length) return
    const users = await this.prisma.user.findMany({ where: { id: { in: ids }, status: { not: "deactivated" } }, select: { id: true, email: true, name: true } })
    if (!users.length) return
    await this.prisma.notification.createMany({ data: users.map((u) => ({ userId: u.id, kind: n.kind, title: n.title.slice(0, 300), body: (n.body ?? "").slice(0, 2000), link: n.link ?? null })) })
    const url = n.link ? `${appConfig().frontendUrl}${n.link}` : `${appConfig().frontendUrl}/my-day`
    for (const u of users) {
      const text = `Hi ${u.name},\n\n${n.title}${n.body ? `\n\n${n.body}` : ""}\n\nOpen it: ${url}`
      const html = `<p>Hi ${escape(u.name)},</p><p><strong>${escape(n.title)}</strong></p>${n.body ? `<p>${escape(n.body).replace(/\n/g, "<br>")}</p>` : ""}<p><a href="${escape(url)}">Open it in the CRM</a></p>`
      await this.mail.send(u.email, `ATM CRM: ${n.title}`.slice(0, 180), text, html).catch((e: unknown) => this.log.warn(`Email to ${u.email} failed: ${e instanceof Error ? e.message : String(e)}`))
    }
  }

  /** The people who hold a permission (active users whose live roles grant it). */
  async holders(permissionKey: string) {
    const users = await this.prisma.user.findMany({
      where: { status: "active", roles: { some: { revokedAt: null, role: { archivedAt: null, testOnly: false, permissions: { some: { permissionKey } } } } } },
      select: { id: true },
    })
    return users.map((u) => u.id)
  }

  async list(me: RequestUser) {
    const [items, unread] = await Promise.all([
      this.prisma.notification.findMany({ where: { userId: me.id }, orderBy: { createdAt: "desc" }, take: 50 }),
      this.prisma.notification.count({ where: { userId: me.id, readAt: null } }),
    ])
    return { unread, items }
  }

  async unread(me: RequestUser) {
    return { unread: await this.prisma.notification.count({ where: { userId: me.id, readAt: null } }) }
  }

  async markRead(me: RequestUser, id?: string) {
    await this.prisma.notification.updateMany({ where: { userId: me.id, readAt: null, ...(id ? { id } : {}) }, data: { readAt: new Date() } })
    return this.unread(me)
  }
}
