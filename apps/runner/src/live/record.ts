import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// A recording of an agent's tests (ATL-382): the live view's own pictures, one every two seconds, written to one
// small video by ffmpeg. Nothing more is taken from the browser for it. Only made when the workspace asked for it
// (the gateway says so when it takes a live picture) and the runner does not say FORGE_RECORD_TESTS=off.
//
// Limits, all hard: one ffmpeg per task on one thread at the lowest priority; at most MAX_FRAMES pictures and
// MAX_RECORDING_BYTES of video, after which the recording simply ends; a picture that arrives while ffmpeg is
// behind is dropped, never queued. Any failure is "no recording".

export const MAX_RECORDING_BYTES = 20 * 1024 * 1024
/** 30 minutes of testing at one picture every two seconds. Played back at 4 pictures a second: under 4 minutes. */
export const MAX_FRAMES = 900
const PLAYBACK_FPS = 4
const FINISH_TIMEOUT_MS = 15_000

/** Width and height of a JPEG, from its frame header, or null. */
export function jpegSize(jpeg: Buffer): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null
  let at = 2
  while (at + 9 < jpeg.length) {
    if (jpeg[at] !== 0xff) return null
    const marker = jpeg[at + 1]
    if (marker === 0xff) { at++; continue }
    // SOF0..SOF15 hold the size, except the three that are tables (C4, C8, CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { height: jpeg.readUInt16BE(at + 5), width: jpeg.readUInt16BE(at + 7) }
    at += 2 + jpeg.readUInt16BE(at + 2)
  }
  return null
}

function runnable(file: string): boolean {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile() } catch { return false }
}

/**
 * An ffmpeg to use: the system's, or the small one Playwright installs for its own videos (it reads exactly this
 * kind of input). Null when there is none: then there is no recording.
 */
export function findFfmpeg(env = process.env, homes: string[] = [os.homedir()]): string | null {
  if (env.FORGE_FFMPEG) return runnable(env.FORGE_FFMPEG) ? env.FORGE_FFMPEG : null
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir && runnable(path.join(dir, 'ffmpeg'))) return path.join(dir, 'ffmpeg')
  }
  for (const home of homes) {
    for (const cache of [path.join(home, '.cache', 'ms-playwright'), path.join(home, 'Library', 'Caches', 'ms-playwright')]) {
      let names: string[] = []
      try { names = readdirSync(cache).filter(n => /^ffmpeg-\d+$/.test(n)).sort().reverse() } catch { continue }
      for (const name of names) {
        for (const bin of ['ffmpeg-linux', 'ffmpeg-mac', 'ffmpeg']) {
          if (runnable(path.join(cache, name, bin))) return path.join(cache, name, bin)
        }
      }
    }
  }
  return null
}

/**
 * The encoder this ffmpeg has: VP8 where there is one (it costs less), else VP9. Playwright's own ffmpeg had only
 * VP8 until 2025 and has only VP9 since, so neither can be assumed.
 */
export function encoderOf(ffmpeg: string, list?: string): 'libvpx' | 'libvpx-vp9' | null {
  let text = list
  if (text === undefined) {
    try { text = execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null }
  }
  const names = new Set([...text.matchAll(/^\s*V\S*\s+(\S+)/gm)].map(m => m[1]))
  return names.has('libvpx') ? 'libvpx' : names.has('libvpx-vp9') ? 'libvpx-vp9' : null
}

export interface RecorderOptions {
  ffmpeg: string
  encoder: 'libvpx' | 'libvpx-vp9'
  maxBytes?: number
  maxFrames?: number
  /** For tests. */
  start?: (command: string, args: string[]) => ChildProcess
}

export class Recorder {
  private proc: ChildProcess | null = null
  private dir: string | null = null
  private size: { width: number; height: number } | null = null
  private behind = false
  private ended = false
  frames = 0

  constructor(private readonly options: RecorderOptions) {}

  private get file(): string { return path.join(this.dir as string, 'tests.webm') }

  /** One more picture. Returns at once; a picture that cannot be taken right now is dropped. */
  add(jpeg: Buffer): void {
    if (this.ended || this.behind || this.frames >= (this.options.maxFrames ?? MAX_FRAMES)) return
    const size = jpegSize(jpeg)
    if (!size || size.width < 16 || size.height < 16) return
    try {
      if (!this.proc) this.begin(size)
      // One video has one size. A window that changed size mid-run is left out rather than stretched.
      if (!this.proc?.stdin || size.width !== this.size?.width || size.height !== this.size?.height) return
      this.frames++
      if (!this.proc.stdin.write(jpeg)) {
        this.behind = true
        this.proc.stdin.once('drain', () => { this.behind = false })
      }
    } catch { this.fail() }
  }

  private begin(size: { width: number; height: number }): void {
    this.size = size
    this.dir = mkdtempSync(path.join(os.tmpdir(), 'forge-recording-'))
    const args = [
      '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(PLAYBACK_FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-an', '-c:v', this.options.encoder, '-qmin', '4', '-qmax', '50', '-b:v', '400k', '-deadline', 'realtime', '-speed', '8', '-threads', '1',
      '-fs', String(this.options.maxBytes ?? MAX_RECORDING_BYTES), '-y', this.file,
    ]
    const start = this.options.start ?? ((command: string, list: string[]) => spawn(command, list, { stdio: ['pipe', 'ignore', 'ignore'] }))
    const proc = start(this.options.ffmpeg, args)
    this.proc = proc
    proc.on('error', () => this.fail())
    // ffmpeg stops reading once the size limit is reached: the pipe closing is the end of the recording, not a fault.
    proc.stdin?.on('error', () => { this.ended = true })
    proc.on('exit', () => { this.ended = true })
    try { if (proc.pid) os.setPriority(proc.pid, 19) } catch { /* it still runs, at normal priority */ }
  }

  private fail(): void {
    this.ended = true
    try { this.proc?.kill('SIGKILL') } catch { /* gone */ }
    this.discard()
  }

  /** Removes the file. Call once the recording was sent, or is not wanted. */
  discard(): void {
    if (this.dir) { try { rmSync(this.dir, { recursive: true, force: true }) } catch { /* left for the system's cleanup */ } }
    this.dir = null
  }

  /** Ends the recording. The video, or null when there is none worth keeping (fewer than 3 pictures, or a failure). */
  async finish(): Promise<Buffer | null> {
    const proc = this.proc
    if (!proc || !this.dir) return null
    const done = new Promise<void>(resolve => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve()
      proc.once('exit', () => resolve())
      proc.once('error', () => resolve())
      setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* gone */ } resolve() }, FINISH_TIMEOUT_MS).unref()
    })
    this.ended = true
    try { proc.stdin?.end() } catch { /* already closed */ }
    await done
    try {
      if (this.frames < 3 || proc.exitCode !== 0) return null
      const video = readFileSync(this.file)
      // ffmpeg ends at the limit a few packets late, so a little over is still the recording.
      return video.length > 0 && video.length <= (this.options.maxBytes ?? MAX_RECORDING_BYTES) + 512 * 1024 ? video : null
    } catch { return null } finally { this.discard() }
  }
}
