import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import express from 'express'

test('scoped task starts', async t => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'forge-start-')))
  const repo = path.join(dir, 'one')
  const other = path.join(dir, 'two')
  await mkdir(repo)
  await mkdir(other)
  Object.assign(process.env, {
    DATA_DIR: dir, ALLOWED_REPO_PATHS: dir, WORKSPACE_ROOT: dir, MAX_CONCURRENT_TASKS: '1',
  })
  const { db } = await import('../src/db/schema.js')
  const { postTask, tasksRouter } = await import('../src/routes/tasks.js')
  const launches: string[] = []
  const app = express()
  app.use(express.json())
  app.post('/tasks', (req, res) => postTask(req, res, async task => {
    launches.push(task.id)
    if (req.get('X-Drop-Reply')) res.destroy()
  }))
  app.use('/tasks', tasksRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  t.after(async () => {
    server.close()
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks`
  const key = { startId: 'Start_01', startScope: 'a-b' }
  const body = { ...key, repo, prompt: 'test' }
  async function post(data: object, expected = 201) {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    })
    const result = await response.json()
    assert.equal(response.status, expected, JSON.stringify(result))
    return result
  }
  async function get(query: Record<string, string>, expected = 200) {
    const response = await fetch(url + '?' + new URLSearchParams(query))
    assert.equal(response.status, expected)
    return response.json()
  }
  const finish = () => db.prepare("UPDATE tasks SET status = 'completed' WHERE status = 'queued'").run()

  await t.test('same response while full and after completion, conflicts never launch', async () => {
    const first = await post(body)
    assert.deepEqual(first, { taskId: launches[0] })
    assert.deepEqual(await post(body), first)
    await post({ ...body, startScope: 'other' }, 429)
    await post({ ...body, prompt: 'different' }, 409)
    await post({ ...body, repo: other }, 409)
    finish()
    assert.deepEqual(await post(body), first)
    assert.equal(launches.length, 1)
  })

  await t.test('simultaneous requests in another scope launch once and lookup is scoped', async () => {
    const second = { ...body, startScope: 'B' }
    assert.deepEqual(await get({ ...key, startScope: 'B' }), [])
    const [a, b] = await Promise.all([post(second), post(second)])
    assert.deepEqual(a, b)
    assert.notEqual(a.taskId, launches[0])
    assert.deepEqual(launches.slice(1), [a.taskId])
    const rows = await get({ ...key, startScope: 'B' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, a.taskId)
    assert.equal(rows[0].startScope, 'B')
    assert.equal(rows[0].startId, key.startId)
    for (const view of ['status', 'list']) {
      const filtered = await get({ ...key, view })
      assert.deepEqual(filtered.map(row => row.id), [launches[0]])
      assert.equal(filtered[0].log, undefined)
    }
  })

  await t.test('a fresh process reconciles a queued start and recognizes the retry', async () => {
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import { admitTask, getTask } from '${new URL('../src/db/queries.ts', import.meta.url)}'
      const task = getTask('${launches[1]}')
      assert.equal(task.status, 'failed')
      assert.deepEqual(admitTask.immediate({ ...task, id: 'retry' }, 1),
        { kind: 'repeat', taskId: task.id })
    `])
    assert.deepEqual(await post({ ...body, startScope: 'B' }), { taskId: launches[1] })
    assert.equal(launches.length, 2)
  })

  await t.test('workspace comparison uses the requested name', async () => {
    const request = { ...key, startId: 'work-123', prompt: 'test', workspace: { repo: 'one', base: 'main' } }
    const first = await post(request)
    assert.deepEqual(await post(request), first)
    await post({ ...request, workspace: { repo: 'two', base: 'main' } }, 409)
    assert.equal(launches.length, 3)
    finish()
  })

  await t.test('invalid keys are rejected on both routes', async () => {
    for (const query of [
      { startId: key.startId }, { ...key, startId: 'short' }, { ...key, startId: 'invalid!' },
      { ...key, startId: 'x'.repeat(101) }, { ...key, startScope: '' },
      { ...key, startScope: 'a/b' }, { ...key, startScope: 'x'.repeat(101) },
    ]) {
      await post({ repo, prompt: 'test', ...query }, 400)
      await get(query, 400)
    }
    assert.equal(launches.length, 3)
  })

  await t.test('capability is advertised and unkeyed starts stay independent', async () => {
    assert.equal((await (await fetch(url + '/capabilities')).json()).startIds, 1)
    const legacy = { repo, prompt: 'test' }
    const first = await post(legacy)
    finish()
    assert.notDeepEqual(await post(legacy), first)
    assert.equal((await get({})).length, 5)
  })

  await t.test('a lost follow-up reply survives restart, lookup and concurrent retry', async () => {
    finish()
    const follow = { ...body, startId: 'follow_01', branch: 'topic', prompt: 'continue' }
    const before = launches.length
    await assert.rejects(fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Drop-Reply': 'yes' },
      body: JSON.stringify(follow),
    }), TypeError)
    assert.equal(launches.length, before + 1)
    const taskId = launches[before]
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import express from 'express'
      import { tasksRouter, postTask } from '${new URL('../src/routes/tasks.ts', import.meta.url)}'
      const app = express()
      let launches = 0
      app.use(express.json())
      app.post('/tasks', (req, res) => postTask(req, res, async () => { launches++ }))
      app.use('/tasks', tasksRouter)
      const server = app.listen(0, '127.0.0.1')
      await new Promise(resolve => server.once('listening', resolve))
      const url = 'http://127.0.0.1:' + server.address().port + '/tasks'
      const follow = ${JSON.stringify(follow)}
      const rows = await (await fetch(url + '?' + new URLSearchParams({
        startId: follow.startId, startScope: follow.startScope,
      }))).json()
      assert.deepEqual(rows.map(row => [row.id, row.status]), [['${taskId}', 'failed']])
      await Promise.all([1, 2].map(async () => {
        const response = await fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(follow),
        })
        assert.deepEqual(await response.json(), { taskId: '${taskId}' })
      }))
      assert.equal(launches, 0)
      server.close()
    `], { timeout: 10000 })
  })

  const unknown = { error: 'start outcome unknown' }
  await t.test('an uncommitted start is never reported absent', async () => {
    const pending = { ...key, startId: 'locked_1' }
    const writer = new Database(db.name)
    const timeout = db.pragma('busy_timeout', { simple: true })
    try {
      db.pragma('busy_timeout = 10')
      writer.exec('BEGIN IMMEDIATE')
      writer.prepare(`INSERT INTO tasks (id, repo, branch, prompt, start_scope, start_id)
        VALUES ('pending', ?, '', 'test', ?, ?)`).run(repo, pending.startScope, pending.startId)
      assert.equal((await get(key))[0].id, launches[0])
      for (const view of ['status', 'list', 'detail']) {
        assert.deepEqual(await get({ ...pending, view }, 503), unknown)
      }
      writer.exec('COMMIT')
      assert.deepEqual((await get(pending)).map(row => row.id), ['pending'])
    } finally {
      writer.close()
      db.pragma('busy_timeout = ' + timeout)
    }
  })

  await t.test('a blocked admission returns unknown and launches nothing', async () => {
    const writer = new Database(db.name)
    const before = launches.length
    const timeout = db.pragma('busy_timeout', { simple: true })
    try {
      db.pragma('busy_timeout = 10')
      writer.exec('BEGIN IMMEDIATE')
      assert.deepEqual(await post({ ...body, startId: 'blocked_1' }, 503), unknown)
    } finally {
      writer.close()
      db.pragma('busy_timeout = ' + timeout)
    }
    assert.equal(launches.length, before)
    assert.deepEqual(await get({ ...key, startId: 'blocked_1' }), [])
  })

  await t.test('a matching record without a usable task id is not a miss', async () => {
    db.prepare(`INSERT INTO tasks (id, repo, branch, prompt, start_scope, start_id)
      VALUES (NULL, ?, '', 'test', ?, 'broken_1')`).run(repo, key.startScope)
    assert.deepEqual(await get({ ...key, startId: 'broken_1' }, 503), unknown)
    assert.deepEqual(await post({ ...body, startId: 'broken_1' }, 503), unknown)
  })

  await t.test('unreadable records return unknown', async () => {
    db.exec('ALTER TABLE tasks RENAME TO unavailable')
    try {
      assert.deepEqual(await get(key, 503), unknown)
    } finally {
      db.exec('ALTER TABLE unavailable RENAME TO tasks')
    }
  })
})
