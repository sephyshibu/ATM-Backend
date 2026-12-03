// Forms are lists of fields. A field can feed a CRM record (inbound forms: the brand, its organisation, the
// contact) and choices can carry points, which add up to the readiness score. Everything a visitor sends is checked
// here against the form as it was published.

export const FIELD_TYPES = ["text", "textarea", "email", "phone", "url", "number", "select", "multiselect", "checkbox"] as const
export type FieldType = (typeof FIELD_TYPES)[number]

export const MAPS = ["brandName", "website", "organisationName", "firstName", "lastName", "email", "phone", "jobTitle"] as const
export type MapKey = (typeof MAPS)[number]
export const MAP_LABELS: Record<MapKey, string> = {
  brandName: "Brand name",
  website: "Brand website",
  organisationName: "Company (organisation)",
  firstName: "Contact first name",
  lastName: "Contact last name",
  email: "Contact email",
  phone: "Contact phone",
  jobTitle: "Contact job title",
}

export type FormOption = { label: string; points?: number }
export type FormField = { key: string; label: string; type: FieldType; required: boolean; help?: string; maps?: MapKey | null; options?: FormOption[]; points?: number }

const KEY = /^[a-z][a-z0-9_]{0,39}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Cleans the builder's list of fields. Throws a plain message when something is wrong. */
export function cleanFields(raw: unknown): FormField[] {
  if (!Array.isArray(raw)) throw new Error("A form needs a list of fields.")
  if (raw.length > 40) throw new Error("A form holds up to 40 fields.")
  const out: FormField[] = []
  for (const [i, f] of (raw as Record<string, unknown>[]).entries()) {
    const label = String(f?.label ?? "").trim()
    if (!label) throw new Error(`Field ${i + 1}: give it a question or label.`)
    if (label.length > 200) throw new Error(`"${label.slice(0, 30)}…": keep the label under 200 characters.`)
    const type = String(f?.type ?? "") as FieldType
    if (!(FIELD_TYPES as readonly string[]).includes(type)) throw new Error(`"${label}": pick a field type.`)
    const key = String(f?.key ?? "").trim() || `q${i + 1}`
    if (!KEY.test(key)) throw new Error(`"${label}": the field key may use small letters, digits and _ only.`)
    if (out.some((x) => x.key === key)) throw new Error(`Two fields use the key "${key}".`)
    const maps = f?.maps ? (String(f.maps) as MapKey) : null
    if (maps && !(MAPS as readonly string[]).includes(maps)) throw new Error(`"${label}": that CRM field doesn't exist.`)
    if (maps && out.some((x) => x.maps === maps)) throw new Error(`Two fields fill "${MAP_LABELS[maps]}".`)
    if (maps === "email" && type !== "email") throw new Error(`"${label}" fills the contact email, so make it an Email field.`)
    const field: FormField = { key, label, type, required: !!f?.required, maps }
    const help = String(f?.help ?? "").trim()
    if (help) field.help = help.slice(0, 300)
    if (type === "select" || type === "multiselect") {
      const options = (Array.isArray(f?.options) ? f.options : []) as Record<string, unknown>[]
      const clean = options.map((o) => ({ label: String(o?.label ?? "").trim(), points: o?.points === undefined || o?.points === null || o?.points === "" ? undefined : Number(o.points) })).filter((o) => o.label)
      if (clean.length < 2) throw new Error(`"${label}": give at least two choices.`)
      if (clean.length > 30) throw new Error(`"${label}": up to 30 choices.`)
      if (new Set(clean.map((o) => o.label)).size !== clean.length) throw new Error(`"${label}": a choice is listed twice.`)
      if (clean.some((o) => o.points !== undefined && (!Number.isInteger(o.points) || o.points < -100 || o.points > 100))) throw new Error(`"${label}": points are whole numbers from -100 to 100.`)
      field.options = clean.map((o) => (o.points === undefined ? { label: o.label } : { label: o.label, points: o.points }))
    }
    if (type === "checkbox" && f?.points !== undefined && f?.points !== null && f?.points !== "") {
      const p = Number(f.points)
      if (!Number.isInteger(p) || p < -100 || p > 100) throw new Error(`"${label}": points are whole numbers from -100 to 100.`)
      field.points = p
    }
    out.push(field)
  }
  return out
}

/** Problems that stop a form going live. */
export function publishProblems(purpose: string, fields: FormField[]): string[] {
  const problems: string[] = []
  if (!fields.length) problems.push("Add at least one field.")
  if (purpose === "inbound") {
    const need: MapKey[] = ["email", "firstName"]
    for (const m of need) {
      const f = fields.find((x) => x.maps === m)
      if (!f) problems.push(`Add a field that fills "${MAP_LABELS[m]}".`)
      else if (!f.required) problems.push(`Make "${f.label}" required: an enquiry needs it.`)
    }
    if (!fields.some((x) => x.maps === "brandName" || x.maps === "organisationName")) problems.push(`Add a field that fills "${MAP_LABELS.brandName}" or "${MAP_LABELS.organisationName}".`)
  }
  return problems
}

/** Checks a visitor's answers against the fields; returns the clean answers and the score. */
export function checkAnswers(fields: FormField[], raw: unknown) {
  const given = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const answers: Record<string, string | string[] | boolean | number | null> = {}
  const errors: string[] = []
  let score = 0
  let maxScore = 0
  let scored = false
  for (const f of fields) {
    const v = given[f.key]
    const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) || (f.type === "checkbox" && v !== true)
    if (f.type === "select" || f.type === "multiselect") {
      const pts = (f.options ?? []).map((o) => o.points ?? 0)
      if ((f.options ?? []).some((o) => o.points !== undefined)) {
        scored = true
        maxScore += f.type === "select" ? Math.max(0, ...pts) : pts.filter((p) => p > 0).reduce((a, b) => a + b, 0)
      }
    }
    if (f.type === "checkbox" && f.points !== undefined) {
      scored = true
      maxScore += Math.max(0, f.points)
    }
    if (empty) {
      if (f.required) errors.push(`${f.label}: required.`)
      answers[f.key] = f.type === "checkbox" ? false : null
      continue
    }
    switch (f.type) {
      case "text":
      case "phone": {
        const s = String(v).trim()
        if (s.length > (f.type === "phone" ? 40 : 300)) errors.push(`${f.label}: too long.`)
        answers[f.key] = s
        break
      }
      case "textarea": {
        const s = String(v).trim()
        if (s.length > 5000) errors.push(`${f.label}: keep it under 5,000 characters.`)
        answers[f.key] = s
        break
      }
      case "email": {
        const s = String(v).trim().toLowerCase()
        if (!EMAIL.test(s) || s.length > 254) errors.push(`${f.label}: enter a valid email address.`)
        answers[f.key] = s
        break
      }
      case "url": {
        let s = String(v).trim()
        if (s && !/^https?:\/\//i.test(s)) s = `https://${s}`
        try {
          const u = new URL(s)
          if (!["http:", "https:"].includes(u.protocol) || !u.hostname.includes(".")) throw new Error()
        } catch {
          errors.push(`${f.label}: enter a web address.`)
        }
        answers[f.key] = s.slice(0, 500)
        break
      }
      case "number": {
        const n = Number(v)
        if (!Number.isFinite(n)) errors.push(`${f.label}: enter a number.`)
        answers[f.key] = n
        break
      }
      case "select": {
        const o = (f.options ?? []).find((x) => x.label === String(v))
        if (!o) errors.push(`${f.label}: pick one of the choices.`)
        else score += o.points ?? 0
        answers[f.key] = o?.label ?? null
        break
      }
      case "multiselect": {
        const list = Array.isArray(v) ? v.map(String) : [String(v)]
        const picked = (f.options ?? []).filter((o) => list.includes(o.label))
        if (picked.length !== new Set(list).size) errors.push(`${f.label}: pick from the choices.`)
        score += picked.reduce((a, o) => a + (o.points ?? 0), 0)
        answers[f.key] = picked.map((o) => o.label)
        break
      }
      case "checkbox":
        answers[f.key] = true
        score += f.points ?? 0
        break
    }
  }
  return { answers, errors, score: scored ? score : null, maxScore: scored ? maxScore : null }
}

/** The value a mapped field gave, as text. */
export function mapped(fields: FormField[], answers: Record<string, unknown>, key: MapKey) {
  const f = fields.find((x) => x.maps === key)
  const v = f ? answers[f.key] : null
  return typeof v === "string" && v.trim() ? v.trim() : null
}

/** Readable answers for a person: label → text. */
export function readable(fields: FormField[], answers: Record<string, unknown>) {
  return fields.map((f) => {
    const v = answers[f.key]
    const text = v === null || v === undefined || v === "" ? "" : Array.isArray(v) ? v.join(", ") : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v)
    return { key: f.key, label: f.label, value: text }
  })
}
