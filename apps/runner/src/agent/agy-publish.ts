import { isSecretFile } from './change-lines.js'
import { execAsAgent, gitAsync, type RunOpts } from './git.js'
import { redactUnbounded } from './redact.js'
import { type RunnerTask } from './workspace.js'

export class PublishError extends Error {}

export async function publicationBase(repo: string, opts: RunOpts) {
  const head = await gitAsync(['rev-parse', 'HEAD'], repo, opts)
  const origin = await gitAsync(['remote', 'get-url', 'origin'], repo, opts)
  return { head, origin }
}

export async function publish(task: RunnerTask, start: Awaited<ReturnType<typeof publicationBase>>,
  opts: RunOpts, log: (line: string) => void, committed: (sha: string) => void, stopped: () => boolean) {
  const { branch, repo, workspace } = task
  const ref = 'refs/heads/' + branch
  if (!workspace || branch === workspace.base || !branch.includes('/')) throw new PublishError('unsafe task branch')
  const run = (file: string, args: string[], raw = false) => {
    if (stopped()) throw new PublishError('cancelled by request')
    return execAsAgent(file, args, repo, { ...opts, raw, timeout: 60_000 })
  }
  const git = (...args: string[]) => run('git', args)
  const verify = async (head: string) => {
    if (await git('symbolic-ref', 'HEAD') !== ref || await git('rev-parse', 'HEAD') !== head ||
        await git('remote', 'get-url', '--push', '--all', 'origin') !== start.origin ||
        await git('remote', 'get-url', 'origin') !== start.origin) throw new PublishError('task branch or remote changed')
  }
  await verify(start.head)
  const paths = async (...args: string[]) =>
    (await run('git', ['ls-files', '-z', ...args], true)).split('\0').filter(Boolean)
  // Rebuild only this fresh worktree's index. Never inherit staged files from the agent.
  await git('read-tree', start.head)
  const ignored = new Set(await paths('--cached', '--ignored', '--exclude-standard'))
  const changed = new Set(await paths('--modified', '--others', '--exclude-standard'))
  const skip = (path: string, why: string) => log(`[forge] skipped (${why}): ${redactUnbounded(JSON.stringify(path))}\n`)
  for (const path of await paths('--others', '--ignored', '--exclude-standard')) skip(path, 'ignored')
  const safe = new Set<string>()
  for (const path of changed) {
    if (ignored.has(path)) { skip(path, 'ignored'); continue }
    if (isSecretFile(path) || /password|token|secret|api[-_]?key/i.test(path) || redactUnbounded(path) !== path) {
      skip(path, 'possible secret')
      continue
    }
    const literal = ':(literal)' + path
    // update-index takes individual filenames, never a directory or a pathspec.
    await git('update-index', '--add', '--remove', '--', path)
    const entry = await git('ls-files', '--stage', '--', literal)
    if (entry) {
      const blob = entry.match(/^100(?:644|755) ([a-f0-9]+) 0\t/)?.[1]
      const data = blob && await run('git', ['cat-file', 'blob', blob], true)
      if (data === undefined || data.includes('\0') || redactUnbounded(data) !== data ||
          /(?:password|token|secret|api[_-]?key)["']?\s*[:=]\s*\S/i.test(data)) {
        await git('restore', '--staged', '--', literal)
        skip(path, 'possible secret or non-text')
        continue
      }
    }
    safe.add(path)
  }
  const tree = await git('write-tree')
  const staged = await run('git', ['diff', '--no-renames', '--name-only', '-z', start.head, tree], true)
  if (!staged) throw new PublishError('no publishable changes')
  if (staged.split('\0').some(path => path && !safe.has(path))) throw new PublishError('unexpected staged path')
  const title = 'Gemini task ' + task.id
  await verify(start.head)
  await git('commit', '-m', title)
  const sha = await git('rev-parse', 'HEAD')
  if (await git('show', '-s', '--format=%T %P', sha) !== tree + ' ' + start.head) throw new PublishError('unexpected commit')
  committed(sha)
  await verify(sha)
  // Only create a new remote ref. A lost acknowledgement is safe if the exact commit arrived.
  try {
    await git('push', '--no-follow-tags', '--recurse-submodules=no', '--force-with-lease=' + ref + ':', 'origin', sha + ':' + ref)
  } catch {
    const remote = await git('ls-remote', '--heads', 'origin', ref).catch(() => '')
    if (remote !== sha + '\t' + ref) throw new PublishError('push refused or could not be confirmed')
  }
  const gh = (...args: string[]) => run('gh', ['pr', ...args])
  const target = ['--head', branch, '--base', workspace.base]
  const find = async () => {
    const rows = JSON.parse(await gh('list', ...target, '--json', 'url,headRefOid,isDraft'))
    if (!Array.isArray(rows)) throw new PublishError('cannot check pull requests')
    if (!rows.length) return
    if (rows.length !== 1 || rows[0].headRefOid !== sha || !rows[0].isDraft) throw new PublishError('unexpected pull request')
    return rows[0].url
  }
  let url = await find()
  if (!url) {
    await verify(sha)
    await gh('create', ...target, '--draft', '--label', 'hold', '--title', title, '--body',
      'In plain words: Gemini submitted these workspace changes for review.').catch(() => {})
    url = await find()
  }
  if (typeof url !== 'string' || !/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url))
    throw new PublishError('draft pull request could not be confirmed')
  return url
}
