import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import express from 'express'
import type { AgentTask } from '@forge/shared'

const asRoot = userInfo().uid === 0
let root: string
let url: string
let close: () => Promise<void>
let getEmitter: typeof import('../src/agent/stream.js').getEmitter

before(async () => {
  if (asRoot) return
  root = realpathSync(mkdtempSync(join(tmpdir(), 'forge-checkout-')))
  const fake = join(root, 'claude')
  writeFileSync(fake, `#!/bin/sh
set -e
for prompt do :; done
case "$prompt" in
  hold-*)
    touch "$PWD.$prompt.started"
    until [ -f "$PWD.$prompt.release" ]; do sleep 0.02; done
    ;;
  *)
    git symbolic-ref --short HEAD > "$PWD.started"
    git rev-parse HEAD >> "$PWD.started"
    ;;
esac
echo '{"type":"result","subtype":"success","result":"done"}'
`, { mode: 0o755 })
  Object.assign(process.env, {
    DATA_DIR: join(root, 'data'), ALLOWED_REPO_PATHS: root, WORKSPACE_ROOT: root,
    CLAUDE_RUN_USER: userInfo().username, FORGE_CLAUDE_COMMAND: fake, AUTO_COMMIT: 'false', MAX_CONCURRENT_TASKS: '3',
  })
  const stream = await import('../src/agent/stream.js')
  getEmitter = stream.getEmitter
  const { db } = await import('../src/db/schema.js')
  const { tasksRouter } = await import('../src/routes/tasks.js')
  const app = express()
  app.use(express.json())
  app.use('/tasks', tasksRouter)
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tasks`
  close = async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    db.close()
  }
})

after(async () => {
  if (asRoot) return
  await close?.()
  if (root) rmSync(root, { recursive: true, force: true })
})

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fixture(name: string) {
  const upstream = join(root, `${name}-upstream`)
  const repo = join(root, name)
  git(root, 'init', '-q', '-b', 'trunk', upstream)
  writeFileSync(join(upstream, 'file'), 'first\n')
  git(upstream, 'add', 'file')
  const old = new Date(Date.now() - 49.1 * 86400_000).toISOString()
  execFileSync('git', ['-C', upstream, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'first'],
    { env: { ...process.env, GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old } })
  git(root, 'clone', '-q', upstream, repo)
  return { repo, upstream }
}

function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content + '\n')
  git(repo, 'add', file)
  git(repo, 'commit', '-qm', content)
  return git(repo, 'rev-parse', 'HEAD')
}

async function submit(input: object): Promise<string> {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'test', ...input }),
  })
  assert.equal(response.status, 201)
  const { taskId } = await response.json() as { taskId: string }
  return taskId
}

async function waitFor<T>(read: () => Promise<T | undefined>, failure: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const result = await read()
    if (result !== undefined) return result
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(failure)
}

async function run(input: object): Promise<AgentTask> {
  const taskId = await submit(input)
  return waitFor(async () => {
    const task = await (await fetch(`${url}/${taskId}`)).json() as AgentTask
    if (task.status === 'completed' || task.status === 'failed') return task
  }, 'the task never ended')
}

function assertStarted(task: AgentTask, branch: string, sha: string) {
  assert.equal(task.status, 'completed', task.errorMessage)
  assert.equal(task.branch, branch)
  assert.equal(readFileSync(`${task.repo}.started`, 'utf8'), `${branch}\n${sha}\n`)
}

function assertRefused(task: AgentTask, reason: RegExp) {
  assert.equal(task.status, 'failed')
  assert.equal(task.startedAt, undefined)
  assert.equal(existsSync(`${task.repo}.started`), false)
  assert.ok(task.errorMessage?.includes(task.repo))
  assert.match(task.errorMessage, reason)
  assert.equal(task.log, `${task.errorMessage}\n`)
}

test('a copy already at the remote default tip starts', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('fresh')
  assertStarted(await run({ repo }), 'trunk', git(upstream, 'rev-parse', 'HEAD'))
})

test('a stale clean copy fast-forwards before the agent starts', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('stale')
  const tip = commit(upstream, 'file', 'remote update')
  assertStarted(await run({ repo }), 'trunk', tip)
  assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'remote update\n')
})

test('a copy that already contains the remote tip starts with its local commit', { skip: asRoot }, async () => {
  const { repo } = fixture('ahead')
  const local = commit(repo, 'local', 'local update')
  assertStarted(await run({ repo }), 'trunk', local)
})

test('a stale copy with edits fails without overwriting the file', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('dirty')
  writeFileSync(join(repo, 'file'), 'local edit\n')
  commit(upstream, 'file', 'remote edit')
  assertRefused(await run({ repo }), /local changes prevent updating branch "trunk"/)
  assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'local edit\n')
})

test('an unfinished merge fails before fetch or spawn, with the copy untouched', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('merging')
  git(repo, 'switch', '-qc', 'side')
  commit(repo, 'file', 'side edit')
  git(repo, 'switch', '-q', 'trunk')
  commit(repo, 'file', 'local edit')
  assert.throws(() => git(repo, 'merge', 'side'), /Command failed/)
  commit(upstream, 'file', 'remote edit')
  const files = ['file', '.git/index', '.git/HEAD', '.git/MERGE_HEAD', '.git/MERGE_MSG', '.git/ORIG_HEAD']
  const snapshot = () => files.map(file => readFileSync(join(repo, file)))
  const before = snapshot()
  const refs = git(repo, 'show-ref')
  assertRefused(await run({ repo }), /because a merge is unfinished\.$/)
  assert.deepEqual(snapshot(), before)
  assert.equal(git(repo, 'show-ref'), refs)
  assert.equal(existsSync(join(repo, '.git/FETCH_HEAD')), false)
})

test('a failed fetch stops the task even when the cached remote tip matches', { skip: asRoot }, async () => {
  const { repo } = fixture('offline')
  git(repo, 'remote', 'set-url', 'origin', join(root, 'missing'))
  const before = git(repo, 'rev-parse', 'HEAD')
  assertRefused(await run({ repo, baseBranch: 'trunk' }), /commit is 49 days old.*fetch failed for branch "trunk"/)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before)
})

test('a follow-up starts on its own branch and keeps its unpushed commit and edits', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('follow-up')
  git(repo, 'switch', '-qc', 'fix/previous-task')
  const ownCommit = commit(repo, 'own', 'previous task')
  writeFileSync(join(repo, 'own'), 'in-progress edit\n')
  const tip = commit(upstream, 'file', 'new base')
  assertStarted(await run({ repo, branch: 'fix/previous-task', autoCommit: false }), 'fix/previous-task', ownCommit)
  assert.equal(readFileSync(join(repo, 'own'), 'utf8'), 'in-progress edit\n')
  assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/trunk'), tip)
})

test('the task starts from its named base even when the copy is on another branch', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('named-base')
  git(upstream, 'switch', '-qc', 'release')
  const tip = commit(upstream, 'release', 'release update')
  assertStarted(await run({ repo, baseBranch: 'release' }), 'release', tip)
})

test('a diverged local branch fails with its unpushed commit intact', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('diverged')
  const local = commit(repo, 'local', 'local update')
  commit(upstream, 'remote', 'remote update')
  assertRefused(await run({ repo }), /commits cannot be safely brought up to date/)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), local)
  assert.equal(git(repo, 'status', '--porcelain'), '')
})

test('naming the base or default branch still requires the fetched tip of that branch', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('explicit-default')
  git(upstream, 'branch', 'release')
  const defaultTip = commit(upstream, 'file', 'default branch update')
  assertStarted(await run({ repo, branch: 'trunk', baseBranch: 'release' }), 'trunk', defaultTip)

  const release = fixture('explicit-base')
  for (const copy of [release.repo, release.upstream]) git(copy, 'switch', '-qc', 'release')
  const local = commit(release.repo, 'local', 'local update')
  commit(release.upstream, 'file', 'base branch update')
  assertRefused(await run({ repo: release.repo, branch: 'release', baseBranch: 'release' }),
    /commits cannot be safely brought up to date with branch "release"/)
  assert.equal(git(release.repo, 'rev-parse', 'HEAD'), local)
})

test('tasks share a current copy and block changes until its last user ends', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('shared')
  git(repo, 'branch', 'side')
  const originalTip = git(repo, 'rev-parse', 'HEAD')
  const first = 'hold-first'
  const second = 'hold-second'
  const finished: Promise<unknown>[] = []
  const release = (prompt: string) => writeFileSync(`${repo}.${prompt}.release`, '')
  const busy = /because another task is using this copy\.$/

  try {
    for (const id of await Promise.all([first, second].map(prompt => submit({ repo, branch: 'trunk', prompt })))) {
      const emitter = getEmitter(id)
      assert.ok(emitter, 'the task ended before it could share the copy')
      finished.push(once(emitter, 'done'))
    }
    await waitFor(async () => [first, second].every(prompt => existsSync(`${repo}.${prompt}.started`)) || undefined,
      'both tasks never started in the shared copy')
    assertRefused(await run({ repo, branch: 'side' }), busy)
    assert.equal(git(repo, 'branch', '--show-current'), 'trunk')

    release(first)
    await finished[0]
    const tip = commit(upstream, 'file', 'shared branch update')
    assertRefused(await run({ repo, branch: 'trunk' }), busy)
    assert.equal(git(repo, 'rev-parse', 'HEAD'), originalTip)

    release(second)
    await finished[1]
    assertStarted(await run({ repo, branch: 'trunk' }), 'trunk', tip)
  } finally {
    release(first)
    release(second)
    await Promise.all(finished)
  }
})

test('a branch this copy never had starts from origin, and a new name from the latest base', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('unknown-branch')
  git(upstream, 'switch', '-qc', 'theirs')
  const theirs = commit(upstream, 'theirs', 'their work')
  git(upstream, 'switch', '-q', 'trunk')
  const tip = commit(upstream, 'file', 'remote update')
  assertStarted(await run({ repo, branch: 'theirs' }), 'theirs', theirs)
  assertStarted(await run({ repo, branch: 'brand-new' }), 'brand-new', tip)
  assertStarted(await run({ repo, branch: 'HEAD' }), 'trunk', tip)
})

test('a leftover untracked file does not stop an update, and is never overwritten', { skip: asRoot }, async () => {
  const { repo, upstream } = fixture('leftover')
  writeFileSync(join(repo, 'notes'), 'mine\n')
  const tip = commit(upstream, 'file', 'remote update')
  assertStarted(await run({ repo }), 'trunk', tip)
  rmSync(`${repo}.started`)
  commit(upstream, 'notes', 'theirs')
  assertRefused(await run({ repo }), /could not safely update/)
  assert.equal(readFileSync(join(repo, 'notes'), 'utf8'), 'mine\n')
})
