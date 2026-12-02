import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { AgentTask } from '@forge/shared'
import type { AtlasConfig, TaskCaptureInput } from './atlas.js'

const dir = mkdtempSync(join(tmpdir(), 'forge-atlas-capture-'))
process.env.DATA_DIR = dir
process.env.ALLOWED_REPO_PATHS = dir
const { runTask } = await import('./runner.js')
const { insertTask, getTask } = await import('../db/queries.js')
const { createEmitter } = await import('./stream.js')
const { db } = await import('../db/schema.js')
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })

// An enabled Atlas config pointing at a non-existent entrypoint: prepareAtlasLaunch
// degrades gracefully (no temp file written), but the preamble still prepends and
// the end-of-task capture still runs — exactly the behaviour under test.
function enabledAtlas(overrides: Partial<AtlasConfig> = {}): AtlasConfig {
  return {
    enabled: true,
    nodeCommand: '/bin/node',
    entrypoint: join(dir, 'missing-brain-mcp.mjs'),
    mode: 'full',
    captureProject: 'forge-tests',
    preamble: 'ATLAS-PREAMBLE',
    ...overrides,
  }
}

function fakeChild() {
  const child = new EventEmitter() as any
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stdin.end = () => {}
  child.kill = () => true
  return child
}

const baseDeps = {
  executionIdentity: (() => ({})) as any,
  gitPull: () => {},
  gitCommit: () => 'sha',
  setTimeout: ((callback: () => void) => ({ callback, unref() {} })) as any,
  clearTimeout: (() => {}) as any,
}

function makeTask(id: string): AgentTask {
  return {
    id, repo: dir, branch: 'feature/x', prompt: 'do the thing',
    provider: 'claude', status: 'queued', log: '',
    createdAt: new Date().toISOString(), autoCommit: false,
  }
}

test('Atlas capture records a completed task with extracted PR URLs and the preamble', async () => {
  const task = makeTask('cap-complete')
  insertTask(task)
  const emitter = createEmitter(task.id)
  const events: { type: string; data: string }[] = []
  emitter.on('event', event => events.push(event))
  const child = fakeChild()
  let spawnedArgs: string[] = []
  const captures: { cfg: AtlasConfig; input: TaskCaptureInput }[] = []

  await runTask(task, emitter, {
    ...baseDeps,
    atlas: enabledAtlas(),
    spawn: ((_command: string, args: string[]) => { spawnedArgs = args; return child }) as any,
    recordTaskNode: async (cfg: AtlasConfig, input: TaskCaptureInput) => {
      captures.push({ cfg, input })
      return { ok: true, id: 'node-1' }
    },
  })

  // The agent receives the preamble prepended to (not replacing) the task prompt.
  const delivered = spawnedArgs[spawnedArgs.length - 1]
  assert.ok(delivered.startsWith('ATLAS-PREAMBLE'))
  assert.ok(delivered.endsWith('do the thing'))
  // A missing entrypoint degrades gracefully and is surfaced in the task log.
  assert.ok(events.some(e => e.type === 'log' && e.data.includes('Brain tools unavailable')))

  child.stdout.emit('data', Buffer.from(
    'opened https://github.com/acme/forge/pull/12 and https://github.com/acme/forge/pull/12\n'))
  child.stdout.emit('data', Buffer.from('also https://github.com/acme/forge/pull/34\n'))
  child.emit('close', 0, null)
  // Let the fire-and-forget capture's .then run.
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(getTask(task.id)?.status, 'completed')
  assert.equal(captures.length, 1)
  assert.deepEqual(captures[0].input, {
    taskId: 'cap-complete', repo: dir, branch: 'feature/x', provider: 'claude',
    status: 'completed',
    prUrls: ['https://github.com/acme/forge/pull/12', 'https://github.com/acme/forge/pull/34'],
  })
  assert.equal(captures[0].cfg.captureProject, 'forge-tests')
  assert.ok(getTask(task.id)!.log.includes('Brain capture recorded (node-1)'))
})

test('Atlas capture records a failed task with the skip reason logged', async () => {
  const task = makeTask('cap-failed')
  insertTask(task)
  const emitter = createEmitter(task.id)
  const child = fakeChild()
  const captures: TaskCaptureInput[] = []

  await runTask(task, emitter, {
    ...baseDeps,
    atlas: enabledAtlas(),
    spawn: (() => child) as any,
    recordTaskNode: async (_cfg: AtlasConfig, input: TaskCaptureInput) => {
      captures.push(input)
      return { ok: false, reason: 'no Brain gateway credentials configured' }
    },
  })
  child.emit('close', 1, null)
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(getTask(task.id)?.status, 'failed')
  assert.equal(captures.length, 1)
  assert.equal(captures[0].status, 'failed')
  assert.deepEqual(captures[0].prUrls, [])
  assert.ok(getTask(task.id)!.log.includes('Brain capture skipped: no Brain gateway credentials configured'))
})

test('Atlas capture is skipped when disabled or the dependency is absent', async () => {
  // Disabled config with the dependency present: no capture, no preamble.
  const disabled = makeTask('cap-disabled')
  insertTask(disabled)
  const e1 = createEmitter(disabled.id)
  const c1 = fakeChild()
  let spawnedArgs: string[] = []
  let calls = 0
  await runTask(disabled, e1, {
    ...baseDeps,
    atlas: enabledAtlas({ enabled: false }),
    spawn: ((_command: string, args: string[]) => { spawnedArgs = args; return c1 }) as any,
    recordTaskNode: async () => { calls++; return { ok: true } },
  })
  c1.emit('close', 0, null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(getTask(disabled.id)?.status, 'completed')
  assert.equal(calls, 0)
  assert.equal(spawnedArgs[spawnedArgs.length - 1], 'do the thing')

  // Enabled config but the dependency omitted (lifecycle tests' default): no capture.
  const noDep = makeTask('cap-nodep')
  insertTask(noDep)
  const e2 = createEmitter(noDep.id)
  const c2 = fakeChild()
  await runTask(noDep, e2, {
    ...baseDeps,
    atlas: enabledAtlas(),
    spawn: (() => c2) as any,
  })
  c2.emit('close', 0, null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(getTask(noDep.id)?.status, 'completed')
})
