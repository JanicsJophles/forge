import { chmod, chown, mkdir, mkdtemp, rm, lstat, writeFile } from 'node:fs/promises'
import { isSecretFile } from './change-lines.js'
import { execAsAgent, gitAsync, type RunOpts } from './git.js'
import { maskKnown, redactUnbounded } from './redact.js'
import { type RunnerTask, type WorkspaceRequest } from './workspace.js'

function sensitivePath(path: string) {
  // The log redactor also hides source files such as credentials.ts and secrets.ts.
  const source = /\.[cm]?[jt]sx?$/i.test(path) && !/(^|\/)\.env/i.test(path)
  return redactUnbounded(path) !== path || (isSecretFile(path) && !source)
}

function hasKey(added: string) {
  return maskKnown(added) !== added ||
    /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY|AIza[\w-]{35}|apic_[\w-]+\.[\w-]{43}/.test(added) ||
    /(?:password|token|secret|api[_-]?key)["']?\s*[:=]\s*["'][\w+/=-]{16,}["']/i.test(added)
}

export class PublishError extends Error {}

const ghPath = '/usr/bin/gh'

export async function checkPublishHelper(opts: RunOpts) {
  await execAsAgent(ghPath, ['--version'], '/', { ...opts, timeout: 5000 }).catch(() => {
    throw new PublishError(`GitHub CLI required for publishing: cannot run ${ghPath}`)
  })
}

export async function publicationBase(repo: string, opts: RunOpts, branch: string) {
  const head = await gitAsync(['rev-parse', 'HEAD'], repo, opts)
  const origin = await gitAsync(['remote', 'get-url', 'origin'], repo, opts)
  const dir = await gitAsync(['rev-parse', '--absolute-git-dir'], repo, opts)
  const common = await gitAsync(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo, opts)
  const name = await gitAsync(['config', 'user.name'], repo, opts)
  const email = await gitAsync(['config', 'user.email'], repo, opts)
  return { head, branch, origin, dir, common, name, email, clean: false }
}

export async function publish(task: RunnerTask, start: Awaited<ReturnType<typeof publicationBase>>,
  opts: RunOpts, log: (line: string) => void, committed: (sha: string) => void, stopped: () => boolean) {
  const { branch, workspace } = task
  if (!workspace || branch === workspace.base || !branch.includes('/')) throw new PublishError('unsafe task branch')
  // The agent and descendants have exited. Create a fresh repository now, outside the
  // checkout. Only borrow objects from the mirror, never config, refs, hooks or the index.
  const dir = await mkdtemp('/tmp/forge-publish-')
  try {
    // Highest precedence, including over nested .gitattributes. Stage literal file bytes.
    await mkdir(dir + '/info')
    await writeFile(dir + '/info/attributes', '* -filter -diff -ident -text -crlf -working-tree-encoding\n')
    await chmod(dir + '/info', 0o755)
    await chmod(dir + '/info/attributes', 0o644)
    await chown(dir, opts.uid, opts.gid)
    return await submit(dir, workspace)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  async function submit(dir: string, workspace: WorkspaceRequest) {
    const { repo } = task
    const ref = 'refs/heads/' + branch
    const env: NodeJS.ProcessEnv = { ...opts.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_DIR: dir,
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
      GIT_AUTHOR_NAME: start.name, GIT_COMMITTER_NAME: start.name,
      GIT_AUTHOR_EMAIL: start.email, GIT_COMMITTER_EMAIL: start.email }
    const run = (file: string, args: string[], raw = false) => {
      if (stopped()) throw new PublishError('cancelled by request')
      return execAsAgent(file, args, dir, { ...opts, env, raw, timeout: 60_000 })
    }
    const git = (...args: string[]) => run('git', args)
    const matches = async (file: string, value: string) =>
      (await lstat(file).catch(() => null))?.isFile() && await run('/bin/cat', [file], true) === value + '\n'
    if (!(await lstat(repo)).isDirectory() || !await matches(repo + '/.git', 'gitdir: ' + start.dir))
      throw new PublishError('workspace Git metadata changed')
    // A loose ref overrides any older packed entry. Only absence permits fallback.
    const loose = start.common + '/' + ref
    const packed = start.common + '/packed-refs'
    const branchMatches = async () => {
      // Packing can remove the file between lstat and cat.
      if (await matches(loose, start.head).catch(() => false)) return true
      if (await lstat(loose).catch(err => { if (err.code !== 'ENOENT') throw err })) return false
      return (await lstat(packed).catch(() => null))?.isFile() &&
        (await run('/bin/cat', [packed], true)).split('\n').includes(start.head + ' ' + ref)
    }
    if (!await matches(start.dir + '/HEAD', 'ref: ' + ref) || !await branchMatches())
      throw new PublishError('task branch changed')
    await git('init', '--bare', '--template=', dir)
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = start.common + '/objects'
    await git('remote', 'add', '--', 'origin', start.origin)
    await git('symbolic-ref', 'HEAD', ref)
    await git('update-ref', ref, start.head)
    env.GIT_WORK_TREE = repo
    const verify = async (head: string) => {
      if (await git('symbolic-ref', 'HEAD') !== ref || await git('rev-parse', 'HEAD') !== head ||
          await git('remote', 'get-url', '--push', '--all', 'origin') !== start.origin ||
          await git('remote', 'get-url', 'origin') !== start.origin) throw new PublishError('task branch or remote changed')
    }
    await verify(start.head)
    // Never fall back to worktree attributes if the override cannot be read.
    if (await git('check-attr', 'filter', '--', 'probe') !== 'probe: filter: unset')
      throw new PublishError('could not disable workspace filters')
    const paths = async (...args: string[]) =>
      (await run('git', ['ls-files', '-z', ...args], true)).split('\0').filter(Boolean)
    // Rebuild only this fresh worktree's index. Never inherit staged files from the agent.
    await git('read-tree', start.head)
    const ignored = new Set(await paths('--cached', '--ignored', '--exclude-standard'))
    const changed = new Set(await paths('--modified', '--others', '--exclude-standard'))
    let count = (await paths('--others', '--ignored', '--exclude-standard')).length
    const held: string[] = []
    const safe = new Set<string>()
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all']
    for (const path of changed) {
      if (ignored.has(path)) { count++; continue }
      const literal = ':(literal)' + path
      await git('update-index', '--add', '--remove', '--', path)
      const entry = await git('ls-files', '--stage', '--', literal)
      if (entry) {
        const blob = entry.match(/^100(?:644|755) ([a-f0-9]+) 0\t/)?.[1]
        const patch = await run('git', [...diff, '--cached', '--text', '-U0', start.head, '--', literal], true)
        const added = patch.split('\n').filter(line => line.startsWith('+')).slice(1).map(line => line.slice(1)).join('\n')
        if (!blob || sensitivePath(path) || hasKey(added) ||
            (await run('git', ['cat-file', 'blob', blob], true)).includes('\0')) {
          held.push(redactUnbounded(JSON.stringify(path)))
          continue
        }
      }
      safe.add(path)
    }
    if (count) log(`[forge] ignored ${count} file${count === 1 ? '' : 's'}\n`)
    if (held.length) throw new PublishError('needs a look: possible secret or non-text file in ' + held.join(', '))
    const tree = await git('write-tree')
    const staged = await run('git', [...diff, '--name-only', '-z', start.head, tree], true)
    if (!staged) throw new PublishError('no publishable changes')
    if (staged.split('\0').some(path => path && !safe.has(path))) throw new PublishError('unexpected staged path')
    const title = 'Gemini task ' + task.id
    await verify(start.head)
    delete env.GIT_WORK_TREE
    const sha = await git('commit-tree', tree, '-p', start.head, '-m', title)
    await git('update-ref', ref, sha, start.head)
    if (await git('show', '-s', '--format=%T %P', sha) !== tree + ' ' + start.head) throw new PublishError('unexpected commit')
    committed(sha)
    await verify(sha)
    // Only create a new remote ref. A lost acknowledgement is safe if the exact commit arrived.
    const remoteGit = (...args: string[]) => git('-c', `credential.helper=!${ghPath} auth git-credential`, ...args)
    try {
      await remoteGit('push', '--no-follow-tags', '--recurse-submodules=no', '--force-with-lease=' + ref + ':', 'origin', sha + ':' + ref)
    } catch {
      const remote = await remoteGit('ls-remote', '--heads', 'origin', ref).catch(() => '')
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
    env.GIT_WORK_TREE = repo
    start.clean = await git('status', '--porcelain', '--ignore-submodules=all').catch(() => null) === ''
    return url
  }
}
