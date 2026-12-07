import { Resolver } from "node:dns/promises"
import { Injectable } from "@nestjs/common"

import { PrismaService } from "../prisma/prisma.service"
import { LemlistClient } from "./lemlist-client"

// Sending domain health (Settings → Outreach). What decides inbox or spam, as far as the CRM can see it:
//   - the sending domain's DNS: MX (it can receive replies), SPF (which servers may send for it), DKIM (the emails are
//     signed), DMARC (what receivers do with unsigned mail; Google and Yahoo require it for bulk senders since 2024);
//   - the sending mailbox in lemlist: connected, and warming up with lemwarm (its deliverability score).
// Read-only: DNS lookups and lemlist GETs. Nothing is changed, and nothing about leads leaves the CRM.

export type CheckStatus = "ok" | "warn" | "fail" | "unknown"
export type Check = { key: string; label: string; status: CheckStatus; detail: string; fix: string | null }
export type DomainHealth = { domain: string; checks: Check[] }
export type MailboxHealth = { email: string; provider: string | null; status: string | null; dailyLimit: number | null; warmup: { active: boolean; score: number | null; lastAt: string | null; dailyLimit: number | null } | null; checks: Check[] }

const SENDER_KEY = "lemlist.sender"
// The DKIM key names (selectors) providers use. Google Workspace: "google"; Microsoft 365: selector1/selector2.
const SELECTORS: Record<string, string[]> = { google: ["google"], microsoft: ["selector1", "selector2"] }
const COMMON_SELECTORS = ["google", "selector1", "selector2", "default", "k1", "k2", "s1", "s2", "dkim", "mail", "smtp", "selector", "zoho", "mxvault"]
const SPF_INCLUDE: Record<string, { include: string; name: string }> = {
  google: { include: "_spf.google.com", name: "Google Workspace" },
  microsoft: { include: "spf.protection.outlook.com", name: "Microsoft 365" },
}
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

@Injectable()
export class DeliverabilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lemlist: LemlistClient,
  ) {}

  /** The CRM's sender's mailboxes in lemlist, and the health of each sending domain (plus `extraDomain`, if given). */
  async check(extraDomain?: string | null) {
    const mailboxes: MailboxHealth[] = []
    let lemlistError: string | null = null
    const sender = (await this.prisma.integrationState.findUnique({ where: { key: SENDER_KEY } }))?.value as { userId?: string; email?: string; mailboxId?: string | null } | null
    if (this.lemlist.configured && sender?.userId) {
      try {
        const user = await this.lemlist.call<{ email?: string; mailboxes?: { _id: string; email?: string; provider?: string; status?: string; lemlist?: { emailLimit?: number }; lemwarm?: { active?: boolean } }[] }>("GET", `/users/${encodeURIComponent(sender.userId)}`)
        // With a chosen mailbox, only that one sends the CRM's emails, so only it (and its domain) is checked.
        for (const m of (user.mailboxes ?? []).filter((x) => !sender.mailboxId || x._id === sender.mailboxId)) mailboxes.push(await this.mailbox(m))
      } catch (e) {
        lemlistError = e instanceof Error ? e.message : String(e)
      }
    }
    const domains = new Set<string>()
    for (const m of mailboxes) if (m.email.includes("@")) domains.add(m.email.split("@")[1].toLowerCase())
    if (!domains.size && !sender?.mailboxId && sender?.email?.includes("@")) domains.add(sender.email.split("@")[1].toLowerCase())
    const extra = extraDomain?.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^.*@/, "")
    if (extra && DOMAIN_RE.test(extra)) domains.add(extra)
    const providers = new Map(mailboxes.map((m) => [m.email.split("@")[1]?.toLowerCase(), m.provider]))
    const health: DomainHealth[] = []
    for (const d of domains) health.push({ domain: d, checks: await this.domain(d, providers.get(d) ?? null) })
    return { checkedAt: new Date().toISOString(), sender: sender?.email ?? null, lemlistError, mailboxes, domains: health, extraInvalid: !!extra && !DOMAIN_RE.test(extra) }
  }

  // ---------------------------------------------------------------- lemlist mailbox

  private async mailbox(m: { _id: string; email?: string; provider?: string; status?: string; lemlist?: { emailLimit?: number }; lemwarm?: { active?: boolean } }): Promise<MailboxHealth> {
    const checks: Check[] = []
    const status = m.status ?? null
    // lemlist documents CONNECTED / ERROR / DISCONNECTED, and some accounts answer "ok": both mean it can send.
    const connected = !!status && ["connected", "ok", "active"].includes(status.toLowerCase())
    checks.push(
      connected
        ? { key: "mailbox", label: "Mailbox connected to lemlist", status: "ok", detail: "lemlist can send from it.", fix: null }
        : { key: "mailbox", label: "Mailbox connected to lemlist", status: "fail", detail: status ? `lemlist says: ${status.toLowerCase()}.` : "lemlist didn't say.", fix: "Reconnect the mailbox in lemlist (Settings → Email senders)." },
    )
    let warmup: MailboxHealth["warmup"] = null
    try {
      const w = await this.lemlist.call<{ active?: boolean; dailyLimit?: number; deliverability?: { score?: number; lastAt?: string } }>("GET", `/warmup/${encodeURIComponent(m._id)}/settings`)
      warmup = { active: w.active === true, score: typeof w.deliverability?.score === "number" ? w.deliverability.score : null, lastAt: w.deliverability?.lastAt ?? null, dailyLimit: typeof w.dailyLimit === "number" ? w.dailyLimit : null }
    } catch {
      warmup = m.lemwarm ? { active: m.lemwarm.active === true, score: null, lastAt: null, dailyLimit: null } : null
    }
    if (!warmup) checks.push({ key: "warmup", label: "Warm-up (lemwarm)", status: "unknown", detail: "lemlist didn't say.", fix: null })
    else if (!warmup.active) checks.push({ key: "warmup", label: "Warm-up (lemwarm)", status: "warn", detail: "Off.", fix: "Turn lemwarm on for this mailbox in lemlist and keep it on while you send: it builds and keeps the mailbox's reputation." })
    else if (warmup.score === null) checks.push({ key: "warmup", label: "Warm-up (lemwarm)", status: "ok", detail: "On (no deliverability score yet).", fix: null })
    else
      checks.push({
        key: "warmup",
        label: "Warm-up (lemwarm)",
        status: warmup.score >= 90 ? "ok" : warmup.score >= 70 ? "warn" : "fail",
        detail: `On; deliverability score ${warmup.score}/100${warmup.lastAt ? ` (checked ${warmup.lastAt.slice(0, 10)})` : ""}.`,
        fix: warmup.score >= 90 ? null : "Keep warming up and send fewer cold emails a day until the score is back above 90; check the domain's records below.",
      })
    const limit = m.lemlist?.emailLimit ?? null
    if (limit !== null)
      checks.push(
        limit <= 50
          ? { key: "limit", label: "Daily sending limit", status: "ok", detail: `${limit} emails a day.`, fix: null }
          : { key: "limit", label: "Daily sending limit", status: "warn", detail: `${limit} emails a day.`, fix: "For cold email, keep each mailbox to about 30–50 a day; add mailboxes rather than raising the limit." },
      )
    return { email: m.email ?? "(no address)", provider: m.provider ?? null, status, dailyLimit: limit, warmup, checks }
  }

  // ---------------------------------------------------------------- DNS

  private resolver() {
    return new Resolver({ timeout: 4000, tries: 2 })
  }

  private async txt(name: string): Promise<string[] | null> {
    try {
      return (await this.resolver().resolveTxt(name)).map((parts) => parts.join(""))
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === "ENODATA" || code === "ENOTFOUND" || code === "NXDOMAIN") return []
      return null // couldn't look it up (timeout, no network)
    }
  }

  private async domain(domain: string, provider: string | null): Promise<Check[]> {
    const checks: Check[] = []

    // MX: the domain receives mail (replies come back; receivers distrust domains that can't).
    try {
      const mx = (await this.resolver().resolveMx(domain)).sort((a, b) => a.priority - b.priority)
      checks.push(
        mx.length
          ? { key: "mx", label: "MX (receives mail)", status: "ok", detail: mx.slice(0, 3).map((m) => m.exchange).join(", "), fix: null }
          : { key: "mx", label: "MX (receives mail)", status: "fail", detail: "No mail servers.", fix: "Add the MX records your email provider gives you." },
      )
    } catch (e) {
      const code = (e as { code?: string }).code
      checks.push(
        code === "ENODATA" || code === "ENOTFOUND"
          ? { key: "mx", label: "MX (receives mail)", status: "fail", detail: "No mail servers.", fix: "Add the MX records your email provider gives you." }
          : { key: "mx", label: "MX (receives mail)", status: "unknown", detail: "Couldn't look it up (DNS didn't answer).", fix: null },
      )
    }

    // SPF: exactly one record, ending in ~all or -all, including the provider's servers.
    const txt = await this.txt(domain)
    if (txt === null) checks.push({ key: "spf", label: "SPF (who may send)", status: "unknown", detail: "Couldn't look it up (DNS didn't answer).", fix: null })
    else {
      const spf = txt.filter((t) => /^v=spf1(\s|$)/i.test(t.trim()))
      if (!spf.length) checks.push({ key: "spf", label: "SPF (who may send)", status: "fail", detail: "No SPF record.", fix: `Add one TXT record on ${domain}: ${SPF_INCLUDE[provider ?? ""] ? `v=spf1 include:${SPF_INCLUDE[provider!].include} ~all` : "v=spf1 include:<your email provider> ~all"}.` })
      else if (spf.length > 1) checks.push({ key: "spf", label: "SPF (who may send)", status: "fail", detail: `${spf.length} SPF records: receivers treat that as no SPF at all.`, fix: "Merge them into one TXT record starting v=spf1." })
      else {
        const rec = spf[0].trim()
        const all = /([+~?-]?)all\s*$/i.exec(rec)?.[1] ?? null
        // redirect= hands the whole policy to another record (Gmail does this): its "all" applies, so no "all" here is fine.
        const redirect = /\bredirect=/i.test(rec)
        const lookups = (rec.match(/\b(include:|a(:|\s|$)|mx(:|\s|$)|ptr|exists:|redirect=)/gi) ?? []).length
        const want = provider ? SPF_INCLUDE[provider] : undefined
        const problems: string[] = []
        let status: CheckStatus = "ok"
        if ((all === null && !redirect) || all === "+" || all === "") {
          status = "fail"
          problems.push("It allows any server to send (ends in +all, or has no all).")
        } else if (all === "?") {
          status = "warn"
          problems.push("It ends in ?all, which tells receivers nothing.")
        }
        if (want && !rec.toLowerCase().includes(`include:${want.include}`)) {
          if (status === "ok") status = "warn"
          problems.push(`It doesn't include ${want.name} (include:${want.include}).`)
        }
        if (lookups > 10) {
          status = "fail"
          problems.push(`About ${lookups} DNS lookups: SPF allows 10, more makes it fail.`)
        } else if (lookups > 8) {
          if (status === "ok") status = "warn"
          problems.push(`${lookups} DNS lookups, close to the limit of 10.`)
        }
        checks.push({ key: "spf", label: "SPF (who may send)", status, detail: problems.length ? `${rec} · ${problems.join(" ")}` : rec, fix: status === "ok" ? null : "Fix the TXT record on the domain: one record, your provider included, ending in ~all (or -all)." })
      }
    }

    // DKIM: a public key at <selector>._domainkey.<domain>. The provider's own selectors first, then the usual ones.
    const selectors = [...new Set([...(SELECTORS[provider ?? ""] ?? []), ...COMMON_SELECTORS])]
    let found: string | null = null
    let unsure = false
    for (const sel of selectors) {
      const rec = await this.txt(`${sel}._domainkey.${domain}`)
      if (rec === null) {
        unsure = true
        continue
      }
      if (rec.some((t) => /(^|;)\s*p=[A-Za-z0-9+/]{20,}/.test(t) || /v=DKIM1/i.test(t))) {
        found = sel
        break
      }
    }
    checks.push(
      found
        ? { key: "dkim", label: "DKIM (emails are signed)", status: "ok", detail: `Key found at ${found}._domainkey.${domain}.`, fix: null }
        : {
            key: "dkim",
            label: "DKIM (emails are signed)",
            status: unsure ? "unknown" : "warn",
            detail: unsure ? "Couldn't look it up (DNS didn't answer)." : "No key at the usual names. It may use another name (selector).",
            fix: provider === "google" ? "Google Workspace admin → Apps → Gmail → Authenticate email: generate the key, add the TXT record, then Start authentication." : provider === "microsoft" ? "Microsoft 365 Defender → Email authentication → DKIM: add the two CNAME records, then enable signing." : "Turn on DKIM signing in your email provider and add the record it gives you.",
          },
    )

    // DMARC: required by Google and Yahoo for bulk senders; p=quarantine or reject is best, p=none is monitoring only.
    const dmarc = await this.txt(`_dmarc.${domain}`)
    if (dmarc === null) checks.push({ key: "dmarc", label: "DMARC (policy)", status: "unknown", detail: "Couldn't look it up (DNS didn't answer).", fix: null })
    else {
      const rec = dmarc.find((t) => /^v=DMARC1/i.test(t.trim()))
      if (!rec) checks.push({ key: "dmarc", label: "DMARC (policy)", status: "fail", detail: "No DMARC record.", fix: `Add a TXT record at _dmarc.${domain}: v=DMARC1; p=none; rua=mailto:dmarc@${domain} — then move to p=quarantine once the reports look clean.` })
      else {
        const p = /(?:^|;)\s*p=(\w+)/i.exec(rec)?.[1]?.toLowerCase() ?? null
        const rua = /rua=/i.test(rec)
        checks.push(
          p === "quarantine" || p === "reject"
            ? { key: "dmarc", label: "DMARC (policy)", status: "ok", detail: `${rec}${rua ? "" : " · no rua= (no reports)"}`, fix: null }
            : { key: "dmarc", label: "DMARC (policy)", status: "warn", detail: `${rec} · p=${p ?? "?"} only monitors.`, fix: "Once SPF and DKIM pass (see the reports from rua=), change p=none to p=quarantine." },
        )
      }
    }
    return checks
  }
}
