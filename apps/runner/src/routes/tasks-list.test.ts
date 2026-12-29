import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import express from 'express'

test('task lists retain unfinished work and the newest 20 finished tasks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'forge-list-'))
  process.env.DATA_DIR = process.env.ALLOWED_REPO_PATHS = dir
  const { db } = await import('../db/schema.js')
  const { tasksRouter } = await import('./tasks.js')
  const server = express().use('/tasks', tasksRouter).listen(0, '127.0.0.1')
  t.after(async () => {
    server.close()
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => server.once('listening', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks`
  const insert = db.prepare(`INSERT INTO tasks(id, repo, branch, prompt, log, status, created_at)
    VALUES (?, 'repo', 'main', ?, 'private log', ?, ?)`)
  function add(id: string, status: string, time: number) {
    insert.run(id, 'x'.repeat(300), status, new Date(time).toISOString())
  }
  add('old', 'running', 0)
  // Atlas reports recoveryRequired. SQLite accepts statuses beyond the runner's TaskStatus.
  add('recovery', 'recoveryRequired', 1)
  for (let i = 1; i <= 25; i++) add(String(i), i % 2 ? 'completed' : 'failed', i * 10)
  add('queued', 'queued', 235)
  const finished = Array.from({ length: 20 }, (_, i) => String(25 - i))
  const expected = [...finished.slice(0, 2), 'queued', ...finished.slice(2), 'recovery', 'old']

  for (const view of ['', '?view=status', '?view=list']) {
    await t.test('/tasks' + view, async () => {
      const response = await fetch(url + view)
      assert.equal(response.status, 200)
      const rows = await response.json() as Record<string, unknown>[]
      assert.deepEqual(rows.map(row => row.id), expected)
      assert.ok(rows.every(row => !('log' in row)))
      assert.equal(rows[0].prompt, view === '?view=status' ? undefined : 'x'.repeat(view ? 256 : 300))
      if (view === '?view=list') {
        assert.equal(rows[0].prompt_truncated, true)
        assert.equal(rows[0].log_truncated, true)
      }
    })
  }

  const detail = await (await fetch(url + '/old')).json() as Record<string, unknown>
  assert.equal(detail.log, 'private log')
})
