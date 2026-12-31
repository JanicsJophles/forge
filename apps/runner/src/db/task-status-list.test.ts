import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { readTaskStatusList, readTaskPreviewList } from './task-projection.js'

test('status list keeps the unfinished task beside the newest 20 finished ones, without loading large logs or prompts', () => {
  const queries: string[] = []
  const db = new Database(':memory:', { verbose: sql => queries.push(String(sql)) })
  try {
    db.exec(`CREATE TABLE tasks(id, repo, status, created_at, started_at, completed_at, provider, log, prompt)`)
    const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 22; i++) {
      insert.run(`task-${i}`, '/opt/repos/brain', i === 0 ? 'running' : 'completed',
        `2026-11-23T20:${String(i).padStart(2, '0')}:00Z`, null, null, 'codex',
        i === 0 ? '😀'.repeat(1_100_000) : '', 'private prompt')
    }
    queries.length = 0
    const rows = readTaskStatusList(db)
    assert.equal(rows.length, 21)
    assert.equal(rows[0].id, 'task-21')
    assert.equal(rows[0].repo, '/opt/repos/brain')
    assert.equal(rows.at(-1)?.status, 'running')
    assert.equal(rows[0].provider, 'codex')
    assert.equal(rows[0].read_projection_version, 1)
    assert.equal(rows.at(-1)?.id, 'task-0')
    assert.equal(rows.at(-2)?.id, 'task-2')
    assert.doesNotMatch(queries.at(-1)!, /\blog\b|\bprompt\b|SELECT\s+\*/i)
    assert.match(queries.at(-1)!, /LIMIT 20/)
    assert.ok(Buffer.byteLength(JSON.stringify(rows)) < 10_000)
    assert.ok(!JSON.stringify(rows).includes('private prompt'))
  } finally { db.close() }
})

test('status list supports empty results and legacy schemas without a provider', () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE tasks(id, repo, status, created_at, started_at, completed_at)')
    assert.deepEqual(readTaskStatusList(db), [])
    db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?)').run('one', 'brain', 'failed', 'created', 'started', 'finished')
    assert.deepEqual(readTaskStatusList(db), [{ id: 'one', repo: 'brain', status: 'failed', createdAt: 'created', startedAt: 'started', completedAt: 'finished', read_projection_version: 1 }])
  } finally { db.close() }
})

test('preview list stays bounded and newest-first on legacy schemas without a provider', () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE tasks(id, repo, branch, status, created_at, started_at, completed_at, commit_sha, prompt, error_message, log)')
    assert.deepEqual(readTaskPreviewList(db), [])
    const insert = db.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)')
    for (let i = 0; i < 21; i++) insert.run(`task-${i}`, '/opt/repos/brain', 'main', 'failed',
      `2026-11-23T20:${String(i).padStart(2,'0')}:00Z`, '🧠'.repeat(900), '😀'.repeat(2000), 'large log'.repeat(100_000))
    const rows = readTaskPreviewList(db)
    assert.equal(rows.length, 20)
    assert.equal(rows[0].id, 'task-20')
    assert.equal(rows.at(-1)?.id, 'task-1')
    assert.equal(rows[0].prompt, '🧠'.repeat(256))
    assert.equal(rows[0].prompt_truncated, true)
    assert.equal(rows[0].errorMessage, '😀'.repeat(1024))
    assert.equal(rows[0].log, undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(rows)) < 120_000)
  } finally { db.close() }
})

test('preview list keeps what was asked when Atlas put its branch steps in front', () => {
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE tasks(id, repo, branch, status, created_at, started_at, completed_at, commit_sha, prompt, error_message, log)')
    const insert = db.prepare(`INSERT INTO tasks VALUES (?, 'r', 'main', 'running', ?, NULL, NULL, NULL, ?, NULL, '')`)
    const steps = `BRANCH SETUP — set by Atlas. Do this first:\n${'- a step\n'.repeat(200)}- git checkout -b my-branch origin/main`
    insert.run('short', '4', `${steps}\n\nAdd a save button`)
    insert.run('long', '3', `${steps}\n\n${'x'.repeat(300)}`)
    insert.run('steps without an end', '2', 'BRANCH SETUP' + 'y'.repeat(900))
    insert.run('nothing', '1', null)
    const rows = readTaskPreviewList(db)
    assert.deepEqual(rows.map(r => [r.prompt, r.prompt_truncated]), [
      [`${steps}\n\nAdd a save button`, false],
      [`${steps}\n\n${'x'.repeat(256)}`, true],
      ['BRANCH SETUP' + 'y'.repeat(244), true],
      [null, false],
    ])
  } finally { db.close() }
})
