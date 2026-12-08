import { Injectable } from "@nestjs/common"

import { appConfig } from "../config"

// Clay's Public API (https://api.clay.com/public/v0), authenticated with the clay-api-key header.
// Used for: searches over Clay's people and company database (query mode), and routines (Clay-managed functions
// such as "Work Email" and "Find People at Company"), which run asynchronously: start a run, then poll its results.
// 429 waits for Retry-After; network errors and 5xx retry with back-off. The key is never logged or returned.

const BASE = "https://api.clay.com/public/v0"

export class ClayError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export type ClayAnswer<T> = { status: number; data: T }

@Injectable()
export class ClayClient {
  get configured() {
    return !!appConfig().clay.apiKey
  }

  /** The last 4 characters of the key, to show which one is in use. */
  keyHint() {
    const k = appConfig().clay.apiKey
    return k ? `…${k.slice(-4)}` : null
  }

  async call<T>(method: "GET" | "POST", path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<ClayAnswer<T>> {
    const key = appConfig().clay.apiKey
    if (!key) throw new ClayError(0, "Clay isn't connected: add CLAY_API_KEY to the backend .env and restart.")
    const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== "").map(([k, v]): [string, string] => [k, String(v)])).toString() : ""
    const url = `${BASE}${path}${qs ? `?${qs}` : ""}`
    for (let attempt = 1; ; attempt++) {
      let res: Response
      try {
        res = await fetch(url, {
          method,
          headers: { "clay-api-key": key, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(60_000),
        })
      } catch (e) {
        if (attempt < 4) {
          await sleep(500 * 2 ** attempt)
          continue
        }
        throw new ClayError(0, `Can't reach Clay: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (res.status === 429 && attempt < 6) {
        const wait = Number(res.headers.get("retry-after"))
        await sleep(Number.isFinite(wait) && wait > 0 ? Math.min(wait, 30) * 1000 : 2_000 * attempt)
        continue
      }
      if (res.status >= 500 && attempt < 4) {
        await sleep(1_000 * 2 ** attempt)
        continue
      }
      const text = await res.text()
      let data: unknown = text
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        /* plain text */
      }
      if (!res.ok) {
        const obj = (data && typeof data === "object" ? data : {}) as { error?: unknown; message?: unknown; detail?: unknown }
        const pick = [obj.message, obj.error, obj.detail].find((x) => typeof x === "string" && x) as string | undefined
        const nested = obj.error && typeof obj.error === "object" ? (obj.error as { message?: unknown }).message : undefined
        const message = pick || (typeof nested === "string" ? nested : "") || (typeof data === "string" && data) || `Clay answered ${res.status}`
        if (res.status === 401 || res.status === 403) throw new ClayError(res.status, `Clay refused the request (${res.status}): ${String(message).slice(0, 200)}. Check CLAY_API_KEY and your Clay plan.`)
        if (res.status === 402) throw new ClayError(402, "Clay has no credits left for this. Add credits or wait for the monthly reset.")
        throw new ClayError(res.status, String(message).slice(0, 300))
      }
      return { status: res.status, data: data as T }
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
