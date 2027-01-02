import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { listProcesses, processTree, type Proc } from '../agent/proctree.js'
import { cast, type Publish } from './stream.js'
import { getJson, openSession, type PageTarget } from './cdp.js'

// The live view: every few seconds, find a Chromium the agent's own process tree is running, ask it for a small
// JPEG of the page it shows, and hand that on. The agent does nothing for it and knows nothing of it.
//
// Rules it keeps:
//   - Only browsers that descend from this task's agent process. Another task's browser is never looked at.
//   - Only 127.0.0.1, only a port the browser already listens on. Nothing here starts, steers or changes a browser:
//     the page is asked for a picture and for nothing else, and no script runs in it.
//   - One picture at a time, each at most MAX_FRAME_BYTES, every step under a deadline. A tick that is still busy
//     when the next is due is not joined by a second.
//   - Any failure is "no picture this time". Nothing is thrown at the task and nothing goes to its log.

export const MAX_FRAME_BYTES = 300 * 1024
const STEP_TIMEOUT_MS = 2500
const WIDTH = 1024
const HEIGHT = 768
const QUALITY = 55

export interface Browser {
  pid: number
  /** The port its DevTools listen on, when its command line says so. 0: it picked one and wrote it to its profile. */
  port: number
  profile: string
}

/** The command lines of these processes, as argument lists where the system keeps them apart (Linux). */
export function commandLines(pids: number[], procRoot = '/proc'): Map<number, string[]> {
  const lines = new Map<number, string[]>()
  if (!pids.length) return lines
  let fromProc = false
  for (const pid of pids) {
    try {
      const raw = readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8')
      fromProc = true
      if (raw) lines.set(pid, raw.split('\0').filter(Boolean))
    } catch { /* gone, or no /proc here */ }
  }
  if (fromProc) return lines
  try {
    const out = execFileSync('ps', ['-ww', '-o', 'pid=,args=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 5000 })
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line)
      // Without /proc the arguments come as one line; a path with a space in it is cut short, which only loses a picture.
      if (m) lines.set(Number(m[1]), m[2].split(/\s+/))
    }
  } catch { /* no picture */ }
  return lines
}

/** The browser itself, not one of its helpers, and only when it was started with remote debugging. */
export function asBrowser(pid: number, args: string[]): Browser | null {
  if (args.some(a => a.startsWith('--type='))) return null
  const portArg = args.find(a => a.startsWith('--remote-debugging-port='))
  if (!portArg) return null
  const port = Number(portArg.slice('--remote-debugging-port='.length))
  const profile = args.find(a => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? ''
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (port === 0 && !profile)) return null
  return { pid, port, profile }
}

/** The port a browser started with port 0 chose: the first line of DevToolsActivePort in its profile folder. */
export function chosenPort(browser: Browser): number | null {
  if (browser.port > 0) return browser.port
  try {
    const port = Number(readFileSync(path.join(browser.profile, 'DevToolsActivePort'), 'utf8').split('\n')[0])
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null
  } catch { return null }
}

const sleep = (ms: number) => new Promise<null>(resolve => setTimeout(() => resolve(null), ms).unref())

/** A page worth showing: a real one, not the blank tab a browser starts with or one of its own pages. */
function showable(target: PageTarget): boolean {
  return target.type === 'page' && !!target.webSocketDebuggerUrl && /^(?:https?|file):/.test(target.url)
}

async function pageSession(port: number) {
  const targets = await getJson<PageTarget[]>(port, '/json/list', STEP_TIMEOUT_MS)
  const page = Array.isArray(targets) ? targets.find(showable) : undefined
  if (!page) return null
  // Only the path is taken from what the browser says; the address stays 127.0.0.1.
  return openSession(port, new URL(page.webSocketDebuggerUrl as string).pathname, STEP_TIMEOUT_MS, 4 * MAX_FRAME_BYTES)
}

/**
 * One small JPEG of the first real page of the browser on `port`, or null. The screencast is asked for a single
 * frame because it scales in the browser (no large picture is ever made); a page that paints nothing new in time
 * is asked for a plain screenshot instead.
 */
export async function capture(port: number): Promise<Buffer | null> {
  const session = await pageSession(port)
  if (!session) return null
  try {
    const frame = session.once<{ data: string; sessionId: number }>('Page.screencastFrame')
    await session.send('Page.startScreencast', { format: 'jpeg', quality: QUALITY, maxWidth: WIDTH, maxHeight: HEIGHT, everyNthFrame: 1 })
    const got = await Promise.race([frame, sleep(1200)])
    if (got) await session.send('Page.screencastFrameAck', { sessionId: got.sessionId }).catch(() => undefined)
    await session.send('Page.stopScreencast').catch(() => undefined)
    let data = got?.data
    if (!data) data = (await session.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: QUALITY, optimizeForSpeed: true })).data
    if (typeof data !== 'string' || data.length > MAX_FRAME_BYTES * 1.4) return null
    const jpeg = Buffer.from(data, 'base64')
    return jpeg.length > 3 && jpeg.length <= MAX_FRAME_BYTES && jpeg[0] === 0xff && jpeg[1] === 0xd8 ? jpeg : null
  } finally {
    session.close()
  }
}

export interface WatchOptions {
  /** The agent's process: only browsers under it are looked at. */
  rootPid: number
  intervalMs?: number
  motion?: { publish: Publish; fallback: () => void }
  /** Each picture, in order. A rejection only skips that picture. */
  onFrame: (jpeg: Buffer) => void | Promise<void>
  /** Called when a browser that was being shown is gone. */
  onGone?: () => void
  /** Why a tick had no picture, for finding out what is wrong on a machine (FORGE_LIVE_DEBUG). */
  onMiss?: (why: string) => void
  /** For tests. */
  processes?: () => Proc[]
  lines?: (pids: number[]) => Map<number, string[]>
  take?: (port: number) => Promise<Buffer | null>
}

export class BrowserWatch {
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly controller = new AbortController()
  private busy = false
  private stopped = false
  /** What each process turned out to be, so a command line is read once per process, not once per tick. */
  private readonly known = new Map<string, Browser | null>()
  /** Processes that did not look like a browser the first time they were seen. */
  private readonly unsure = new Set<string>()
  private current: Browser | null = null
  frames = 0

  constructor(private readonly options: WatchOptions) {}

  start(): void {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => { void this.tick() }, this.options.intervalMs ?? 2000)
    this.timer.unref()
  }

  stop(): void {
    this.stopped = true
    this.controller.abort()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** The agent's browsers right now, the one already being shown first. */
  private browsers(): Browser[] {
    const tree = processTree(this.options.rootPid, (this.options.processes ?? listProcesses)())
    const keys = new Set(tree.map(p => `${p.pid}|${p.start}`))
    for (const key of this.known.keys()) if (!keys.has(key)) this.known.delete(key)
    for (const key of this.unsure) if (!keys.has(key)) this.unsure.delete(key)
    const fresh = tree.filter(p => !this.known.has(`${p.pid}|${p.start}`))
    const lines = fresh.length ? (this.options.lines ?? commandLines)(fresh.map(p => p.pid)) : new Map<number, string[]>()
    for (const p of fresh) {
      const key = `${p.pid}|${p.start}`
      const args = lines.get(p.pid)
      // A process seen in the instant before it becomes its program has no arguments yet, or still has its
      // parent's (same process id, same start time). So "not a browser" is only believed the second time.
      if (!args) continue
      const browser = asBrowser(p.pid, args)
      if (browser || this.unsure.has(key)) { this.known.set(key, browser); this.unsure.delete(key) } else this.unsure.add(key)
    }
    const found = [...this.known.values()].filter((b): b is Browser => b !== null)
    const at = found.findIndex(b => b.pid === this.current?.pid)
    if (at > 0) found.unshift(...found.splice(at, 1))
    return found
  }

  async tick(): Promise<void> {
    if (this.busy || this.stopped) return
    this.busy = true
    try {
      let shown: Browser | null = null
      const browsers = this.browsers().slice(0, 4)
      const motion = this.options.motion
      if (motion && this.current) {
        // Object identity includes the process start time through the cache key.
        if (!browsers.includes(this.current)) motion.fallback()
        return
      }
      const miss = this.options.onMiss
      if (!browsers.length) miss?.('no browser under the agent')
      for (const browser of browsers) {
        const port = chosenPort(browser)
        if (!port) { miss?.(`browser ${browser.pid}: no port yet`); continue }
        if (motion) {
          const session = await pageSession(port).catch(() => null)
          if (this.stopped) { session?.close(); return }
          if (!session) continue
          this.current = browser
          cast(session, motion.publish, this.controller.signal, motion.fallback)
          return
        }
        const jpeg = await (this.options.take ?? capture)(port).catch((error: unknown) => { miss?.(`browser ${browser.pid}: ${error instanceof Error ? error.message : 'failed'}`); return null })
        if (this.stopped) return
        if (!jpeg) { miss?.(`browser ${browser.pid}: no page to show`); continue }
        shown = browser
        this.frames++
        await Promise.resolve(this.options.onFrame(jpeg)).catch(() => undefined)
        break
      }
      if (!shown && this.current) this.options.onGone?.()
      this.current = shown
    } catch { this.options.motion?.fallback() } finally {
      this.busy = false
    }
  }
}
