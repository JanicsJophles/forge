import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { encoderOf, findFfmpeg, jpegSize, MAX_FRAMES, Recorder } from '../src/live/record.js'
import { gatewaySender } from '../src/live/send.js'
import { recordingAllowed } from '../src/live/index.js'

const dir = mkdtempSync(join(tmpdir(), 'forge-record-test-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

/** A JPEG header that says width x height, followed by filler. */
function jpeg(width: number, height: number, fill = 200): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]), sof, Buffer.alloc(fill, 7)])
}

test('reads the size of a picture, and refuses what is not one', () => {
  assert.deepEqual(jpegSize(jpeg(1024, 576)), { width: 1024, height: 576 })
  assert.equal(jpegSize(Buffer.from('not a picture')), null)
  assert.equal(jpegSize(Buffer.from([0xff, 0xd8, 0xff])), null)
})

test('finds an ffmpeg: the one named, the system one, then the one Playwright installed', () => {
  const bin = join(dir, 'bin'); mkdirSync(bin)
  const system = join(bin, 'ffmpeg'); writeFileSync(system, '#!/bin/sh\n'); chmodSync(system, 0o755)
  const home = join(dir, 'home')
  mkdirSync(join(home, '.cache', 'ms-playwright', 'ffmpeg-1009'), { recursive: true })
  mkdirSync(join(home, '.cache', 'ms-playwright', 'ffmpeg-1011'), { recursive: true })
  const own = join(home, '.cache', 'ms-playwright', 'ffmpeg-1011', 'ffmpeg-linux'); writeFileSync(own, '#!/bin/sh\n'); chmodSync(own, 0o755)
  writeFileSync(join(home, '.cache', 'ms-playwright', 'ffmpeg-1009', 'ffmpeg-linux'), 'not runnable')
  assert.equal(findFfmpeg({ PATH: bin }, [home]), system)
  assert.equal(findFfmpeg({ PATH: join(dir, 'nowhere') }, [home]), own)
  assert.equal(findFfmpeg({ PATH: '' }, [join(dir, 'nobody')]), null)
  assert.equal(findFfmpeg({ FORGE_FFMPEG: own, PATH: bin }, []), own)
  assert.equal(findFfmpeg({ FORGE_FFMPEG: join(dir, 'missing'), PATH: bin }, [home]), null, 'a named one that is missing is not replaced by another')
})

test('uses the encoder the ffmpeg has', () => {
  const both = ' V....D libvpx               libvpx VP8 (codec vp8)\n V....D libvpx-vp9           libvpx VP9 (codec vp9)\n'
  assert.equal(encoderOf('x', both), 'libvpx')
  assert.equal(encoderOf('x', ' V....D libvpx-vp9           libvpx VP9 (codec vp9)\n V....D png  PNG\n'), 'libvpx-vp9')
  assert.equal(encoderOf('x', ' V....D png  PNG\n'), null)
  assert.equal(encoderOf(join(dir, 'no-such-ffmpeg')), null)
})

/** Stands in for ffmpeg: takes what is written, and "writes" the video when its input ends. */
function fakeFfmpeg(exitCode = 0, slow = false) {
  const state = { args: [] as string[], taken: 0, proc: null as (EventEmitter & { stdin: PassThrough; exitCode: number | null; signalCode: null; pid: undefined; kill(): void }) | null }
  const start = (_command: string, args: string[]) => {
    const stdin = new PassThrough({ highWaterMark: slow ? 1 : 1 << 20 })
    const proc = Object.assign(new EventEmitter(), { stdin, exitCode: null as number | null, signalCode: null, pid: undefined, kill() { proc.exitCode = 137; proc.emit('exit') } })
    if (!slow) stdin.on('data', chunk => { state.taken += chunk.length })
    stdin.on('finish', () => { if (exitCode === 0) writeFileSync(args.at(-1) as string, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3])); proc.exitCode = exitCode; proc.emit('exit') })
    state.args = args; state.proc = proc
    return proc as unknown as ChildProcess
  }
  return { state, start }
}

test('a recording is the pictures in order, in one file that is removed afterwards', async () => {
  const { state, start } = fakeFfmpeg()
  const rec = new Recorder({ ffmpeg: 'ffmpeg', encoder: 'libvpx', start })
  for (let i = 0; i < 5; i++) rec.add(jpeg(1024, 576))
  rec.add(jpeg(800, 600)) // the window changed size: left out
  rec.add(Buffer.from('junk'))
  assert.equal(rec.frames, 5)
  const file = state.args.at(-1) as string
  assert.ok(state.args.join(' ').includes('-c:v libvpx -'), 'the encoder it was given')
  assert.ok(state.args.includes('-fs'), 'ffmpeg itself is told the size limit')
  assert.equal(state.args[state.args.indexOf('-threads') + 1], '1')
  const video = await rec.finish()
  assert.equal(video?.subarray(0, 4).toString('hex'), '1a45dfa3')
  assert.equal(state.taken, 5 * jpeg(1024, 576).length)
  assert.equal(existsSync(file), false, 'nothing is left on disk')
})

test('too little to be worth keeping, a failed ffmpeg, or nothing at all: no recording', async () => {
  const short = new Recorder({ ffmpeg: 'ffmpeg', encoder: 'libvpx', start: fakeFfmpeg().start })
  short.add(jpeg(1024, 576)); short.add(jpeg(1024, 576))
  assert.equal(await short.finish(), null)
  const broken = new Recorder({ ffmpeg: 'ffmpeg', encoder: 'libvpx', start: fakeFfmpeg(1).start })
  for (let i = 0; i < 5; i++) broken.add(jpeg(1024, 576))
  assert.equal(await broken.finish(), null)
  assert.equal(await new Recorder({ ffmpeg: 'ffmpeg', encoder: 'libvpx', start: fakeFfmpeg().start }).finish(), null)
  const missing = new Recorder({ ffmpeg: join(dir, 'no-such-ffmpeg'), encoder: 'libvpx' })
  for (let i = 0; i < 5; i++) missing.add(jpeg(1024, 576))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await missing.finish(), null)
})

test('pictures are dropped, never queued, while ffmpeg is behind or the limit is reached', async () => {
  const slow = new Recorder({ ffmpeg: 'ffmpeg', encoder: 'libvpx', start: fakeFfmpeg(0, true).start })
  for (let i = 0; i < 50; i++) slow.add(jpeg(1024, 576))
  assert.equal(slow.frames, 1, 'the first is written, the rest wait for nothing')
  const capped = new Recorder({ ffmpeg: 'ffmpeg', encoder: 'libvpx', maxFrames: 4, start: fakeFfmpeg().start })
  for (let i = 0; i < 10; i++) capped.add(jpeg(1024, 576))
  assert.equal(capped.frames, 4)
  assert.ok(MAX_FRAMES <= 900)
})

test('the gateway says whether to record, and a runner can refuse', async () => {
  let record = '1'
  const post = (async () => new Response(null, { status: 204, headers: record ? { 'x-record': record } : {} })) as unknown as typeof fetch
  const sender = gatewaySender('http://gw:3000', 'atask_pass.sig', post)
  assert.deepEqual(await sender.live(jpeg(64, 64)), { record: true })
  record = ''
  assert.deepEqual(await sender.live(jpeg(64, 64)), { record: false }, 'turned off in the workspace: the next picture says so')
  const refusing = gatewaySender('http://gw:3000', 'atask_pass.sig', (async () => new Response(null, { status: 401, headers: { 'x-record': '1' } })) as unknown as typeof fetch)
  assert.deepEqual(await refusing.live(jpeg(64, 64)), { record: false })
  assert.equal(recordingAllowed({}), true)
  assert.equal(recordingAllowed({ FORGE_RECORD_TESTS: 'off' }), false)
})
