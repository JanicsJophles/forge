import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import type { Socket } from 'node:net'

// The few lines of the Chrome DevTools Protocol the live view needs, over a WebSocket written out here so the runner
// needs no new package and works on Node 20. Only ever to 127.0.0.1. Everything has a deadline and a size limit: a
// browser that stops answering costs one timer, never a growing buffer.

const LOOPBACK = '127.0.0.1'

export interface PageTarget { id: string; type: string; url: string; title: string; webSocketDebuggerUrl?: string }

/** GET a small JSON document from the browser's own HTTP endpoint. */
export function getJson<T>(port: number, path: string, timeoutMs: number, maxBytes = 512 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ host: LOOPBACK, port, path, method: 'GET', timeout: timeoutMs, agent: false }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) { req.destroy(new Error('answer too large')); return }
        chunks.push(chunk)
      })
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T) } catch (err) { reject(err as Error) }
      })
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end()
  })
}

export interface CdpSession {
  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
  /** The next event with this name. */
  once<T = unknown>(event: string): Promise<T>
  close(): void
}

/** One text frame from client to server: masked, as the protocol demands of clients. */
function frame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = randomBytes(4)
  const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length])
    : payload.length < 65536 ? Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff])
      : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 0x80 | 127; b.writeUInt32BE(0, 2); b.writeUInt32BE(payload.length, 6); return b })()
  const masked = Buffer.alloc(payload.length)
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3]
  return Buffer.concat([head, mask, masked])
}

/**
 * Opens a DevTools session on `path` (a page's `/devtools/page/<id>`). `maxBytes` bounds one message, and so the
 * memory a picture can take; a larger one ends the session.
 */
export function openSession(port: number, path: string, timeoutMs: number, maxBytes: number): Promise<CdpSession> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: LOOPBACK, port, path, agent: false, timeout: timeoutMs,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') },
    })
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.on('response', res => { res.resume(); reject(new Error(`no upgrade (${res.statusCode})`)) })
    req.on('upgrade', (_res, socket: Socket, first: Buffer) => {
      let nextId = 1
      let closed = false
      const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
      const listeners = new Map<string, ((v: any) => void)[]>()
      let buffered = first.length ? [first] : []
      let bufferedBytes = first.length
      let message: Buffer[] = []
      let messageBytes = 0

      const fail = (err: Error) => {
        if (closed) return
        closed = true
        socket.destroy()
        for (const w of waiting.values()) w.reject(err)
        waiting.clear()
        listeners.clear()
      }
      const deliver = (text: string) => {
        let msg: any
        try { msg = JSON.parse(text) } catch { return }
        if (typeof msg.id === 'number') {
          const w = waiting.get(msg.id)
          waiting.delete(msg.id)
          if (msg.error) w?.reject(new Error(String(msg.error.message ?? 'protocol error')))
          else w?.resolve(msg.result)
        } else if (typeof msg.method === 'string') {
          const list = listeners.get(msg.method)
          listeners.delete(msg.method)
          for (const l of list ?? []) l(msg.params)
        }
      }
      const drain = () => {
        let data = buffered.length === 1 ? buffered[0] : Buffer.concat(buffered)
        for (;;) {
          if (data.length < 2) break
          const fin = (data[0] & 0x80) !== 0
          const opcode = data[0] & 0x0f
          let length = data[1] & 0x7f
          let offset = 2
          if (length === 126) { if (data.length < 4) break; length = data.readUInt16BE(2); offset = 4 }
          else if (length === 127) {
            if (data.length < 10) break
            if (data.readUInt32BE(2) !== 0) { fail(new Error('message too large')); return }
            length = data.readUInt32BE(6); offset = 10
          }
          if (messageBytes + length > maxBytes) { fail(new Error('message too large')); return }
          if (data.length < offset + length) break
          const payload = data.subarray(offset, offset + length)
          data = data.subarray(offset + length)
          if (opcode === 0x8) { fail(new Error('closed by the browser')); return }
          if (opcode === 0x9) { continue } // a ping: sessions here live a second or two, the browser will not miss the pong
          if (opcode === 0xa) continue
          message.push(payload)
          messageBytes += length
          if (fin) {
            const text = (message.length === 1 ? message[0] : Buffer.concat(message)).toString('utf8')
            message = []
            messageBytes = 0
            deliver(text)
            if (closed) return
          }
        }
        buffered = data.length ? [Buffer.from(data)] : []
        bufferedBytes = data.length
      }
      socket.on('data', (chunk: Buffer) => {
        if (closed) return
        buffered.push(chunk)
        bufferedBytes += chunk.length
        if (bufferedBytes > maxBytes + 64) { fail(new Error('message too large')); return }
        drain()
      })
      socket.on('error', err => fail(err))
      socket.on('close', () => fail(new Error('closed')))
      socket.setTimeout(timeoutMs, () => fail(new Error('timed out')))

      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            if (closed) { rej(new Error('closed')); return }
            const id = nextId++
            waiting.set(id, { resolve: res, reject: rej })
            socket.write(frame(JSON.stringify({ id, method, params })))
          })
        },
        once(event) {
          return new Promise(res => {
            const list = listeners.get(event) ?? []
            list.push(res)
            listeners.set(event, list)
          })
        },
        close() { fail(new Error('closed')) },
      })
      if (first.length) drain()
    })
    req.end()
  })
}
