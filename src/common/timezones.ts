// A contact's time zone, for sending in their own working hours.
//
// Order: the time zone set on the contact by hand; else the one their country uses (ISO 3166 alpha-2); else the
// company time zone. Countries with several time zones get their main one and are marked a guess, so the review can
// say "set the contact's time zone for exact timing".

/** Countries with one time zone (or one that nearly everyone uses). */
const SINGLE: Record<string, string> = {
  AE: "Asia/Dubai", AF: "Asia/Kabul", AL: "Europe/Tirane", AM: "Asia/Yerevan", AO: "Africa/Luanda", AT: "Europe/Vienna",
  AZ: "Asia/Baku", BA: "Europe/Sarajevo", BD: "Asia/Dhaka", BE: "Europe/Brussels", BG: "Europe/Sofia", BH: "Asia/Bahrain",
  BN: "Asia/Brunei", BO: "America/La_Paz", BT: "Asia/Thimphu", BW: "Africa/Gaborone", BY: "Europe/Minsk", CH: "Europe/Zurich",
  CI: "Africa/Abidjan", CM: "Africa/Douala", CN: "Asia/Shanghai", CO: "America/Bogota", CR: "America/Costa_Rica",
  CY: "Asia/Nicosia", CZ: "Europe/Prague", DE: "Europe/Berlin", DK: "Europe/Copenhagen", DO: "America/Santo_Domingo",
  DZ: "Africa/Algiers", EC: "America/Guayaquil", EE: "Europe/Tallinn", EG: "Africa/Cairo", ES: "Europe/Madrid",
  ET: "Africa/Addis_Ababa", FI: "Europe/Helsinki", FJ: "Pacific/Fiji", FR: "Europe/Paris", GB: "Europe/London",
  GE: "Asia/Tbilisi", GH: "Africa/Accra", GR: "Europe/Athens", GT: "America/Guatemala", HK: "Asia/Hong_Kong",
  HN: "America/Tegucigalpa", HR: "Europe/Zagreb", HU: "Europe/Budapest", IE: "Europe/Dublin", IL: "Asia/Jerusalem",
  IN: "Asia/Kolkata", IQ: "Asia/Baghdad", IR: "Asia/Tehran", IS: "Atlantic/Reykjavik", IT: "Europe/Rome",
  JM: "America/Jamaica", JO: "Asia/Amman", JP: "Asia/Tokyo", KE: "Africa/Nairobi", KG: "Asia/Bishkek",
  KH: "Asia/Phnom_Penh", KR: "Asia/Seoul", KW: "Asia/Kuwait", LA: "Asia/Vientiane", LB: "Asia/Beirut", LK: "Asia/Colombo",
  LT: "Europe/Vilnius", LU: "Europe/Luxembourg", LV: "Europe/Riga", MA: "Africa/Casablanca", MD: "Europe/Chisinau",
  ME: "Europe/Podgorica", MK: "Europe/Skopje", MM: "Asia/Yangon", MO: "Asia/Macau", MT: "Europe/Malta",
  MU: "Indian/Mauritius", MV: "Indian/Maldives", MY: "Asia/Kuala_Lumpur", MZ: "Africa/Maputo", NA: "Africa/Windhoek",
  NG: "Africa/Lagos", NL: "Europe/Amsterdam", NO: "Europe/Oslo", NP: "Asia/Kathmandu", NZ: "Pacific/Auckland",
  OM: "Asia/Muscat", PA: "America/Panama", PE: "America/Lima", PH: "Asia/Manila", PK: "Asia/Karachi", PL: "Europe/Warsaw",
  PR: "America/Puerto_Rico", PT: "Europe/Lisbon", PY: "America/Asuncion", QA: "Asia/Qatar", RO: "Europe/Bucharest",
  RS: "Europe/Belgrade", RW: "Africa/Kigali", SA: "Asia/Riyadh", SE: "Europe/Stockholm", SG: "Asia/Singapore",
  SI: "Europe/Ljubljana", SK: "Europe/Bratislava", SN: "Africa/Dakar", SV: "America/El_Salvador", TH: "Asia/Bangkok",
  TJ: "Asia/Dushanbe", TN: "Africa/Tunis", TR: "Europe/Istanbul", TT: "America/Port_of_Spain", TW: "Asia/Taipei",
  TZ: "Africa/Dar_es_Salaam", UA: "Europe/Kyiv", UG: "Africa/Kampala", UY: "America/Montevideo", UZ: "Asia/Tashkent",
  VE: "America/Caracas", VN: "Asia/Ho_Chi_Minh", ZA: "Africa/Johannesburg", ZM: "Africa/Lusaka", ZW: "Africa/Harare",
  AR: "America/Argentina/Buenos_Aires", CL: "America/Santiago",
}

/** Countries with several time zones: the main one, as a guess. */
const MULTI: Record<string, string> = {
  US: "America/New_York", CA: "America/Toronto", AU: "Australia/Sydney", BR: "America/Sao_Paulo", RU: "Europe/Moscow",
  MX: "America/Mexico_City", ID: "Asia/Jakarta", KZ: "Asia/Almaty", MN: "Asia/Ulaanbaatar", CD: "Africa/Kinshasa",
  PG: "Pacific/Port_Moresby", KI: "Pacific/Tarawa", FM: "Pacific/Pohnpei",
}

/** Whether a name is an IANA time zone this server knows. */
export function validZone(tz: string | null | undefined): tz is string {
  if (!tz) return false
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

export type ContactZone = {
  tz: string
  /** contact: set on the contact; country: from their country; company: no country (the company's). */
  source: "contact" | "country" | "company"
  /** The country has several time zones and its main one was used. */
  guess: boolean
}

export function zoneFor(person: { timezone?: string | null; country?: string | null } | null | undefined, companyTz: string): ContactZone {
  if (person && validZone(person.timezone)) return { tz: person.timezone, source: "contact", guess: false }
  const c = (person?.country ?? "").toUpperCase()
  if (SINGLE[c]) return { tz: SINGLE[c], source: "country", guess: false }
  if (MULTI[c]) return { tz: MULTI[c], source: "country", guess: true }
  return { tz: companyTz, source: "company", guess: false }
}

/** "09:00" on a day in one time zone, shown in another ("06:30"), with the day if it differs. */
export function clockIn(at: Date, tz: string) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ""
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` }
}
