import http from 'node:http'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { jpegSize } from './record.js'
import type { CdpSession } from './cdp.js'

export type Demand = 'idle' | 'pictures' | 'motion'
export type Publish = (signal: AbortSignal, fail: () => void) => (jpeg: Buffer, captured: number) => boolean | void

// One outstanding read while idle. A gateway that never opened the channel selects the old, unconditional watcher.
// Active demand expires even if the connection silently stalls.
export async function followDemand(origin: string, token: string, signal: AbortSignal,
  change: (mode: Demand) => void): Promise<void> {
  let negotiated = false
  while (!signal.aborted) {
    const connection = new AbortController()
    let expiry: NodeJS.Timeout | undefined
    const expire = () => connection.abort()
    try {
      expiry = setTimeout(expire, 5000).unref()
      const reply = await fetch(origin + '/forge/task-media/demand', {
        headers: { authorization: 'Bearer ' + token }, redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([signal, connection.signal]),
      })
      clearTimeout(expiry)
      // A gateway without this route may refuse the pass before it ever looks for the route. Pictures check the pass themselves.
      if (!negotiated && [401, 403, 404, 405, 501].includes(reply.status)) {
        if (!signal.aborted) change('pictures')
        return
      }
      if (reply.status === 401 || reply.status === 403) return
      if (reply.status !== 200 || reply.headers.get('content-type') !== 'application/octet-stream' || !reply.body) {
        throw new Error('No demand channel')
      }
      negotiated = true
      const reader = reply.body.getReader()
      for (;;) {
        const { done, value: chunk } = await reader.read()
        if (done || chunk.some(byte => byte < 48 || byte > 50)) break
        if (signal.aborted || connection.signal.aborted) break
        const mode = chunk[chunk.length - 1]
        clearTimeout(expiry)
        change(mode === 50 ? 'motion' : mode === 49 ? 'pictures' : 'idle')
        if (mode !== 48) expiry = setTimeout(expire, 3000).unref()
      }
    } catch { /* disconnect or expired lease */ } finally {
      clearTimeout(expiry)
      connection.abort()
    }
    change('idle')
    await delay(2000, undefined, { signal, ref: false }).catch(() => {})
  }
}

// One bounded upload. A blocked write ends the trial instead of building a queue of old pictures.
export function gatewayStream(origin: string, token: string): Publish {
  return (signal, fail) => {
    const client = origin.startsWith('https:') ? https : http
    const request = client.request(origin + '/forge/task-media/motion', {
      method: 'POST', signal, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' },
    })
    request.on('error', fail).on('close', fail).on('response', res => { res.resume(); fail() })
    // Silence between paints is normal. Bound connection setup and each write separately.
    const connecting = setTimeout(fail, 1000).unref()
    request.on('socket', socket => {
      if (socket.connecting) socket.once('connect', () => clearTimeout(connecting))
      else clearTimeout(connecting)
    })
    let writing = false
    let deadline: NodeJS.Timeout | undefined
    signal.addEventListener('abort', () => { clearTimeout(connecting); clearTimeout(deadline) }, { once: true })
    return (jpeg, captured) => {
      if (writing || signal.aborted) return false
      const header = Buffer.alloc(12)
      header.writeUInt32BE(jpeg.length)
      header.writeBigUInt64BE(BigInt(captured), 4)
      writing = true
      deadline = setTimeout(fail, 500).unref()
      request.write(Buffer.concat([header, jpeg]), () => { clearTimeout(deadline); writing = false })
    }
  }
}

interface Frame { data: string; metadata: { timestamp: number }; sessionId: number }

const levels = [
  { maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 },
  { maxWidth: 1920, maxHeight: 1080, everyNthFrame: 2 },
  { maxWidth: 1280, maxHeight: 720, everyNthFrame: 2 },
  { maxWidth: 1280, maxHeight: 720, everyNthFrame: 4 },
  { maxWidth: 1280, maxHeight: 720, everyNthFrame: 1 },
]

// Estimate time per source paint during motion only. A quiet page supplies no evidence of load.
export class Pace {
  level = 0
  private last?: number
  private elapsed = 0
  private count = 0
  private busy = 0
  private good = 0

  get resting() { return this.level === levels.length - 1 }

  sample(time: number, busy: boolean): boolean {
    if (this.resting) {
      this.good = busy ? 0 : this.good + 1
      // Probe periodically even if single-frame latency stays high.
      if (this.good >= 5 || ++this.count >= 30) {
        this.level--
        this.good = this.count = 0
      }
      return true
    }
    const gap = time - (this.last ?? time)
    this.last = time
    const stride = levels[this.level].everyNthFrame
    if (gap <= 0 || gap > 250 * stride) {
      this.elapsed = this.count = this.busy = this.good = 0
      return false
    }
    this.elapsed += gap
    if (busy) this.busy++
    if (++this.count < 8) return false
    const mean = this.elapsed / this.count / stride
    const previous = this.level
    if ((mean > 1250 / 60 && mean < 50) || this.busy >= this.count / 4) {
      this.level = Math.min(this.level + 1, levels.length - 1)
      this.good = 0
    } else if (mean < 19 && this.busy === 0 && this.level) {
      if (++this.good >= 3) { this.level--; this.good = 0 }
    } else this.good = 0
    this.elapsed = this.count = this.busy = 0
    if (previous === this.level) return false
    this.last = undefined
    return true
  }
}

export function cast(session: CdpSession, publish: Publish, signal: AbortSignal, fail: () => void): void {
  if (signal.aborted) { session.close(); return }
  const pace = new Pace()
  const write = publish(signal, fail)
  let nextCapture = 0
  let pendingAcks = 0
  let changing = false
  // Keep quiet CDP sockets alive without requesting another paint. Bound unanswered commands.
  let deadline: NodeJS.Timeout
  const send = async (method: string, params?: Record<string, unknown>) => {
    const timeout = setTimeout(fail, 1000).unref()
    try { await session.send(method, params) } finally { clearTimeout(timeout) }
  }
  const ping = () => {
    void send('Browser.getVersion').then(healthy).catch(fail)
  }
  const healthy = () => {
    if (signal.aborted || changing || pendingAcks) return
    clearTimeout(deadline)
    deadline = setTimeout(ping, 750).unref()
  }
  signal.addEventListener('abort', () => { clearTimeout(deadline); session.close() }, { once: true })

  const start = async () => {
    changing = true
    await send('Page.startScreencast', { format: 'jpeg', quality: 78, ...levels[pace.level] })
    changing = false
    healthy()
  }
  const next = () => {
    void session.once<Frame>('Page.screencastFrame').then(async frame => {
      if (signal.aborted) return
      const captured = Math.round(frame.metadata.timestamp * 1000)
      const age = Date.now() - captured
      if (!Number.isSafeInteger(captured) || age < -100 || age > 250 || frame.data.length > 700000) return fail()
      const jpeg = Buffer.from(frame.data, 'base64')
      const size = jpegSize(jpeg)
      if (!size || !size.width || !size.height || size.width > 1920 || size.height > 1080 || jpeg.length > 512 * 1024) return fail()
      let busy = age > 100
      if (captured >= nextCapture - 2) {
        busy = write(jpeg, captured) === false || busy
        nextCapture = Math.max(nextCapture + 1000 / 60, captured)
      }
      if (++pendingAcks > 4) return fail()
      next()
      const adjust = !changing && pace.sample(captured, busy || (pace.resting && age > 25))
      if (adjust) changing = true
      await send('Page.screencastFrameAck', { sessionId: frame.sessionId })
      pendingAcks--
      healthy()
      if (adjust && !signal.aborted) {
        await send('Page.stopScreencast')
        if (pace.resting) await delay(300, undefined, { signal, ref: false })
        if (!signal.aborted) await start()
      }
    }).catch(fail)
  }
  next()
  void start().catch(fail)
}
