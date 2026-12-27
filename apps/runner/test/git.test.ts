import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'forge-git-')))
const root = join(base, 'repos')
const repo = join(root, 'app')
mkdirSync(repo, { recursive: true })
process.env.ALLOWED_REPO_PATHS = root
const { gitCommit, prepareCheckout, getCurrentBranch } = await import('../src/agent/git.js')
const me = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 }

const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo })
g('init', '-q', '-b', 'main')
writeFileSync(join(repo, 'a.txt'), 'one\n')
g('add', 'a.txt')
g('commit', '-qm', 'init')
g('config', 'user.name', 't')
g('config', 'user.email', 't@t')

test('a commit message is an argument, never shell', { skip: me.uid === 0 }, () => {
  const marker = join(base, 'pwned')
  writeFileSync(join(repo, 'a.txt'), 'two\n')
  const sha = gitCommit(repo, `[forge] $(touch ${marker}) \`touch ${marker}\` "; touch ${marker}`, me)
  assert.match(sha, /^[0-9a-f]{40}$/)
  assert.equal(existsSync(marker), false)
  assert.equal(getCurrentBranch(repo, me), 'main')
})

test('git refuses to run as root', () => {
  assert.throws(() => getCurrentBranch(repo, { uid: 0, gid: 0 }), /non-root/)
})

test('the ownership pass refuses a path outside ALLOWED_REPO_PATHS', async () => {
  await assert.rejects(prepareCheckout(join(root, '..'), {}, me), /ALLOWED_REPO_PATHS/)
  await assert.rejects(prepareCheckout(`${repo}$(id)`, {}, me), /ALLOWED_REPO_PATHS/)
})

test('checkout preparation brings the clone up to date', { skip: me.uid === 0 }, async () => {
  const clone = join(root, 'clone')
  execFileSync('git', ['clone', '-q', repo, clone])
  writeFileSync(join(repo, 'a.txt'), 'three\n')
  g('commit', '-qam', 'three')
  assert.equal(await prepareCheckout(clone, {}, me), 'main')
  assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: clone, encoding: 'utf8' }).trim(), 'three')
})

test('a connection that never answers does not freeze the runner, and the fetch ends by itself', { skip: me.uid === 0 }, async () => {
  // Takes the call and says nothing, as GitHub did on Dec 25.
  const open: Socket[] = []
  const silent = createServer((socket) => void open.push(socket.on('error', () => {})))
  await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done))
  const clone = join(root, 'stuck')
  execFileSync('git', ['clone', '-q', repo, clone])
  execFileSync('git', ['remote', 'set-url', 'origin', `http://127.0.0.1:${(silent.address() as AddressInfo).port}/x.git`], { cwd: clone })
  let beats = 0
  const heart = setInterval(() => beats++, 50)
  try {
    await assert.rejects(prepareCheckout(clone, { base: 'main' }, { ...me, timeout: 1_000 }), /fetch failed/)
    assert.ok(beats >= 10, `the runner answered ${beats} times meanwhile`)
  } finally {
    clearInterval(heart)
    for (const s of open) s.destroy()
    silent.close()
  }
})
