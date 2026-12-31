import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import express from 'express'

test('a task runs on the model that was picked, keeps it, and refuses one the runner does not offer', async () => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'forge-model-')))
  const repo = path.join(dir, 'repo')
  const argv = path.join(dir, 'argv')
  const fake = path.join(dir, 'claude')
  const upstream = path.join(dir, 'upstream')
  execFileSync('git', ['init', '-q', '-b', 'main', upstream])
  execFileSync('git', ['-C', upstream, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first'])
  execFileSync('git', ['clone', '-q', upstream, repo])
  await writeFile(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\necho '{"type":"result","subtype":"success","result":"done","is_error":false}'\n`)
  await chmod(fake, 0o755)
  Object.assign(process.env, {
    DATA_DIR: path.join(dir, 'data'), ALLOWED_REPO_PATHS: dir, CLAUDE_RUN_USER: userInfo().username,
    FORGE_CLAUDE_COMMAND: fake, AUTO_COMMIT: 'false',
  })
  const { db } = await import('../src/db/schema.js')
  const { tasksRouter } = await import('../src/routes/tasks.js')
  const app = express()
  app.use(express.json())
  app.use('/tasks', tasksRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks`
  const get = async (url: string) => (await fetch(url)).json() as Promise<any>
  const post = (body: object) => fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repo, prompt: 'the work', ...body }),
  })
  const finished = async (response: Response) => {
    const { taskId } = await response.json() as { taskId: string }
    for (let i = 0; i < 100; i++) {
      const task = await get(`${base}/${taskId}?view=detail`)
      if (task.status === 'completed' || task.status === 'failed') return task
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('the task never ended')
  }
  try {
    assert.deepEqual((await get(`${base}/capabilities`)).models.claude,
      ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'])

    const picked = await finished(await post({ model: 'claude-fable-5-2' }))
    assert.equal(picked.status, 'completed')
    assert.equal(picked.model, 'claude-fable-5-2')
    const args = (await readFile(argv, 'utf8')).trim().split('\n')
    assert.equal(args[args.indexOf('--model') + 1], 'claude-fable-5-2')
    assert.equal(args.at(-1), 'the work')
    assert.equal((await get(`${base}?view=list`))[0].model, 'claude-fable-5-2')

    // Nobody picked: the account's own default decides, as before.
    const plain = await finished(await post({}))
    assert.equal(plain.model, null)
    assert.ok(!(await readFile(argv, 'utf8')).includes('--model'))

    for (const [body, words] of [
      [{ model: 'claude-9' }, /model must be one of/],
      [{ model: '--dangerous' }, /model must be one of/],
      [{ model: null }, /model must be one of/],
      [{ model: 'claude-opus-5-6', provider: 'codex' }, /only be picked for Claude Code/],
    ] as const) {
      const refused = await post(body)
      assert.equal(refused.status, 400)
      assert.match((await refused.json() as { error: string }).error, words)
    }
    assert.equal((await get(`${base}?view=status`)).length, 2)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})
