// The email content check: before an email goes, what in its words and HTML tends to send it to spam or to
// Gmail's Promotions tab. Rule-based and local: nothing leaves the CRM. A score out of 100 (each problem -20, each
// thing to improve -7) and, for every finding, what to change. It can't promise the inbox: reputation (warm-up,
// replies, bounces) and the domain's records (Settings → Outreach → Sending domain health) decide the rest.

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)

/**
 * Plain text → the email HTML lemlist sends: paragraphs on blank lines, <br> on single line breaks, everything else
 * escaped. Deliberately bare (no styles, tables, images or tracking pixels of its own): it reads as a personal email.
 */
export const toEmailHtml = (text: string) =>
  text
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("")

export type Finding = { level: "fail" | "warn"; what: string; fix: string }
export type EmailCheck = { name: string; score: number; findings: Finding[]; words: number; links: number; html: string }
export type ContentCheck = { score: number; emails: EmailCheck[]; findings: Finding[] }

// Words and phrases spam filters weigh against cold email (a short, conservative list: a hit is a warning, not a ban).
const SPAMMY = [
  "100% free", "act now", "apply now", "as seen on", "best price", "buy now", "call now", "cash bonus", "cheap", "click below", "click here",
  "congratulations", "dear friend", "double your", "earn money", "exclusive deal", "extra income", "free gift", "free trial", "get paid",
  "guarantee", "guaranteed", "incredible deal", "limited time", "lowest price", "make money", "no cost", "no obligation", "offer expires",
  "once in a lifetime", "order now", "risk-free", "risk free", "special promotion", "this isn't spam", "this is not spam", "urgent", "winner",
  "you have been selected", "100%", "$$$", "free",
]
const SHORTENERS = /\b(bit\.ly|tinyurl\.com|goo\.gl|t\.co|ow\.ly|is\.gd|buff\.ly|rebrand\.ly|cutt\.ly|shorturl\.at)\//i
const URL = /\bhttps?:\/\/[^\s<>()]+|\bwww\.[^\s<>()]+/gi
const EMOJI = /\p{Extended_Pictographic}/u
const OPT_OUT = /(unsubscribe|opt[ -]?out|not interested|not the right person|let me know if (this|it) is(n't| not)|stop (emailing|hearing)|no longer (wish|want)|reply ["“]?no["”]?)/i

const words = (t: string) => (t.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length

function checkOne(name: string, subject: string, body: string, first: boolean, booking: boolean): EmailCheck {
  const f: Finding[] = []
  const text = `${subject}\n${body}`
  const lower = text.toLowerCase()

  // Merge fields that didn't fill.
  if (/\{\{|⟦/.test(text)) f.push({ level: "fail", what: "A merge field didn't fill ({{…}} or ⟦…⟧ is still in the text).", fix: "Fill it on the brand, or give it a fallback in the template." })

  // Subject.
  const s = subject.trim()
  if (!s) f.push({ level: first ? "fail" : "warn", what: "No subject.", fix: first ? "Give the first email a short subject." : "Fine for a follow-up in the same thread; otherwise add one." })
  else {
    if (s.length > 60) f.push({ level: "warn", what: `The subject is ${s.length} characters.`, fix: "Keep it under about 50: short, plain subjects read as personal email." })
    if (first && /^(re|fw|fwd)\s*:/i.test(s)) f.push({ level: "fail", what: "The first email's subject starts with Re: or Fwd:.", fix: "Don't fake a thread: filters and people both punish it." })
    if (/[!?]{2,}|!/.test(s)) f.push({ level: "warn", what: "Exclamation marks in the subject.", fix: "Drop them." })
    if ((s.match(/\b[A-Z]{4,}\b/g) ?? []).length) f.push({ level: "warn", what: "A word in capitals in the subject.", fix: "Write it in normal case." })
    if (EMOJI.test(s)) f.push({ level: "warn", what: "An emoji in the subject.", fix: "Leave it out for cold email: it reads as marketing (Promotions)." })
  }

  // Length.
  const n = words(body)
  if (n < 25) f.push({ level: "warn", what: `Only ${n} words.`, fix: "Very short cold emails look automated; say who you are and why you are writing in 2–3 sentences." })
  else if (n > 200) f.push({ level: "warn", what: `${n} words.`, fix: "Aim for 50–125 words: long cold emails get fewer replies, and replies build the mailbox's reputation." })

  // Links.
  const links = body.match(URL) ?? []
  if (links.length > 2) f.push({ level: "fail", what: `${links.length} links.`, fix: "One link at most (none in the first email is best)." })
  // Booking emails exist to carry the booking link: one link is expected there.
  else if (links.length === 2 || (first && !booking && links.length === 1)) f.push({ level: "warn", what: `${links.length} link${links.length === 1 ? "" : "s"}${first ? " in the first email" : ""}.`, fix: first ? "The first email lands best with no link: ask a question instead." : "Keep it to one link." })
  if (SHORTENERS.test(body)) f.push({ level: "fail", what: "A shortened link (bit.ly or similar).", fix: "Use the full address: shorteners are a strong spam signal." })
  if (links.some((l) => /^http:\/\//i.test(l))) f.push({ level: "warn", what: "A link without https.", fix: "Use https." })

  // Words that trip filters.
  const hits = [...new Set(SPAMMY.filter((w) => (w === "free" || w === "100%" ? new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "iu").test(lower) : lower.includes(w))))]
  const shown = hits.filter((w) => !hits.some((o) => o !== w && o.includes(w)))
  if (shown.length) f.push({ level: shown.length > 2 ? "fail" : "warn", what: `Words spam filters dislike: ${shown.slice(0, 6).map((w) => `“${w}”`).join(", ")}.`, fix: "Say it plainly in other words." })

  // Shouting and punctuation.
  const caps = (body.match(/\b[A-Z]{4,}\b/g) ?? []).filter((w) => !/^(ATM|USA|USD|EUR|GBP|ASEAN|APAC|CEO|CFO|COO|CMO|FMCG|B2B|B2C|SaaS|HTTP|HTTPS)$/.test(w))
  if (caps.length > 1) f.push({ level: "warn", what: `Words in capitals: ${[...new Set(caps)].slice(0, 4).join(", ")}.`, fix: "Write them in normal case." })
  if ((body.match(/!/g) ?? []).length > 2) f.push({ level: "warn", what: "Several exclamation marks.", fix: "One at most." })
  if (/[$€£]\s?\d/.test(body) && /(discount|% off|save|price)/i.test(body)) f.push({ level: "warn", what: "Prices or discounts.", fix: "Leave pricing for the call: it reads as a sales offer (Promotions)." })
  if (EMOJI.test(body)) f.push({ level: "warn", what: "Emoji in the email.", fix: "Leave them out for cold email." })

  // HTML: the CRM writes it from plain text, so it is bare; flag anything pasted in that isn't.
  if (/<\s*(img|table|style|font|div|span|a)\b|style\s*=/i.test(body)) f.push({ level: "warn", what: "HTML or images pasted into the wording.", fix: "Write plain text: the CRM makes simple paragraphs. Images and styled HTML send email to Promotions." })

  const score = Math.max(0, 100 - f.reduce((p, x) => p + (x.level === "fail" ? 20 : 7), 0))
  return { name, score, findings: f, words: n, links: links.length, html: toEmailHtml(body) }
}

/**
 * Every email of a sequence, plus what applies to the sequence as a whole (an opt-out line). `booking`: the booking
 * emails go to someone who replied Interested, so the booking link is expected and no opt-out line is needed.
 */
export function checkContent(steps: { name: string; subject: string; body: string; channel?: string }[], opts: { booking?: boolean } = {}): ContentCheck {
  const booking = opts.booking === true
  // Emails are checked one by one; LinkedIn steps aren't emails (no subject, HTML or links rules): only a connection
  // request's note is checked, against LinkedIn's 200 characters.
  const mails = steps.filter((s) => (s.channel ?? "email") === "email")
  const emails = mails.map((s, i) => checkOne(s.name, s.subject, s.body, i === 0, booking))
  const findings: Finding[] = []
  for (const s of steps) if (s.channel === "linkedin_invite" && s.body.length > 200) findings.push({ level: "fail", what: `${s.name}: the note is ${s.body.length} characters.`, fix: "LinkedIn allows 200: shorten it." })
  if (!booking && mails.length && !mails.some((s) => OPT_OUT.test(s.body)))
    findings.push({ level: "warn", what: "No easy way to say no.", fix: "Add a line such as “If this isn't relevant, just let me know and I won't follow up.” It cuts spam complaints, and Google and Yahoo expect an easy opt-out." })
  const all = Math.round(emails.reduce((p, e) => p + e.score, 0) / Math.max(1, emails.length)) - findings.length * 7
  return { score: Math.max(0, Math.min(...emails.map((e) => e.score), all)), emails, findings }
}
