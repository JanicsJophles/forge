import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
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
  app.post('/tasks', (req, res) => postTask(req, res, async task => { launches.push(task.id) }))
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
})
