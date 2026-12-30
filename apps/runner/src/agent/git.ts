import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../config.js'
import { redact } from './redact.js'
import { resolveAllowedRepo } from './repo-path.js'

// The runner itself is root. Every git command here runs as the agent account (uid/gid below) inside a clone
// that agents write, including its .git/config and .git/hooks, so a hook or core.fsmonitor an agent plants can
// only ever run as the agent. No command goes through a shell: arguments are passed as an argv array.
export interface RunOpts {
  uid: number
  gid: number
  env?: NodeJS.ProcessEnv
  /** Stops the command after this many milliseconds. */
  timeout?: number
  raw?: boolean
}

function git(args: string[], cwd: string, opts: RunOpts): string {
  if (!Number.isInteger(opts.uid) || opts.uid === 0) throw new Error('git must run as the non-root agent account')
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    uid: opts.uid,
    gid: opts.gid,
    ...(opts.env ? { env: opts.env } : {}),
  }).trim()
}

/** Runs a command as the agent account (never uid 0, argv only) without blocking the event loop. */
export function execAsAgent(file: string, args: string[], cwd: string, opts: RunOpts): Promise<string> {
  if (!Number.isInteger(opts.uid) || opts.uid === 0) return Promise.reject(new Error(`${file} must run as the non-root agent account`))
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      uid: opts.uid,
      gid: opts.gid,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.timeout ? { timeout: opts.timeout, killSignal: 'SIGKILL' as const } : {}),
    }, (err, stdout, stderr) => {
      if (err?.killed && opts.timeout) reject(new Error(`${file} ${args[0]} got no answer for ${Math.round(opts.timeout / 1000)} seconds`))
      // The message reaches the task log: credentials in it are masked.
      else if (err) reject(new Error(`${file} ${args[0]} failed: ${redact(String(stderr || err.message).trim(), 500)}`))
      else resolve(opts.raw ? stdout : stdout.trim())
    })
  })
}

/** git as the agent account, without blocking the event loop: for fetches and worktree commands. */
export function gitAsync(args: string[], cwd: string, opts: RunOpts): Promise<string> {
  return execAsAgent('git', args, cwd, opts)
}

export function getCurrentBranch(repoPath: string, opts: RunOpts): string {
  return git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath, opts)
}

/**
 * Best-effort: make sure the clone is owned by the agent account. The runner historically ran `git pull` as
 * root, which left root-owned files that later broke the agent's own git add / commit.
 *
 * This chown runs as root, so the path is re-checked right here (a canonical, non-symlink directory inside
 * ALLOWED_REPO_PATHS) and chown never follows a symlink: -P walks the tree physically and -h changes a link
 * itself, so a link an agent plants inside the clone (or swaps in for it) cannot point the chown at /etc.
 */
function ensureRepoOwnership(repoPath: string, opts: RunOpts): void {
  const repo = resolveAllowedRepo(repoPath, config.allowedRepoPaths)
  if (!repo) throw new Error('repo path is not in ALLOWED_REPO_PATHS')
  try {
    execFileSync('chown', ['-R', '-P', '-h', '--', `${opts.uid}:${opts.gid}`, repo], { stdio: 'ignore' })
  } catch {
    // not running as root, or a file vanished mid-walk: neither is a real error
  }
}

const FETCH_TIMEOUT_MS = 60_000
const LOCAL_GIT_TIMEOUT_MS = 10_000

async function defaultBranch(repo: string, opts: RunOpts): Promise<string> {
  const refs = await gitAsync(['ls-remote', '--symref', '--exit-code', 'origin', 'HEAD'], repo,
    { timeout: FETCH_TIMEOUT_MS, ...opts }).catch(() => '')
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(refs)?.[1]
  if (!branch) throw new Error('the default branch could not be read from origin')
  return branch
}

/** Fetch the named branch first in FETCH_HEAD. Mirrors also refresh the other tracking refs for cleanup. */
export async function fetchBranch(repo: string, branch: string, opts: RunOpts, refreshMirror = false): Promise<string> {
  const remoteRef = `refs/remotes/origin/${branch}`
  try {
    await gitAsync(['fetch', '--quiet', ...(refreshMirror ? ['--prune'] : ['--no-prune', '--no-tags']), '--no-prune-tags',
      '--no-recurse-submodules', '--no-auto-gc', '--refmap=', 'origin', `+refs/heads/${branch}:${remoteRef}`,
      ...(refreshMirror ? ['+refs/heads/*:refs/remotes/origin/*'] : [])], repo, { timeout: FETCH_TIMEOUT_MS, ...opts })
    // FETCH_HEAD belongs to this checkout, even when other worktrees share the tracking ref.
    return await gitAsync(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], repo, { timeout: LOCAL_GIT_TIMEOUT_MS, ...opts })
  } catch {
    throw new Error(`the fetch failed for branch ${JSON.stringify(branch)} from origin`)
  }
}

export function containsCommit(repo: string, ancestor: string, descendant: string, opts: RunOpts): Promise<boolean> {
  return gitAsync(['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant], repo,
    { timeout: LOCAL_GIT_TIMEOUT_MS, ...opts }).then(() => true, () => false)
}

async function checkForUnfinishedWork(repo: string, opts: RunOpts): Promise<void> {
  const [root, gitDir] = (await gitAsync(['rev-parse', '--show-toplevel', '--absolute-git-dir'], repo, opts)
    .catch(() => '')).split('\n')
  if (root !== repo || !gitDir) throw new Error('the path is not the root of a Git checkout')
  for (const [file, operation] of [
    ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase or patch application'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['sequencer', 'sequence of changes'],
    ['BISECT_START', 'bisect'],
  ]) {
    if (existsSync(join(gitDir, file))) throw new Error(`a ${operation} is unfinished`)
  }
  if (await gitAsync(['ls-files', '--unmerged'], repo, opts)) throw new Error('there are unresolved file conflicts')
}

/** Prepare the existing copy without discarding local files or commits. */
export async function prepareCheckout(
  repo: string, request: { base?: string; branch?: string }, opts: RunOpts, copyInUse = false,
): Promise<string> {
  if (!resolveAllowedRepo(repo, config.allowedRepoPaths)) throw new Error('the copy is outside ALLOWED_REPO_PATHS')
  const localOpts = { timeout: LOCAL_GIT_TIMEOUT_MS, ...opts }
  await checkForUnfinishedWork(repo, localOpts)
  if (!copyInUse) ensureRepoOwnership(repo, opts)
  const base = request.base ?? await defaultBranch(repo, opts)
  const branch = request.branch && request.branch !== 'HEAD' ? request.branch : base
  const needsTip = branch === base || (request.base !== undefined && branch === await defaultBranch(repo, opts))
  const tip = await fetchBranch(repo, needsTip ? branch : base, opts)
  await checkForUnfinishedWork(repo, localOpts)

  const expected = `refs/heads/${branch}`
  const currentBranch = () => gitAsync(['symbolic-ref', '--quiet', 'HEAD'], repo, localOpts).catch(() => '')
  const current = await currentBranch()
  if (copyInUse) {
    if (current === expected && await containsCommit(repo, tip, 'HEAD', opts)) return branch
    throw new Error(COPY_IN_USE)
  }
  if (!current) throw new Error('the copy is on a detached commit')
  // Untracked files do not count: git itself refuses to overwrite one, and a leftover folder must not stop every update.
  const status = () => gitAsync(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no',
    '--ignore-submodules=none'], repo, localOpts)

  if (current !== expected) {
    if (await status()) throw new Error(`local changes prevent switching to branch ${JSON.stringify(branch)}`)
    const exists = await gitAsync(['show-ref', '--verify', '--quiet', expected], repo, localOpts).then(() => true, () => false)
    // A branch this copy never had starts from its version on origin, and a new name from the latest base.
    const start = exists || needsTip ? tip : await fetchBranch(repo, branch, opts).catch(async (problem) => {
      const known = await gitAsync(['ls-remote', '--heads', 'origin', expected], repo, { timeout: FETCH_TIMEOUT_MS, ...opts })
        .catch(() => { throw problem })
      if (known) throw problem
      return tip
    })
    const target = exists ? ['--', branch] : ['--no-track', '--create', branch, start]
    await gitAsync(['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules', ...target], repo, localOpts)
      .catch(() => { throw new Error(`Git could not safely switch to branch ${JSON.stringify(branch)}`) })
    if (await currentBranch() !== expected) throw new Error(`the copy is on the wrong branch for ${JSON.stringify(branch)}`)
  }

  // A named existing branch can intentionally have its own history, including a follow-up's local commits.
  if (!needsTip) {
    await gitAsync(['rev-parse', '--verify', 'HEAD^{commit}'], repo, localOpts)
      .catch(() => { throw new Error(`branch ${JSON.stringify(branch)} has no commit to start from`) })
    return branch
  }
  if (await containsCommit(repo, tip, 'HEAD', opts)) return branch
  if (await status()) throw new Error(`local changes prevent updating branch ${JSON.stringify(branch)}`)
  if (!await containsCommit(repo, 'HEAD', tip, opts)) {
    throw new Error(`the copy's commits cannot be safely brought up to date with branch ${JSON.stringify(branch)}`)
  }
  await gitAsync(['--no-replace-objects', '-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-autostash',
    '--no-overwrite-ignore', tip], repo, localOpts)
    .catch(() => { throw new Error(`Git could not safely update branch ${JSON.stringify(branch)}`) })
  if (await currentBranch() !== expected || !await containsCommit(repo, tip, 'HEAD', opts)) {
    throw new Error(`the copy could not be verified against the latest commit on branch ${JSON.stringify(branch)}`)
  }
  return branch
}

export const COPY_IN_USE = 'another task is using this copy'

export async function checkoutFailure(repo: string, problem: unknown, opts: RunOpts): Promise<string> {
  const stamp = await gitAsync(['log', '-1', '--format=%ct', 'HEAD'], repo, { ...opts, timeout: LOCAL_GIT_TIMEOUT_MS }).catch(() => '')
  let age = 'its commit age is unknown'
  if (stamp) {
    const hours = Math.max(0, Math.floor((Date.now() / 1000 - Number(stamp)) / 3600))
    const amount = hours >= 24 ? Math.floor(hours / 24) : hours
    const unit = hours >= 24 ? 'day' : 'hour'
    age = hours ? `its commit is ${amount} ${unit}${amount === 1 ? '' : 's'} old` : 'its commit is less than an hour old'
  }
  const reason = problem instanceof Error ? problem.message.replace(/\s+/g, ' ').trim().replace(/\.$/, '') : 'the checkout could not be verified'
  return `Task could not start in ${JSON.stringify(repo)} (${age}) because ${reason}.`
}

export function gitCommit(repoPath: string, message: string, opts: RunOpts): string {
  // Stage tracked modifications only; the agent stages new files itself if it wants them.
  try {
    git(['add', '-u'], repoPath, opts)
  } catch {
    // Nothing tracked was modified
  }

  try {
    git(['commit', '-m', message], repoPath, opts)
  } catch (err: any) {
    const out = `${err?.stdout ?? ''}${err?.stderr ?? ''}`
    if (out.includes('nothing to commit')) return ''
    throw err
  }

  return git(['rev-parse', 'HEAD'], repoPath, opts)
}

export function hasUncommittedChanges(repoPath: string, opts: RunOpts): boolean {
  return git(['status', '--porcelain'], repoPath, opts).length > 0
}
