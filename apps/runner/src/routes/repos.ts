import { Router, Response } from 'express'
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { config } from '../config.js'
import { gitAsync } from '../agent/git.js'
import { executionIdentity } from '../agent/provider.js'

export const reposRouter = Router()

/**
 * `repoUrl` is the origin without credentials, null when there is none on a server. `unfinishedFiles` counts changed
 * and new files at `checkedAt`; both are left out when git could not say, which is not the same as clean.
 */
interface Repo { name: string; path: string; currentBranch: string; repoUrl?: string | null; unfinishedFiles?: number; checkedAt?: string }

const AT_ONCE = 4
const GIT_MS = 15_000
const FRESH_MS = 20_000
// The bridge gives a listing five seconds, so a caller waits for a first look at most this long.
const WAIT_MS = 3_000

const known = new Map<string, Repo>()
let lookedAt = 0
let looking: Promise<void> | null = null

/** The address without a user or token, or null for a folder on this machine. */
export function publicUrl(origin: string): string | null {
  const ssh = /^(?:ssh:\/\/)?git@([^:/\s]+)[:/](\S+)$/.exec(origin)
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`
  try {
    const url = new URL(origin)
    return url.protocol === 'https:' || url.protocol === 'http:' ? `https://${url.host}${url.pathname}` : null
  } catch { return null }
}

function folders(): { name: string; path: string }[] {
  const found: { name: string; path: string }[] = []
  for (const basePath of config.allowedRepoPaths) {
    let entries
    try {
      entries = readdirSync(basePath, { withFileTypes: true })
    } catch {
      continue  // basePath doesn't exist — skip silently
    }
    for (const entry of entries) {
      const path = join(basePath, entry.name)
      if (entry.isDirectory() && existsSync(join(path, '.git'))) found.push({ name: entry.name, path })
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

async function look(folder: { name: string; path: string }, identity: ReturnType<typeof executionIdentity>): Promise<Repo> {
  const checkedAt = new Date().toISOString()
  // Each clone's .git/config is agent-writable, so git runs as the agent account (never root), with no fsmonitor.
  const git = (...args: string[]) => {
    let timer: NodeJS.Timeout
    return Promise.race([
      gitAsync(['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], folder.path, identity),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('git took too long')), GIT_MS) }),
    ]).finally(() => clearTimeout(timer))
  }
  const [branch, origin, status] = await Promise.allSettled([
    git('rev-parse', '--abbrev-ref', 'HEAD'), git('config', '--default', '', '--get', 'remote.origin.url'), git('status', '--porcelain'),
  ])
  return {
    ...folder,
    currentBranch: branch.status === 'fulfilled' ? branch.value : 'unknown',
    ...(origin.status === 'fulfilled' ? { repoUrl: publicUrl(origin.value) } : {}),
    ...(status.status === 'fulfilled' ? { unfinishedFiles: status.value ? status.value.split('\n').length : 0, checkedAt } : {}),
  }
}

function refresh(): Promise<void> {
  looking ??= (async () => {
    const identity = executionIdentity(config.claudeRunUser)
    const waiting = folders()
    const paths = new Set(waiting.map((folder) => folder.path))
    for (const path of known.keys()) if (!paths.has(path)) known.delete(path)
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let folder = waiting.shift(); folder; folder = waiting.shift()) known.set(folder.path, await look(folder, identity))
    }))
    lookedAt = Date.now()
  })().catch(() => { /* listed with branch 'unknown' */ }).finally(() => { looking = null })
  return looking
}

// GET /repos — list all git repos inside ALLOWED_REPO_PATHS, with what the last look at each one said
reposRouter.get('/', async (_req, res: Response) => {
  if (Date.now() - lookedAt > FRESH_MS) {
    const done = refresh()
    if (!lookedAt) await Promise.race([done, new Promise((resolve) => setTimeout(resolve, WAIT_MS))])
  }
  res.json(folders().map((folder): Repo => known.get(folder.path) ?? { ...folder, currentBranch: 'unknown' }))
})
