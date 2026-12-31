// Sends the live picture to the Atlas gateway as the task itself: the same door and the same pass the agent's own
// pictures use (POST /forge/task-media), marked as live so it replaces the last one and is never kept.

const SEND_TIMEOUT_MS = 4000
/** After this many refusals in a row (the pass ran out, the gateway is older than this) the task stops sending. */
const GIVE_UP_AFTER = 5
/** How often a file is offered while the gateway says "later". Its recording exists once, a live picture is replaced. */
const KEEP_TRIES = 4

/** "Later" is not "no": the gateway answers 503 with Retry-After while it cannot check the task, and 429 when busy. */
const later = (status: number) => status === 408 || status === 429 || status >= 500
/** How long it asked to be left alone, 1 to 15 seconds. */
const waitMs = (reply: Response) => Math.min(15, Math.max(1, Number(reply.headers.get('retry-after')) || 2)) * 1000

/** The gateway's address without a path, or null. Only http(s), never with a name and password in it. */
export function gatewayOrigin(raw = process.env.ATLAS_GATEWAY_URL): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : null
  } catch { return null }
}

export interface Sender {
  /** Resolves to whether the workspace wants its agents' tests recorded (the gateway says so with each picture). */
  live(jpeg: Buffer): Promise<{ record: boolean }>
  /** A file to keep with the task (a recording). True when the gateway took it. */
  keep(file: Buffer, type: string, caption: string, kind: string): Promise<boolean>
}

export function gatewaySender(origin: string, token: string, post: typeof fetch = fetch,
  pause: (ms: number) => Promise<unknown> = ms => new Promise(done => { setTimeout(done, ms).unref() })): Sender {
  let refused = 0
  let quietUntil = 0
  let record = false
  const send = async (body: Buffer, headers: Record<string, string>, timeoutMs: number, tries = 1): Promise<boolean> => {
    if (refused >= GIVE_UP_AFTER) return false
    try {
      const reply = await post(`${origin}/forge/task-media`, {
        method: 'POST', body: body as unknown as BodyInit, headers: { authorization: `Bearer ${token}`, ...headers }, signal: AbortSignal.timeout(timeoutMs),
      })
      await reply.arrayBuffer().catch(() => undefined)
      // A gateway that does not know live pictures yet would keep each one as a picture: stop at the first sign of it.
      if (headers['x-live'] && reply.status === 201) { refused = GIVE_UP_AFTER; return false }
      if (later(reply.status)) {
        const ms = waitMs(reply)
        quietUntil = Date.now() + ms
        if (tries <= 1) return false
        await pause(ms)
        return send(body, headers, timeoutMs, tries - 1)
      }
      refused = reply.ok ? 0 : refused + 1
      if (headers['x-live'] && reply.ok) record = reply.headers.get('x-record') === '1'
      return reply.ok
    } catch {
      // Unreachable is not refused: the next picture may get through.
      return false
    }
  }
  return {
    async live(jpeg) {
      if (Date.now() < quietUntil) return { record }
      return { record: await send(jpeg, { 'content-type': 'image/jpeg', 'x-live': '1' }, SEND_TIMEOUT_MS) && record }
    },
    keep: (file, type, caption, kind) => send(file, { 'content-type': type, 'x-caption': encodeURIComponent(caption), 'x-kind': kind }, 120_000, KEEP_TRIES),
  }
}
