import http from 'node:http'
import https from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'
import { jpegSize } from './record.js'
import type { CdpSession } from './cdp.js'

export type Demand = 'idle' | 'pictures' | 'motion'
export type Publish = (signal: AbortSignal, fail: () => void) => (jpeg: Buffer, captured: number) => void

// One outstanding read while idle. Only an explicitly unsupported route selects the old, unconditional watcher.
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
      if (!negotiated && [404, 405, 501].includes(reply.status)) {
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
    request.setTimeout(1000, fail)
    let writing = false
    let deadline: NodeJS.Timeout | undefined
    signal.addEventListener('abort', () => clearTimeout(deadline), { once: true })
    return (jpeg, captured) => {
      if (writing || signal.aborted) return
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

// Give a busy browser only a short trial. This measures delivery cadence, not the agent's actual test speed.
// Err on the side of still pictures for sparse paints too. No page code or resources cross the boundary.
export function cast(session: CdpSession, publish: Publish, signal: AbortSignal, fail: () => void): void {
  if (signal.aborted) { session.close(); return }
  let timeout = setTimeout(fail, 1000).unref()
  signal.addEventListener('abort', () => { clearTimeout(timeout); session.close() }, { once: true })
  const write = publish(signal, fail)
  // Ten intervals at 60 Hz take 167 ms. Allow about 4% jitter before yielding to the task.
  let start = 0
  let frames = 0
  let nextCapture = 0
  let pendingAcks = 0
  const next = () => {
    void session.once<Frame>('Page.screencastFrame').then(frame => {
      if (signal.aborted) return
      const captured = Math.round(frame.metadata.timestamp * 1000)
      const age = Date.now() - captured
      if (!Number.isSafeInteger(captured) || age < -100 || age > 250 || frame.data.length > 700000) return fail()
      const jpeg = Buffer.from(frame.data, 'base64')
      const size = jpegSize(jpeg)
      if (!size || !size.width || !size.height || size.width > 1920 || size.height > 1080 || jpeg.length > 512 * 1024) return fail()
      if (!start) start = captured
      else if (++frames >= 10) {
        if (captured - start > 174) return fail()
        start = captured
        frames = 0
      }
      clearTimeout(timeout)
      timeout = setTimeout(fail, 750).unref()
      if (captured >= nextCapture - 2) {
        write(jpeg, captured)
        nextCapture = Math.max(nextCapture + 1000 / 60, captured)
      }
      if (++pendingAcks > 4) return fail()
      next()
      return session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).then(() => { pendingAcks-- })
    }).catch(fail)
  }
  next()
  void session.send('Page.startScreencast', {
    format: 'jpeg', quality: 78, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1,
  }).catch(fail)
}
