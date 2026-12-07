import { Injectable, Logger } from "@nestjs/common"

import { appConfig } from "../config"

// lemlist's REST API (https://api.lemlist.com/api), Basic auth with an empty login and the API key as password.
// Every call goes through one queue that keeps to lemlist's limit (20 requests per 2 seconds per key): at most
// 18 calls in any rolling 2 seconds, and a 429 waits for Retry-After. Network errors and 5xx retry with back-off.
// The key is never logged or returned.

const BASE = "https://api.lemlist.com/api"
const WINDOW_MS = 2_000
const MAX_IN_WINDOW = 18

export class LemlistError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

@Injectable()
export class LemlistClient {
  private readonly log = new Logger("lemlist")
  private sent: number[] = []
  private chain: Promise<unknown> = Promise.resolve()

  get configured() {
    return !!appConfig().lemlist.apiKey
  }

  /** The last 4 characters of the key, to show which one is in use. */
  keyHint() {
    const k = appConfig().lemlist.apiKey
    return k ? `…${k.slice(-4)}` : null
  }

  /** Waits for a free place in the rolling 2-second window. Calls run one after another. */
  private slot(): Promise<void> {
    const next = this.chain.then(async () => {
      for (;;) {
        const now = Date.now()
        this.sent = this.sent.filter((t) => now - t < WINDOW_MS)
        if (this.sent.length < MAX_IN_WINDOW) {
          this.sent.push(now)
          return
        }
        await sleep(WINDOW_MS - (now - this.sent[0]) + 20)
      }
    })
    this.chain = next.catch(() => undefined)
    return next
  }

  async call<T>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown, query?: Record<string, string | boolean | undefined>): Promise<T> {
    const key = appConfig().lemlist.apiKey
    if (!key) throw new LemlistError(0, "lemlist isn't connected: add LEMLIST_API_KEY to the backend .env.")
    const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]): [string, string] => [k, String(v)])).toString() : ""
    const url = `${BASE}${path}${qs ? `?${qs}` : ""}`
    for (let attempt = 1; ; attempt++) {
      await this.slot()
      let res: Response
      try {
        res = await fetch(url, {
          method,
          headers: { Authorization: `Basic ${Buffer.from(`:${key}`).toString("base64")}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(30_000),
        })
      } catch (e) {
        if (attempt < 4) {
          await sleep(500 * 2 ** attempt)
          continue
        }
        throw new LemlistError(0, `Can't reach lemlist: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (res.status === 429 && attempt < 6) {
        const wait = Number(res.headers.get("retry-after"))
        await sleep(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 2_000)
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
        const obj = (data && typeof data === "object" ? data : {}) as { error?: string; message?: string; code?: string }
        const message = obj.error || obj.message || (typeof data === "string" && data) || `lemlist answered ${res.status}`
        if (res.status === 401) throw new LemlistError(401, "lemlist refused the API key (401). Check LEMLIST_API_KEY.")
        throw new LemlistError(res.status, String(message).slice(0, 300), obj.code)
      }
      return data as T
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
