import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import express from 'express'
import { atlasLaunch, atlasUrl, taskToken, tokenMasker } from '../src/agent/atlas.js'
import { redact } from '../src/agent/redact.js'

const TOKEN = `atask_${'eyJ2IjoxfQ'.repeat(12)}.${'s'.repeat(43)}`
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
    const { args, env } = atlasLaunch(provider, TOKEN, 'http://gw/mcp')
    assert.deepEqual(env, { ATLAS_TASK_TOKEN: TOKEN })
    assert.ok(!args.join(' ').includes('atask_'))
    assert.deepEqual(atlasLaunch(provider, undefined, 'http://gw/mcp'), { args: [], env: {} })
    assert.deepEqual(atlasLaunch(provider, TOKEN, null), { args: [], env: {} })
  }
  const config = await readFile(atlasLaunch('claude', TOKEN, 'http://gw/mcp').args[1], 'utf8')
  assert.ok(!config.includes('atask_'))
  assert.equal(JSON.parse(config).mcpServers.atlas.headers.Authorization, 'Bearer ${ATLAS_TASK_TOKEN}')
  const file = atlasLaunch('claude', TOKEN, 'http://gw/mcp').args[1]
  await unlink(file)
  assert.ok((await readFile(atlasLaunch('claude', TOKEN, 'http://gw/mcp').args[1], 'utf8')).includes('http://gw/mcp'))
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
require('node:fs').appendFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), token: process.env.ATLAS_TASK_TOKEN ?? null }) + '\\n')
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'my token is ' + process.env.ATLAS_TASK_TOKEN }] } }))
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
    ATLAS_GATEWAY_URL: 'http://127.0.0.1:9', ATLAS_TASK_TOKEN: 'left-over-from-the-service',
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

  test(`${provider}: a task without one runs as before, with no token from the service`, { skip: asRoot }, async () => {
    const { body } = await submit({ provider })
    const task = await finished(body.taskId!)
    const seen = JSON.parse((await readFile(out, 'utf8')).trim().split('\n').at(-1)!)
    assert.equal(seen.token, null)
    assert.ok(!seen.argv.join(' ').includes('mcp'))
    assert.match(task.log, /Atlas tools: off/)
  })
}

test('a bad token is refused before a task exists, and support is announced', { skip: asRoot }, async () => {
  assert.deepEqual(await submit({ atlasMcp: { token: 'nope' } }), { status: 400, body: { error: 'atlasMcp is not valid' } })
  assert.equal((await (await fetch(`${base}/capabilities`)).json() as { atlasMcp?: number }).atlasMcp, 1)
})
