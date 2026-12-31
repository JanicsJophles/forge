import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { gatewaySender } from '../src/live/send.js'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import express from 'express'
import { atlasLaunch, atlasUrl, mediaToken, picturePass, taskToken, tokenMasker } from '../src/agent/atlas.js'
import { redact } from '../src/agent/redact.js'

const TOKEN = `atask_${'eyJ2IjoxfQ'.repeat(12)}.${'s'.repeat(43)}`
const PASS = `apic_${'pic-123_'.repeat(8)}.${'z'.repeat(43)}`
const SECRET_PART = 'eyJ2IjoxfQeyJ2IjoxfQ'

test('takes a task token only in its exact form', () => {
  assert.equal(taskToken(undefined), undefined)
  assert.equal(taskToken({ token: TOKEN, workspaceSlug: 'x', mode: 'toolset' }), TOKEN)
  for (const bad of [null, {}, 'atask_x', { token: 1 }, { token: 'sk-ant-abc' }, { token: `${TOKEN}\nX: y` }, { token: `atask_a.${'s'.repeat(42)}` }]) {
    assert.throws(() => taskToken(bad), /not valid/)
  }
})

test('uses only a plain http(s) gateway address', () => {
  assert.equal(atlasUrl('http://100.1.2.3:3000/anything'), 'http://100.1.2.3:3000/mcp')
  for (const bad of ['', 'file:///etc/passwd', 'http://user:pw@host', 'nonsense']) assert.equal(atlasUrl(bad), null)
})

test('the token is in the environment, never in the arguments or the config file', async () => {
  for (const provider of ['claude', 'codex'] as const) {
    const { args, env } = atlasLaunch(provider, { token: TOKEN }, 'http://gw/mcp')
    assert.deepEqual(env, { ATLAS_TASK_TOKEN: TOKEN })
    assert.ok(!args.join(' ').includes('atask_'))
    assert.deepEqual(atlasLaunch(provider, {}, 'http://gw/mcp'), { args: [], env: {} })
    assert.deepEqual(atlasLaunch(provider, { token: TOKEN }, null), { args: [], env: {} })
  }
  const config = await readFile(atlasLaunch('claude', { token: TOKEN }, 'http://gw/mcp').args[1], 'utf8')
  assert.ok(!config.includes('atask_'))
  assert.equal(JSON.parse(config).mcpServers.atlas.headers.Authorization, 'Bearer ${ATLAS_TASK_TOKEN}')
  const file = atlasLaunch('claude', { token: TOKEN }, 'http://gw/mcp').args[1]
  await unlink(file)
  assert.ok((await readFile(atlasLaunch('claude', { token: TOKEN }, 'http://gw/mcp').args[1], 'utf8')).includes('http://gw/mcp'))
})

test('a printed token is masked', () => {
  for (const line of [TOKEN, `ATLAS_TASK_TOKEN=${TOKEN}`, `the value is ${TOKEN} ok`]) assert.ok(!redact(line).includes(SECRET_PART), line.slice(0, 20))
})

test('masks a token split across pieces at any point, and loses nothing else', () => {
  const text = `before ${TOKEN} middle atask_ ${TOKEN}`
  for (let cut = 0; cut <= text.length; cut++) {
    const mask = tokenMasker(TOKEN)
    assert.equal(mask(text.slice(0, cut)) + mask(text.slice(cut), true), 'before *** middle atask_ ***')
  }
  assert.equal(tokenMasker(undefined)('as is'), 'as is')
})

// Through the real route and the real spawn: a fake `claude` and `codex` report what they were given.
const FAKE = `#!/usr/bin/env node
if (process.argv[2] === 'login') process.exit(0)
require('node:fs').appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), token: process.env.ATLAS_TASK_TOKEN ?? null, pass: process.env.ATLAS_PICTURE_PASS ?? null }) + '\\n')
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'my token is ' + process.env.ATLAS_TASK_TOKEN + ' picture ' + process.env.ATLAS_PICTURE_PASS }] } }))
const pass = process.env.ATLAS_PICTURE_PASS
if (pass) {
  process.stderr.write(pass.slice(0, 30))
  setTimeout(() => process.stderr.write(pass.slice(30)), 60)
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', num_turns: 1, duration_ms: 5 }))
`
const asRoot = userInfo().uid === 0
let base: string, repo: string, out: string
let getTask: typeof import('../src/db/queries.js').getTask

before(async () => {
  if (asRoot) return
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'forge-atlas-test-')))
  repo = path.join(dir, 'repo'); out = path.join(dir, 'out.jsonl')
  const upstream = path.join(dir, 'upstream')
  execFileSync('git', ['init', '-q', '-b', 'main', upstream])
  execFileSync('git', ['-C', upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first'])
  execFileSync('git', ['clone', '-q', upstream, repo])
  for (const name of ['fake-claude', 'codex']) { await writeFile(path.join(dir, name), FAKE); await chmod(path.join(dir, name), 0o755) }
  Object.assign(process.env, {
    DATA_DIR: path.join(dir, 'data'), ALLOWED_REPO_PATHS: dir, CLAUDE_RUN_USER: userInfo().username, CODEX_RUN_USER: userInfo().username,
    FORGE_CLAUDE_COMMAND: path.join(dir, 'fake-claude'), PATH: `${dir}:${process.env.PATH}`, FAKE_OUT: out, AUTO_COMMIT: 'false',
    ATLAS_GATEWAY_URL: 'http://127.0.0.1:9', ATLAS_TASK_TOKEN: 'left-over-from-the-service', ATLAS_PICTURE_PASS: 'service-pass',
  })
  const { tasksRouter } = await import('../src/routes/tasks.js')
  getTask = (await import('../src/db/queries.js')).getTask
  const server = express().use(express.json()).use('/tasks', tasksRouter).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve)); server.unref()
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks`
})

async function submit(body: object) {
  const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo, branch: 'main', prompt: 'do it', ...body }) })
  return { status: res.status, body: await res.json() as { taskId?: string; error?: string } }
}
async function finished(id: string) {
  for (let i = 0; i < 200; i++) {
    const task = getTask(id)
    if (task && ['completed', 'failed', 'needs_review'].includes(task.status)) return task
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('task did not finish')
}

for (const provider of ['claude', 'codex'] as const) {
  test(`${provider}: a task gets its own token, and nothing keeps it`, { skip: asRoot }, async () => {
    const { body } = await submit({ provider, atlasMcp: { token: TOKEN, workspaceSlug: 'founding', mode: 'toolset' } })
    const task = await finished(body.taskId!)
    const seen = JSON.parse((await readFile(out, 'utf8')).trim().split('\n').at(-1)!)
    assert.equal(seen.token, TOKEN)
    assert.ok(!seen.argv.join(' ').includes('atask_'))
    if (provider === 'claude') { assert.equal(seen.argv[0], '--mcp-config'); assert.equal(seen.argv.at(-1), 'do it') }
    else { assert.equal(seen.argv[0], 'exec'); assert.equal(seen.argv.at(-1), '-'); assert.ok(seen.argv.includes('mcp_servers.atlas.url="http://127.0.0.1:9/mcp"')) }
    assert.match(task.log, /Atlas tools: on/)
    assert.ok(!JSON.stringify(task).includes(SECRET_PART), 'the token reached the task row or log')
  })

  test(`${provider}: a picture pass grants no MCP access and stays out of logs and replies`, { skip: asRoot }, async () => {
    const { status, body } = await submit({ provider, atlasPictures: { pass: PASS } })
    assert.equal(status, 201)
    const task = await finished(body.taskId!)
    const seen = JSON.parse((await readFile(out, 'utf8')).trim().split('\n').at(-1)!)
    assert.equal(seen.pass, PASS)
    assert.equal(seen.token, null)
    assert.doesNotMatch(seen.argv.join(' '), /mcp|apic_/)
    assert.match(task.log, /Atlas tools: off/)
    assert.match(task.log, /picture \*\*\*/)
    const paths = ['', '?view=list', '?view=status', ...['', '?view=detail', '?view=status', '/stream'].map(s => '/' + task.id + s)]
    const replies = await Promise.all(paths.map(async suffix => {
      const response = await fetch(base + suffix)
      assert.equal(response.status, 200)
      return response.text()
    }))
    for (const value of [JSON.stringify(body), JSON.stringify(task), ...replies]) {
      assert.doesNotMatch(value, /apic_|pic-123_|zzzzzzzz|atlasPictures/)
    }
  })

  test(`${provider}: a task without one runs as before, with no token from the service`, { skip: asRoot }, async () => {
    const { body } = await submit({ provider })
    const task = await finished(body.taskId!)
    const seen = JSON.parse((await readFile(out, 'utf8')).trim().split('\n').at(-1)!)
    assert.equal(seen.token, null)
    assert.equal(seen.pass, null)
    assert.ok(!seen.argv.join(' ').includes('mcp'))
    assert.match(task.log, /Atlas tools: off/)
  })
}

test('a bad token is refused before a task exists, and support is announced', { skip: asRoot }, async () => {
  assert.deepEqual(await submit({ atlasMcp: { token: 'nope' } }), { status: 400, body: { error: 'atlasMcp is not valid' } })
  assert.equal((await (await fetch(`${base}/capabilities`)).json() as { atlasMcp?: number }).atlasMcp, 1)
})

test('picture support requires a configured gateway', { skip: asRoot }, async () => {
  const capabilities = async () => (await fetch(base + '/capabilities')).json() as Promise<{ atlasPictures?: number }>
  assert.equal((await capabilities()).atlasPictures, 1)
  const url = process.env.ATLAS_GATEWAY_URL!
  try {
    delete process.env.ATLAS_GATEWAY_URL
    assert.ok(!('atlasPictures' in await capabilities()))
  } finally { process.env.ATLAS_GATEWAY_URL = url }
})

test('malformed picture credentials are refused without echoing them', { skip: asRoot }, async () => {
  for (const atlasPictures of [null, PASS, {}, { token: PASS }, { pass: TOKEN }, { pass: 1 }, { pass: PASS, extra: true },
    { pass: PASS.slice(1) }, { pass: PASS.slice(0, -1) }, { pass: PASS + 'a' }, { pass: PASS + '\n' },
    { pass: PASS.replace('pic-', '+') }, { pass: PASS.replace('pic-', 'a'.repeat(441)) }]) {
    assert.deepEqual(await submit({ atlasPictures }), { status: 400, body: { error: 'atlasPictures is not valid' } })
  }
})

test('picture passes are masked at every split, including both length limits', () => {
  assert.equal(picturePass(undefined), undefined)
  for (const size of [1, 440]) {
    const pass = `apic_${'a'.repeat(size)}.${'x'.repeat(43)}`
    assert.equal(picturePass({ pass }), pass)
    assert.equal(redact('picture ' + pass), 'picture ***')
    assert.equal(redact('ATLAS_PICTURE_PASS=' + pass), 'ATLAS_PICTURE_PASS=***')
    for (let i = 0; i <= pass.length; i++) {
      const mask = tokenMasker(pass)
      assert.equal(mask(pass.slice(0, i)) + mask(pass.slice(i), true), '***')
    }
  }
})

test('live frames and recordings prefer a task token and fall back to the picture pass', async () => {
  for (const token of [undefined, TOKEN]) {
    const { env } = atlasLaunch('codex', { token, pass: PASS }, 'http://gw/mcp')
    const auth: (string | null)[] = []
    const sender = gatewaySender('http://gw', mediaToken(env)!, async (_, init) => {
      auth.push(new Headers(init?.headers).get('authorization'))
      return new Response(null, { headers: { 'x-record': '1' } })
    })
    assert.deepEqual(await sender.live(Buffer.from('frame')), { record: true })
    assert.ok(await sender.keep(Buffer.from('video'), 'video/webm', 'Tests', 'recording'))
    assert.deepEqual(auth, Array(2).fill('Bearer ' + (token ?? PASS)))
  }
})

test('a pass is withheld without a gateway', () => {
  assert.deepEqual(atlasLaunch('codex', { pass: PASS }, null), { args: [], env: {} })
})

test('restarting from a stored task works without either credential', { skip: asRoot }, async () => {
  const { body } = await submit({ provider: 'codex', atlasPictures: { pass: PASS }, atlasMcp: { token: TOKEN } })
  const original = await finished(body.taskId!)
  assert.doesNotMatch(JSON.stringify(original), /apic_|pic-123_|zzzzzzzz|eyJ2IjoxfQ/)
  const { insertTask } = await import('../src/db/queries.js')
  const { createEmitter } = await import('../src/agent/stream.js')
  const { runTask } = await import('../src/agent/runner.js')
  const id = original.id + '-restart'
  insertTask({ ...original, id, status: 'queued', log: '' })
  await runTask(getTask(id)!, createEmitter(id))
  const restarted = await finished(id)
  assert.equal(restarted.status, 'completed')
  const seen = JSON.parse((await readFile(out, 'utf8')).trim().split('\n').at(-1)!)
  assert.equal(seen.pass, null)
  assert.equal(seen.token, null)
  assert.match(restarted.log, /Atlas tools: off/)
})
