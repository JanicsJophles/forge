import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installPreload, nodeOptions, probePreload, PRELOAD_SOURCE } from '../src/live/preload.js'
import { asBrowser, BrowserWatch, chosenPort, commandLines, MAX_FRAME_BYTES } from '../src/live/watch.js'
import { gatewayOrigin, gatewaySender } from '../src/live/send.js'
import { liveLaunch, liveViewOn, startLive } from '../src/live/index.js'
import type { Proc } from '../src/agent/proctree.js'

const dir = mkdtempSync(join(tmpdir(), 'forge-live-test-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

/** Runs a script in a Node process that loaded the preload, and returns what it printed. */
function withPreload(script: string): string {
  const file = installPreload([join(dir, 'pre')])
  assert.ok(file)
  const out = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, NODE_OPTIONS: nodeOptions(undefined, file) }, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  return out.stdout.trim()
}

// A stand-in for Chromium: a script named like it that prints the arguments it was started with.
function fakeBrowser(name: string): string {
  const folder = join(dir, 'bin')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, name)
  writeFileSync(file, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 })
  return file
}
const started = (file: string, args: string[]) => withPreload(
  `const cp=require('child_process');const a=${JSON.stringify(args)};const p=cp.spawn(${JSON.stringify(file)},a,{stdio:['ignore','inherit','inherit']});p.on('close',()=>{if(a.length!==${args.length})throw new Error('the caller\\'s list was changed')})`,
).split('\n').filter(Boolean)

test('the preload gives a Chromium started with a debugging pipe a port of its own choosing too', () => {
  const chrome = fakeBrowser('chrome-headless-shell')
  assert.deepEqual(started(chrome, ['--headless', '--remote-debugging-pipe', '--user-data-dir=/tmp/p', 'about:blank']),
    ['--headless', '--remote-debugging-pipe', '--remote-debugging-port=0', '--user-data-dir=/tmp/p', 'about:blank'])
})

test('the preload leaves everything else exactly as it was', () => {
  const chrome = fakeBrowser('chrome')
  // Already has a port, or was not asked for remote debugging at all.
  assert.deepEqual(started(chrome, ['--remote-debugging-pipe', '--remote-debugging-port=9333']), ['--remote-debugging-pipe', '--remote-debugging-port=9333'])
  assert.deepEqual(started(chrome, ['--headless', 'https://example.com']), ['--headless', 'https://example.com'])
  // Not a browser, whatever its arguments say.
  assert.deepEqual(started(fakeBrowser('firefox'), ['--remote-debugging-pipe']), ['--remote-debugging-pipe'])
  assert.deepEqual(started(fakeBrowser('my-chrome-wrapper.sh'), ['--remote-debugging-pipe']), ['--remote-debugging-pipe'])
  // Other ways to start a program are not touched, and spawn still works without an argument list.
  assert.equal(withPreload(`const cp=require('child_process');process.stdout.write(cp.execFileSync('/bin/echo',['hi']).toString()+cp.spawnSync('/bin/echo',['there']).stdout)`), 'hi\nthere')
  assert.equal(withPreload(`require('child_process').spawn('/bin/echo',{stdio:'inherit'})`), '')
  assert.equal(withPreload(`import('node:child_process').then(m=>m.spawn('/bin/echo',['esm'],{stdio:'inherit'}))`), 'esm')
})

test('the preload is only used once a real Node process has started with it', () => {
  const file = installPreload([join(dir, 'probe')])
  assert.ok(file)
  assert.equal(readFileSync(file, 'utf8'), PRELOAD_SOURCE)
  assert.equal(probePreload(file, { env: process.env }), true)
  assert.equal(probePreload(join(dir, 'missing.cjs'), { env: process.env }), false)
  writeFileSync(join(dir, 'broken.cjs'), 'this is not javascript (')
  assert.equal(probePreload(join(dir, 'broken.cjs'), { env: process.env }), false)
  // A folder whose name NODE_OPTIONS would split is never used; the next one is.
  assert.equal(installPreload([join(dir, 'has space')]), null)
  assert.equal(installPreload([join(dir, 'has space'), join(dir, 'fine')]), join(dir, 'fine', 'chromium-port.cjs'))
  assert.equal(nodeOptions('--max-old-space-size=4096', '/x/p.cjs'), '--max-old-space-size=4096 --require /x/p.cjs')
  assert.equal(nodeOptions('--require /x/p.cjs', '/x/p.cjs'), '--require /x/p.cjs')
})

test('off unless the runner says on, and then only with a task pass and a gateway to send to', () => {
  const identity = { env: process.env }
  assert.equal(liveViewOn({}), false)
  assert.deepEqual(liveLaunch(identity, 'atask_x', { ATLAS_GATEWAY_URL: 'http://gw:3000' }), {})
  assert.deepEqual(liveLaunch(identity, undefined, { FORGE_LIVE_VIEW: 'on', ATLAS_GATEWAY_URL: 'http://gw:3000' }), {})
  assert.deepEqual(liveLaunch(identity, 'atask_x', { FORGE_LIVE_VIEW: 'on' }), {})
  const on = liveLaunch(identity, 'atask_x', { FORGE_LIVE_VIEW: 'on', ATLAS_GATEWAY_URL: 'http://gw:3000', FORGE_LIVE_DIR: join(dir, 'on') })
  assert.match(on.NODE_OPTIONS ?? '', /--require \S+chromium-port\.cjs$/)
  // Nothing starts without all three either.
  startLive(process.pid, 'atask_x', {}).stop()
  startLive(undefined, 'atask_x', { FORGE_LIVE_VIEW: 'on', ATLAS_GATEWAY_URL: 'http://gw:3000' }).stop()
})

test('a browser is the main process of a Chromium with a debugging port, never a helper', () => {
  assert.deepEqual(asBrowser(7, ['/x/chrome', '--remote-debugging-pipe', '--remote-debugging-port=0', '--user-data-dir=/tmp/my profile']), { pid: 7, port: 0, profile: '/tmp/my profile' })
  assert.deepEqual(asBrowser(7, ['/x/chrome', '--remote-debugging-port=9222']), { pid: 7, port: 9222, profile: '' })
  assert.equal(asBrowser(7, ['/x/chrome', '--type=renderer', '--remote-debugging-port=0', '--user-data-dir=/tmp/p']), null)
  assert.equal(asBrowser(7, ['/x/chrome', '--remote-debugging-pipe', '--user-data-dir=/tmp/p']), null)
  assert.equal(asBrowser(7, ['/x/chrome', '--remote-debugging-port=0']), null)
  assert.equal(asBrowser(7, ['/x/chrome', '--remote-debugging-port=99999', '--user-data-dir=/tmp/p']), null)

  const profile = join(dir, 'profile')
  mkdirSync(profile, { recursive: true })
  assert.equal(chosenPort({ pid: 7, port: 0, profile }), null)
  writeFileSync(join(profile, 'DevToolsActivePort'), '45123\n/devtools/browser/abc\n')
  assert.equal(chosenPort({ pid: 7, port: 0, profile }), 45123)
  writeFileSync(join(profile, 'DevToolsActivePort'), 'not a port')
  assert.equal(chosenPort({ pid: 7, port: 0, profile }), null)
  assert.equal(chosenPort({ pid: 7, port: 9222, profile: '' }), 9222)
})

test('command lines are read from /proc where there is one', () => {
  const proc = join(dir, 'proc')
  mkdirSync(join(proc, '41'), { recursive: true })
  writeFileSync(join(proc, '41', 'cmdline'), ['/x/chrome', '--user-data-dir=/tmp/my profile', '--remote-debugging-port=0', ''].join('\0'))
  assert.deepEqual(commandLines([41, 42], proc).get(41), ['/x/chrome', '--user-data-dir=/tmp/my profile', '--remote-debugging-port=0'])
  assert.equal(commandLines([], proc).size, 0)
  // Elsewhere `ps` answers; this process is there.
  assert.ok((commandLines([process.pid], join(dir, 'no-proc')).get(process.pid) ?? []).length > 0)
})

const proc = (pid: number, ppid: number): Proc => ({ pid, ppid, pgid: pid, start: `t${pid}` })
const jpeg = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(n, 1)])

test('only browsers under this task are looked at, one picture at a time', async () => {
  const lines = new Map<number, string[]>([
    [11, ['claude']], [12, ['node', 'playwright']],
    [13, ['/x/chrome', '--remote-debugging-port=4001']],
    [14, ['/x/chrome', '--type=renderer', '--remote-debugging-port=4001']],
    [99, ['/x/chrome', '--remote-debugging-port=4999']], // another task's
  ])
  let procs = [proc(11, 1), proc(12, 11), proc(13, 12), proc(14, 13), proc(98, 1), proc(99, 98)]
  const asked: number[] = []
  const frames: Buffer[] = []
  let gone = 0
  let reads = 0
  let release: (() => void) | undefined
  const watch = new BrowserWatch({
    rootPid: 11, processes: () => procs,
    lines: pids => { reads += pids.length; return new Map(pids.map(p => [p, lines.get(p) ?? []])) },
    take: async port => { asked.push(port); if (release === undefined) return jpeg(10); await new Promise<void>(r => { release = r }); return jpeg(20) },
    onFrame: f => { frames.push(f) }, onGone: () => { gone++ },
  })
  await watch.tick()
  assert.deepEqual(asked, [4001])
  assert.equal(frames.length, 1)
  await watch.tick()
  await watch.tick()
  assert.equal(reads, 7, 'a browser is read once, anything else twice, and then never again')

  // A slow picture: the next tick does not start a second one.
  release = () => {}
  const slow = watch.tick()
  await watch.tick()
  assert.equal(asked.length, 4)
  release()
  await slow
  assert.equal(frames.length, 4)

  // The browser exits: said once, and nothing more is asked of anything.
  procs = [proc(11, 1), proc(12, 11), proc(98, 1), proc(99, 98)]
  release = undefined
  await watch.tick()
  await watch.tick()
  assert.equal(gone, 1)
  assert.equal(asked.length, 4)
  watch.stop()
  await watch.tick()
  assert.equal(asked.length, 4)
})

test('a failure is no picture, never an error', async () => {
  const frames: Buffer[] = []
  const watch = new BrowserWatch({
    rootPid: 11, processes: () => [proc(11, 1), proc(13, 11)],
    lines: () => new Map([[13, ['/x/chrome', '--remote-debugging-port=4001']]]),
    take: async () => { throw new Error('connection refused') },
    onFrame: f => { frames.push(f) },
  })
  await watch.tick()
  const throwing = new BrowserWatch({ rootPid: 11, processes: () => { throw new Error('ps failed') }, onFrame: () => {} })
  await throwing.tick()
  const refusing = new BrowserWatch({
    rootPid: 11, processes: () => [proc(11, 1), proc(13, 11)],
    lines: () => new Map([[13, ['/x/chrome', '--remote-debugging-port=4001']]]),
    take: async () => jpeg(5), onFrame: async () => { throw new Error('gateway down') },
  })
  await refusing.tick()
  assert.equal(frames.length, 0)
  assert.equal(refusing.frames, 1)
})

test('pictures go to the gateway as the task, and stop when it keeps saying no', async () => {
  assert.equal(gatewayOrigin('http://10.0.0.5:3000/mcp'), 'http://10.0.0.5:3000')
  assert.equal(gatewayOrigin('http://user:pw@gw'), null)
  assert.equal(gatewayOrigin('ftp://gw'), null)
  assert.equal(gatewayOrigin(undefined), null)

  const seen: { url: string; headers: Record<string, string>; size: number }[] = []
  let status = 204
  const post = (async (url: string, init: any) => {
    seen.push({ url, headers: init.headers, size: init.body.length })
    return new Response(null, { status })
  }) as unknown as typeof fetch
  const sender = gatewaySender('http://gw:3000', 'atask_pass.sig', post)
  await sender.live(jpeg(10))
  assert.deepEqual(seen[0], { url: 'http://gw:3000/forge/task-media', size: 13, headers: { authorization: 'Bearer atask_pass.sig', 'content-type': 'image/jpeg', 'x-live': '1' } })
  status = 401
  for (let i = 0; i < 9; i++) await sender.live(jpeg(10))
  assert.equal(seen.length, 6, 'five refusals in a row and it stops asking')

  // A gateway from before live pictures would keep every one of them as a picture: one is sent, then no more.
  status = 201
  const old = gatewaySender('http://gw:3000', 'atask_pass.sig', post)
  await old.live(jpeg(10))
  await old.live(jpeg(10))
  assert.equal(seen.length, 7)

  // Unreachable is not a refusal: it keeps trying.
  const down = gatewaySender('http://gw:3000', 'atask_pass.sig', (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch)
  for (let i = 0; i < 8; i++) await down.live(jpeg(10))
  assert.ok(MAX_FRAME_BYTES <= 400 * 1024, 'a picture always fits what the gateway takes')
})

test('a gateway that says "later" gets the next picture and the recording', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 })
  let status = 503
  let asked = 0
  const post = (async () => {
    asked++
    return new Response(null, { status, headers: { 'retry-after': '2', 'x-record': '1' } })
  }) as unknown as typeof fetch
  const waits: number[] = []
  const sender = gatewaySender('http://gw:3000', 'apic_pass.sig', post, async ms => { waits.push(ms); if (waits.length === 5) status = 201 })

  // Many more than the five refusals that would end it, and never sooner than the gateway asked for.
  for (let i = 0; i < 8; i++) {
    await sender.live(jpeg(10))
    await sender.live(jpeg(10))
    t.mock.timers.tick(2_000)
  }
  assert.equal(asked, 8, 'one picture per wait')
  status = 204
  assert.deepEqual(await sender.live(jpeg(10)), { record: true })

  // The recording exists once: it waits for the gateway, but not for ever.
  status = 503
  assert.equal(await sender.keep(jpeg(10), 'video/webm', 'Recording', 'recording'), false)
  assert.deepEqual(waits, [2_000, 2_000, 2_000])
  assert.equal(await sender.keep(jpeg(10), 'video/webm', 'Recording', 'recording'), true)
  assert.equal(waits.length, 5)

  // A real no still ends it.
  status = 401
  t.mock.timers.tick(60_000)
  const before = asked
  for (let i = 0; i < 9; i++) await sender.live(jpeg(10))
  assert.equal(asked - before, 5)
})

test('the DevTools client reads a picture from a real WebSocket, and refuses one that is too large', async () => {
  const { getJson, openSession } = await import('../src/live/cdp.js')
  const { createHash } = await import('node:crypto')
  const big = 'x'.repeat(200_000)
  const server = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ type: 'page', url: 'http://app/', title: req.url }])) })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const say = (text: string, split = false) => {
      const payload = Buffer.from(text)
      const head = (fin: boolean, op: number, n: number) => n < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, n])
        : n < 65536 ? Buffer.from([(fin ? 0x80 : 0) | op, 126, n >> 8, n & 255])
          : Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, 127, 0, 0, 0, 0]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b })()])
      if (!split) { socket.write(Buffer.concat([head(true, 1, payload.length), payload])); return }
      const half = payload.length >> 1 // one message in two frames, as a browser sends a large one
      socket.write(Buffer.concat([head(false, 1, half), payload.subarray(0, half)]))
      socket.write(Buffer.concat([head(true, 0, payload.length - half), payload.subarray(half)]))
    }
    let buffered = Buffer.alloc(0)
    socket.on('error', () => { /* the client hung up */ })
    socket.on('data', chunk => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (buffered.length < 2) return
        let length = buffered[1] & 0x7f
        let at = 2
        if (length === 126) { length = buffered.readUInt16BE(2); at = 4 }
        if (buffered.length < at + 4 + length) return
        const mask = buffered.subarray(at, at + 4)
        const body = Buffer.from(buffered.subarray(at + 4, at + 4 + length).map((b, i) => b ^ mask[i & 3]))
        buffered = buffered.subarray(at + 4 + length)
        const msg = JSON.parse(body.toString())
        if (msg.method === 'Echo') say(JSON.stringify({ id: msg.id, result: msg.params }))
        if (msg.method === 'Big') say(JSON.stringify({ id: msg.id, result: { data: big } }), true)
        if (msg.method === 'Fail') say(JSON.stringify({ id: msg.id, error: { message: 'no such thing' } }))
        if (msg.method === 'Event') { say(JSON.stringify({ method: 'Page.thing', params: { n: 1 } })); say(JSON.stringify({ id: msg.id, result: {} })) }
      }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try {
    assert.deepEqual(await getJson(port, '/json/list', 1000), [{ type: 'page', url: 'http://app/', title: '/json/list' }])
    const session = await openSession(port, '/devtools/page/1', 1000, 1024 * 1024)
    assert.deepEqual(await session.send('Echo', { a: 'ü'.repeat(200) }), { a: 'ü'.repeat(200) })
    assert.equal((await session.send<{ data: string }>('Big')).data.length, 200_000)
    await assert.rejects(session.send('Fail'), /no such thing/)
    const event = session.once<{ n: number }>('Page.thing')
    await session.send('Event')
    assert.deepEqual(await event, { n: 1 })
    session.close()
    await assert.rejects(session.send('Echo'), /closed/)
    const small = await openSession(port, '/devtools/page/1', 1000, 50_000)
    await assert.rejects(small.send('Big'), /too large/)
    // Nothing answering: an error in time, not a wait.
    await assert.rejects(getJson(1, '/json/list', 500))
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('a browser seen in the instant before it became one is still found', async () => {
  // Between fork and exec a process has its parent's command line, with the same id and start time as after.
  let line = ['node', 'playwright']
  const frames: Buffer[] = []
  const misses: string[] = []
  const watch = new BrowserWatch({
    rootPid: 11, processes: () => [proc(11, 1), proc(12, 11)],
    lines: pids => new Map(pids.map(p => [p, p === 12 ? line : ['claude']])),
    take: async () => jpeg(10), onFrame: f => { frames.push(f) }, onMiss: why => { misses.push(why) },
  })
  await watch.tick()
  assert.equal(frames.length, 0)
  assert.deepEqual(misses, ['no browser under the agent'])
  line = ['/x/chrome', '--remote-debugging-port=4001']
  await watch.tick()
  assert.equal(frames.length, 1)
})

test('demand is idle until authorized, expires without renewal and only falls back for an unsupported route', async () => {
  const { followDemand } = await import('../src/live/stream.js')
  let status = 200
  const server = createServer((req, res) => {
    assert.equal(req.url, '/forge/task-media/demand')
    assert.equal(req.headers.authorization, 'Bearer sample')
    res.writeHead(status, { 'content-type': 'application/octet-stream' })
    if (status === 200) res.write('2')
    else res.end()
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  try {
    const modes: string[] = []
    const controller = new AbortController()
    await followDemand(origin, 'sample', controller.signal, mode => {
      modes.push(mode)
      if (mode === 'idle') controller.abort()
    })
    assert.deepEqual(modes, ['motion', 'idle'])
    // A gateway from before this route answers 401 (its door is checked first) or 404. Both keep the pictures of today.
    for (status of [401, 403, 404]) {
      modes.length = 0
      await followDemand(origin, 'sample', new AbortController().signal, mode => modes.push(mode))
      assert.deepEqual(modes, ['pictures'])
    }
    // Once the channel was open, a refused pass ends the watch.
    status = 200
    modes.length = 0
    await followDemand(origin, 'sample', new AbortController().signal, mode => { modes.push(mode); status = 401 })
    assert.deepEqual(modes, ['motion', 'idle'])
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('one motion upload carries length, capture time and JPEG across arbitrary HTTP chunks', async () => {
  const { gatewayStream } = await import('../src/live/stream.js')
  const controller = new AbortController()
  const payload = jpeg(70000)
  const chunks: Buffer[] = []
  const server = createServer()
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  try {
    const received = new Promise<void>((resolve, reject) => {
      server.on('request', req => {
        assert.equal(req.url, '/forge/task-media/motion')
        assert.equal(req.headers.authorization, 'Bearer sample')
        req.on('data', chunk => {
          chunks.push(chunk)
          if (Buffer.concat(chunks).length === payload.length + 12) resolve()
        })
      })
      const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port
      const write = gatewayStream(origin, 'sample')(controller.signal, reject)
      write(payload, 1700000000000)
      write(payload, 1700000000001)
    })
    await received
    const bytes = Buffer.concat(chunks)
    assert.equal(bytes.readUInt32BE(), payload.length)
    assert.equal(bytes.readBigUInt64BE(4), 1700000000000n)
    assert.deepEqual(bytes.subarray(12), payload)
  } finally {
    controller.abort()
    server.closeAllConnections()
    server.close()
  }
})

test('motion survives slow paints, rejects oversized or stale frames, and stops on departure', async () => {
  const { cast } = await import('../src/live/stream.js')
  for (const reason of ['slow', 'large', 'stale', 'leave']) {
    const controller = new AbortController()
    let closed = false
    let emit!: (value: unknown) => void
    let written = 0
    let failed = 0
    cast({
      once: <T>() => new Promise<T>(resolve => { emit = value => resolve(value as T) }),
      send: async <T>() => ({} as T),
      close: () => { closed = true },
    }, () => () => { written++ }, controller.signal, () => { failed++; controller.abort() })
    const data = Buffer.from([255, 216, 255, 192, 0, 11, 8, 4, 56, 7, 128, 1, 1, 0, 0, 255, 217]).toString('base64')
    const start = Date.now() - 180
    for (let i = 0; i <= 10 && !closed; i++) {
      if (reason === 'leave') controller.abort()
      emit({ data: reason === 'large' ? 'a'.repeat(700001) : data, sessionId: 1,
        metadata: { timestamp: reason === 'stale' ? 1 : (start + i * 20) / 1000 } })
      await new Promise<void>(done => setImmediate(done))
    }
    assert.equal(closed, reason !== 'slow', reason)
    controller.abort()
    assert.equal(failed, reason === 'leave' || reason === 'slow' ? 0 : 1)
    assert.equal(written, reason === 'slow' ? 11 : 0)
  }
})

test('pace ignores sparse paints and modest slowdown, reduces fps before size and recovers in order', async () => {
  const { Pace } = await import('../src/live/stream.js')
  const pace = new Pace()
  let time = 0
  const feed = (gap: number, count: number, blocked = false) => {
    for (let i = 0; i < count; i++) pace.sample(time += gap, blocked)
    return pace.level
  }
  assert.equal(feed(1000, 20), 0)
  assert.equal(feed(100, 16), 0)
  assert.equal(feed(20, 16), 0)
  assert.equal(feed(24, 8), 1)
  assert.equal(feed(48, 9), 2)
  assert.equal(feed(34, 9, true), 3)
  assert.equal(feed(96, 9), 4)
  assert.equal(feed(350, 5), 3)
  assert.equal(feed(68, 25), 2)
  assert.equal(feed(34, 25), 1)
  assert.equal(feed(34, 25), 0)
})

test('a still browser keeps its session and responds to a health check without new frames', async () => {
  const { cast } = await import('../src/live/stream.js')
  const controller = new AbortController()
  const commands: string[] = []
  let failed = false
  cast({
    once: () => new Promise(() => {}),
    send: async <T>(method: string) => { commands.push(method); return {} as T },
    close: () => {},
  }, () => () => assert.fail('no frames'), controller.signal, () => { failed = true })
  await new Promise(resolve => setTimeout(resolve, 1100))
  controller.abort()
  assert.equal(failed, false)
  assert.equal(commands[0], 'Page.startScreencast')
  assert.ok(commands.includes('Browser.getVersion'))
  assert.ok(!commands.includes('Page.stopScreencast'))
})
