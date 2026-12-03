// Pipelines are built from stage building blocks. The journey engine works on the six core types (journey.ts); a
// pipeline names them, orders custom steps between them, and says what happens when a lead enters each stage.
// The first three stages are fixed: Register → Target → Contacted (the gates decide Target; Target sends the
// sequence; the first email delivered is Contacted). Custom steps go after Contacted: an Interested reply moves the
// lead on to the stage after Contacted, whatever it is.

export const CORE_TYPES = ["register", "target", "contacted", "warm", "hot", "sql"] as const
export type CoreType = (typeof CORE_TYPES)[number]
export const STAGE_TYPES = [...CORE_TYPES, "custom"] as const
/** The fixed start of every pipeline, in this order. */
export const FIXED_START = ["register", "target", "contacted"] as const
export type StageType = (typeof STAGE_TYPES)[number]

export const STAGE_TYPE_LABELS: Record<StageType, string> = {
  register: "Register",
  target: "Target",
  contacted: "Contacted",
  warm: "Warm",
  hot: "Hot",
  sql: "SQL",
  custom: "Custom step",
}

/** What moves a lead INTO each core type, shown in the builder so people know what the building block does. */
export const STAGE_TYPE_HELP: Record<StageType, string> = {
  register: "Fixed, first. Brands imported or added. The gates recommend whether to pursue; Move to Target against that needs an override reason.",
  target: "Fixed, second. Moved here by a person (Move to Target). With \u201cSend the email sequence\u201d, the sequence goes to lemlist (the template matrix picks it by category, sub-category and lane, or the template named).",
  contacted: "Fixed, third. Moved here when lemlist delivers the first email. Interested reply: on to the next stage below. Not now: Nurture. Not interested: Disqualified. Unsubscribed or bounced: Suppressed.",
  warm: "Interested and ready for a call (or an inbound enquiry). With \u201cSend the booking link\u201d, the booking emails go out when the lead arrives here.",
  hot: "Moved here when the prospect books a call on the booking page.",
  sql: "Moved here by the caller after the qualifying call (Mark SQL). The end of the lead pipeline.",
  custom: "A step of your own, after Contacted (straight after it, an Interested reply brings the lead here). With a checklist or form, the lead moves on by itself when it's all done; otherwise a person clicks \u201cNext step\u201d. It can send its own email sequence through lemlist.",
}

/**
 * The email sequence through lemlist: on Target (the outreach) or on a custom step (its own campaign). On Target,
 * `noReply` says where a lead goes when the sequence ends with no reply (checked daily, `noReplyDays` after the last
 * email): stay at Contacted, Rested (eligible again after the rest), Nurture for `nurtureDays`, or Watch.
 */
export type EmailSequenceAction = { type: "email_sequence"; template: string; noReply?: NoReply; noReplyDays?: number; nurtureDays?: number }
export const NO_REPLY = ["stay", "rested", "nurture", "watch"] as const
export type NoReply = (typeof NO_REPLY)[number]
/**
 * Booking emails. `noBooking`: what happens when the last reminder gets no booking (after one more wait): stay at
 * Warm, or move to Nurture for `nurtureDays` (then back to Warm), optionally with a nurture email series
 * (`nurtureTemplate`: an outreach template id, or "none").
 */
export type BookingEmailsAction = { type: "booking_emails"; template: string; reminders: number; waitDays: number; noBooking?: "stay" | "nurture"; nurtureDays?: number; nurtureTemplate?: string }
export type ChecklistAction = { type: "checklist"; items: string[] }
export type FormAction = { type: "form"; formId: string }
export type StageAction = EmailSequenceAction | BookingEmailsAction | ChecklistAction | FormAction

export const ACTION_LABELS: Record<string, string> = {
  email_sequence: "Send the email sequence (lemlist)",
  booking_emails: "Send the booking link, with reminders (lemlist)",
  checklist: "Manual checklist",
  form: "Send a form or assessment (email with a personal link)",
}

/** Which stage types may carry each automated action (they need the lead at that point of the journey). */
export const ACTION_STAGES: Record<string, StageType[]> = {
  email_sequence: ["target", "custom"],
  booking_emails: ["warm"],
  checklist: [...STAGE_TYPES],
  form: ["target", "contacted", "warm", "hot", "custom"],
}

/** "r2w3" = 2 reminders, 3 days apart: one lemlist campaign per booking template version and rule. */
export const bookingVariant = (a: { reminders: number; waitDays: number }) => `r${a.reminders}w${a.waitDays}`
export const parseVariant = (v: string) => {
  const m = /^r(\d)w(\d{1,2})$/.exec(v)
  return m ? { reminders: Number(m[1]), waitDays: Number(m[2]) } : null
}

/** Cleans and checks one stage's actions. Throws a plain message when something is wrong. */
export function cleanActions(type: StageType, raw: unknown): StageAction[] {
  if (!Array.isArray(raw)) return []
  const out: StageAction[] = []
  const seen = new Set<string>()
  for (const a of raw as Record<string, unknown>[]) {
    const t = String(a?.type ?? "")
    if (!ACTION_STAGES[t]) throw new Error(`There's no action called ${t}.`)
    if (!ACTION_STAGES[t].includes(type)) throw new Error(`"${ACTION_LABELS[t]}" can only be on a ${ACTION_STAGES[t].map((x) => STAGE_TYPE_LABELS[x]).join(" or ")} stage.`)
    if (seen.has(t)) throw new Error(`"${ACTION_LABELS[t]}" is on this stage twice.`)
    seen.add(t)
    const template = typeof a.template === "string" && a.template.trim() ? a.template.trim() : "matrix"
    if (t === "form") {
      const formId = String(a.formId ?? "")
      if (!/^[0-9a-f-]{36}$/i.test(formId)) throw new Error("Pick the form to send.")
      out.push({ type: "form", formId })
    } else if (t === "email_sequence") {
      const noReply = (NO_REPLY as readonly string[]).includes(String(a.noReply)) ? (a.noReply as NoReply) : "stay"
      if (type !== "target" || noReply === "stay") out.push({ type: t, template })
      else {
        const noReplyDays = Number(a.noReplyDays ?? 5)
        if (!Number.isInteger(noReplyDays) || noReplyDays < 1 || noReplyDays > 30) throw new Error("Days to wait for a reply after the last email: 1 to 30.")
        if (noReply === "nurture") {
          const nurtureDays = Number(a.nurtureDays ?? 90)
          if (!Number.isInteger(nurtureDays) || nurtureDays < 7 || nurtureDays > 365) throw new Error("Days in Nurture: 7 to 365.")
          out.push({ type: t, template, noReply, noReplyDays, nurtureDays })
        } else out.push({ type: t, template, noReply, noReplyDays })
      }
    }
    else if (t === "booking_emails") {
      const reminders = Number(a.reminders ?? 1)
      const waitDays = Number(a.waitDays ?? 3)
      if (!Number.isInteger(reminders) || reminders < 0 || reminders > 2) throw new Error("Booking reminders: 0, 1 or 2.")
      if (!Number.isInteger(waitDays) || waitDays < 1 || waitDays > 14) throw new Error("Days between booking emails: 1 to 14.")
      const noBooking = a.noBooking === "nurture" ? "nurture" : "stay"
      if (noBooking === "nurture") {
        const nurtureDays = Number(a.nurtureDays ?? 90)
        if (!Number.isInteger(nurtureDays) || nurtureDays < 7 || nurtureDays > 365) throw new Error("Days in Nurture: 7 to 365.")
        const nurtureTemplate = typeof a.nurtureTemplate === "string" && a.nurtureTemplate.trim() ? a.nurtureTemplate.trim() : "none"
        out.push({ type: t, template, reminders, waitDays, noBooking, nurtureDays, nurtureTemplate })
      } else out.push({ type: t, template, reminders, waitDays, noBooking })
    } else {
      const items = (Array.isArray(a.items) ? a.items : []).map((x) => String(x ?? "").trim()).filter(Boolean)
      if (!items.length) throw new Error("A checklist needs at least one item.")
      if (items.length > 20) throw new Error("A checklist holds up to 20 items.")
      if (items.some((x) => x.length > 200)) throw new Error("Keep each checklist item under 200 characters.")
      if (new Set(items).size !== items.length) throw new Error("A checklist item is listed twice.")
      out.push({ type: "checklist", items })
    }
  }
  return out
}

/** Problems that stop a pipeline going live (an empty list = ready). Stages in position order. */
export function publishProblems(stages: { type: string; name: string }[]): string[] {
  const problems: string[] = []
  for (const t of CORE_TYPES) {
    const n = stages.filter((s) => s.type === t).length
    if (n === 0) problems.push(`Add a ${STAGE_TYPE_LABELS[t]} stage.`)
    if (n > 1) problems.push(`There are ${n} ${STAGE_TYPE_LABELS[t]} stages; keep one.`)
  }
  const cores = stages.filter((s) => s.type !== "custom").map((s) => s.type)
  if (!problems.length && cores.join() !== CORE_TYPES.join()) problems.push(`Put the stages in this order: ${CORE_TYPES.map((t) => STAGE_TYPE_LABELS[t]).join(", ")}.`)
  const iContacted = stages.findIndex((s) => s.type === "contacted")
  const early = iContacted < 0 ? [] : stages.slice(0, iContacted).filter((s) => s.type === "custom")
  if (early.length) problems.push(`The first three stages are fixed: Register, Target, Contacted. Move ${early.map((s) => `"${s.name}"`).join(", ")} below Contacted.`)
  const iSql = stages.findIndex((s) => s.type === "sql")
  stages.forEach((s, i) => {
    if (s.type === "custom" && iSql >= 0 && i > iSql) problems.push(`"${s.name}" is a custom step: put it before SQL.`)
  })
  const names = stages.map((s) => s.name.trim().toLowerCase())
  if (new Set(names).size !== names.length) problems.push("Two stages have the same name.")
  return problems
}
