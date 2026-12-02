import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, writeFile, mkdir, realpath } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import path from 'node:path'

// Drive the REAL runTask with a fake `claude` binary (plain-text output, like `claude -p` on main) to prove the
// watchdog kills and settles a task end to end, including the detached process group of a background poll loop.

const FAKE_CLAUDE = `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const fs = require('node:fs')
if (process.env.FAKE_MODE === 'stall') {
  // Print once (so the stall clock starts from real output), then start a Bash-tool-style poll loop in its OWN
  // process group and go silent forever.
  process.stdout.write('working...\\n')
  const loop = spawn('bash', ['-c', 'until false; do sleep 0.2; done'], { detached: true, stdio: 'ignore' })
  fs.writeFileSync(process.env.FAKE_PID_FILE, String(loop.pid))
  setInterval(() => {}, 1000)
} else if (process.env.FAKE_MODE === 'timeout') {
  // Keeps printing forever (never a stall) and never exits — only the wall-clock timeout can stop it.
  setInterval(() => process.stdout.write('still going\\n'), 200)
} else {
  // A short job that prints steadily then exits cleanly.
  let n = 0
  const timer = setInterval(() => {
    process.stdout.write('step ' + ++n + '\\n')
    if (n === 8) { clearInterval(timer); process.exit(0) }
  }, 200)
}
`

let mod: {
  runTask: typeof import('../src/agent/runner.js').runTask
  insertTask: typeof import('../src/db/queries.js').insertTask
  getTask: typeof import('../src/db/queries.js').getTask
}
let repo: string
let dir: string

before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'forge-runner-watchdog-')))
  repo = path.join(dir, 'repo')
  await mkdir(repo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  const fake = path.join(dir, 'fake-claude')
  await writeFile(fake, FAKE_CLAUDE)
  await chmod(fake, 0o755)
  Object.assign(process.env, {
    DATA_DIR: path.join(dir, 'data'),
    ALLOWED_REPO_PATHS: dir,
    CLAUDE_RUN_USER: userInfo().username,
    FORGE_CLAUDE_COMMAND: fake,
    FORGE_KILL_GRACE_MS: '1000',
    AUTO_COMMIT: 'false',
  })
  const runner = await import('../src/agent/runner.js')
  const queries = await import('../src/db/queries.js')
  mod = { runTask: runner.runTask, insertTask: queries.insertTask, getTask: queries.getTask }
})

async function run(
  id: string,
  overrides: { timeoutMinutes?: number; stallMinutes?: number; exitGraceMinutes?: number }
) {
  const task = {
    id,
    repo,
    branch: 'main',
    prompt: 'test',
    status: 'queued' as const,
    log: '',
    createdAt: new Date().toISOString(),
    ...overrides,
  }
  mod.insertTask(task)
  const emitter = new EventEmitter()
  const done = new Promise(resolve => emitter.once('done', resolve))
  await mod.runTask(task, emitter)
  await done
  return mod.getTask(id) as { status: string; errorMessage?: string; log: string }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('a silent agent is killed by the stall watchdog, with its detached poll loop, and the task fails', async () => {
  const pidFile = path.join(dir, 'loop.pid')
  process.env.FAKE_MODE = 'stall'
  process.env.FAKE_PID_FILE = pidFile
  const started = Date.now()
  // stall 1.2s; timeout + grace off.
  const task = await run('stall-1', { stallMinutes: 0.02, timeoutMinutes: 0, exitGraceMinutes: 0 })
  const loopPid = Number((await readFile(pidFile, 'utf8')).trim())
  assert.equal(task.status, 'failed')
  assert.match(String(task.errorMessage), /stalled: no output for/)
  assert.match(task.log, /\[forge\] watchdog: stalled: no output for/)
  assert.ok(Date.now() - started < 20_000)
  assert.equal(alive(loopPid), false, 'the poll loop in its own process group was killed too')
})

test('a task that never exits is stopped by the wall-clock timeout and the task fails', async () => {
  process.env.FAKE_MODE = 'timeout'
  // timeout 1.2s; stall off (it keeps printing).
  const task = await run('timeout-1', { timeoutMinutes: 0.02, stallMinutes: 0, exitGraceMinutes: 0 })
  assert.equal(task.status, 'failed')
  assert.match(String(task.errorMessage), /timed out after/)
  assert.match(task.log, /\[forge\] watchdog: timed out after/)
})

test('a short agent that keeps printing and exits cleanly is never flagged and completes', async () => {
  process.env.FAKE_MODE = 'busy'
  // stall 1.2s but it prints every 0.2s; timeout off so it can finish (~1.6s).
  const task = await run('busy-1', { stallMinutes: 0.02, timeoutMinutes: 0, exitGraceMinutes: 0 })
  assert.equal(task.status, 'completed', task.log)
  assert.doesNotMatch(task.log, /\[forge\] watchdog:/)
})

test('cancelling a running task kills its group and marks it failed', async () => {
  process.env.FAKE_MODE = 'timeout'
  process.env.FAKE_PID_FILE = path.join(dir, 'cancel.pid')
  const { killTask } = await import('../src/agent/runner.js')
  const task = {
    id: 'cancel-1',
    repo,
    branch: 'main',
    prompt: 'test',
    status: 'queued' as const,
    log: '',
    createdAt: new Date().toISOString(),
    timeoutMinutes: 0,
    stallMinutes: 0,
    exitGraceMinutes: 0,
  }
  mod.insertTask(task)
  const emitter = new EventEmitter()
  const done = new Promise(resolve => emitter.once('done', resolve))
  const running = mod.runTask(task, emitter)
  // Give it a moment to spawn, then cancel.
  await new Promise(r => setTimeout(r, 600))
  assert.equal(killTask('cancel-1'), true)
  await running
  await done
  const settled = mod.getTask('cancel-1') as { status: string; errorMessage?: string }
  assert.equal(settled.status, 'failed')
  assert.match(String(settled.errorMessage), /cancelled by request/)
})
