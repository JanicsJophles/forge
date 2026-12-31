import { watch, type FSWatcher } from 'node:fs'
import os from 'node:os'
import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import { config } from '../config.js'
import {
  updateTaskStatus,
  getTask,
  appendLog,
  setErrorMessage,
  setCommitSha,
  setTaskBranch,
  saveConversation,
} from '../db/queries.js'
import { removeEmitter, makeEvent } from './stream.js'
import { COPY_IN_USE, checkoutFailure, gitCommit, prepareCheckout } from './git.js'
import { type AtlasCredentials, atlasLaunch, mediaToken, tokenMasker } from './atlas.js'
import { checkPublishHelper, publicationBase, publish, PublishError } from './agy-publish.js'
import { agyIdentity, agyResult, agyUsage } from './agy.js'
import { providerCommand, executionIdentity, checkCodexLogin } from './provider.js'
import { ClaudeStreamParser, type ClaudeOutcome, failureReason } from './claude-stream.js'
import { createWorkspace, finishWorkspace, withRepoLock, workspaceLayout, type RunnerTask } from './workspace.js'
import { StallWatchdog, watchdogLimits, watchdogIntervalMs, type StallVerdict } from './watchdog.js'
import { killTree, processTree, pidsWithCwdIn, survivors, type Proc } from './proctree.js'
import { liveLaunch, startLive } from '../live/index.js'

// Active process handles keyed by taskId for SIGTERM support
const activeProcs = new Map<string, ReturnType<typeof spawn>>()
// A task holds its copy through cleanup. Per-task workspaces can be removed during cleanup.
const checkoutsInUse = new Map<string, { users: number; exclusive: boolean }>()
/** Atlas shows a task that ends with this reason as cancelled, not as failed (its gateway compares the words). */
export const CANCELLED_BY_REQUEST = 'cancelled by request'
const cancelled = new Set<string>()
const KILL_ESCALATION_MS = Number(process.env.FORGE_KILL_GRACE_MS) || 15_000

export function killTask(taskId: string): boolean {
  const proc = activeProcs.get(taskId)
  if (!proc) return false
  cancelled.add(taskId)
  // Every descendant and the groups they lead: Bash tool shells and browsers run in groups of their own.
  void killTree(proc.pid, KILL_ESCALATION_MS)
  return true
}

// Tasks have no PR or abort fields yet: the outcome goes into the log as one line callers can match.
function outcomeLine(outcome: ClaudeOutcome | undefined): string {
  if (outcome?.prUrl) return `[forge] outcome: PR ${outcome.prUrl}\n`
  if (outcome?.aborted) return `[forge] outcome: ABORTED ${outcome.aborted}\n`
  return ''
}

export function countActiveProcs(): number {
  return activeProcs.size
}

/** Credentials travel beside the task so they are never stored with it. */
export async function runTask(task: RunnerTask, emitter: EventEmitter, credentials: AtlasCredentials = {}): Promise<void> {
  const provider = task.provider ?? 'claude'
  let identity: ReturnType<typeof executionIdentity>
  try {
    if (provider === 'agy') {
      identity = agyIdentity()
      await checkPublishHelper(identity)
      const usage = await agyUsage()
      if (!usage) throw new Error('agy unavailable or usage could not be verified')
      log(`[forge] Gemini remaining: weekly ${usage.weekly}%, 5-hour ${usage.fiveHour}%\n`)
    } else identity = executionIdentity(provider === 'codex' ? config.codexRunUser : config.claudeRunUser)
    if (provider === 'codex') await checkCodexLogin(identity)
  } catch (err) {
    const message = `[forge] ${provider} setup failed: ${err instanceof Error ? err.message : 'unknown error'}`
    appendLog(task.id, message + '\n')
    setErrorMessage(task.id, message)
    updateTaskStatus(task.id, 'failed')
    emitter.emit('event', makeEvent('error', message))
    emitter.emit('done')
    removeEmitter(task.id)
    return
  }
  // A cancellation may arrive while the login probe is in flight.
  if (getTask(task.id)?.status !== 'queued') {
    emitter.emit('event', makeEvent('error', 'Task cancelled before launch'))
    emitter.emit('done')
    removeEmitter(task.id)
    return
  }
  function log(line: string) {
    appendLog(task.id, line)
    emitter.emit('event', makeEvent('log', line))
  }
  // Workspace tasks: drop the worktree when nothing would be lost, otherwise keep it and say where it is.
  let start: Awaited<ReturnType<typeof publicationBase>> | undefined
  async function releaseWorkspace() {
    if (!task.workspace) return
    try {
      const outcome = await finishWorkspace(workspaceLayout, task.id, task.workspace, identity, start)
      log(outcome.removed ? `[forge] workspace removed (${outcome.reason})\n`
        : `[forge] workspace kept at ${task.repo} (${outcome.reason})\n`)
    } catch (err: any) {
      log(`[forge] workspace kept at ${task.repo} (cleanup failed: ${err.message})\n`)
    }
  }
  async function failCheckout(problem: unknown) {
    const message = await checkoutFailure(task.repo, problem, identity)
    if (getTask(task.id)?.status === 'queued') {
      appendLog(task.id, `${message}\n`)
      setErrorMessage(task.id, message)
      updateTaskStatus(task.id, 'failed')
      emitter.emit('event', makeEvent('error', message))
    }
    emitter.emit('done')
    removeEmitter(task.id)
  }
  function releaseCheckout() {
    const use = checkoutsInUse.get(task.repo)!
    if (--use.users === 0) checkoutsInUse.delete(task.repo)
  }
  try {
    await withRepoLock(task.repo, async () => {
      const use = checkoutsInUse.get(task.repo)
      if (use && (use.exclusive || task.workspace)) throw new Error(COPY_IN_USE)
      if (task.workspace) {
        await createWorkspace(workspaceLayout, task.id, task.workspace, task.branch, identity)
        if (provider === 'agy') start = await publicationBase(task.repo, identity, task.branch)
        log(`[forge] workspace ready: ${task.repo} on ${task.branch} from origin/${task.workspace.base}\n`)
      } else {
        const branch = await prepareCheckout(task.repo, task.checkout ?? {}, identity, !!use)
        setTaskBranch(task.id, branch)
        log(`[forge] checkout ready on ${branch}\n`)
      }
      checkoutsInUse.set(task.repo, { users: (checkoutsInUse.get(task.repo)?.users ?? 0) + 1, exclusive: !!task.workspace })
    })
  } catch (err) {
    await failCheckout(err)
    return
  }
  // A cancellation may also arrive while the checkout is prepared.
  if (getTask(task.id)?.status !== 'queued') {
    try { await releaseWorkspace() } finally { releaseCheckout() }
    emitter.emit('event', makeEvent('error', 'Task cancelled before launch'))
    emitter.emit('done')
    removeEmitter(task.id)
    return
  }

  updateTaskStatus(task.id, 'running')
  emitter.emit('event', makeEvent('status', 'running'))

  const startMsg = `[forge] starting ${provider} agent in ${task.repo}\n`
  appendLog(task.id, startMsg)
  emitter.emit('event', makeEvent('log', startMsg))

  const command = providerCommand(provider, task.model)
  if (provider === 'agy') {
    if (task.conversationId) command.args.unshift('-r', task.conversationId)
    command.args.push(task.prompt)
  }
  const atlas = atlasLaunch(provider, credentials)
  const media = mediaToken(atlas.env)
  log(atlas.args.length ? '[forge] Atlas tools: on\n' : '[forge] Atlas tools: off (no task token)\n')
  const proc = spawn(
    command.command,
    provider === 'claude' ? [...atlas.args, ...command.args, task.prompt] : [...command.args.slice(0, 1), ...atlas.args, ...command.args.slice(1)],
    {
      cwd: task.repo,
      ...identity,
      // The live view's addition comes first so nothing it sets can replace the task's own pass.
      env: { ...identity.env, ...liveLaunch(identity, media), ...atlas.env },
      // Own process group, so the agent never shares the runner's group when its tree is signalled.
      detached: true,
    }
  )

  activeProcs.set(task.id, proc)
  // Pictures of the browser the agent tests in, for its page in Atlas. Off unless the runner is set up for it.
  const live = startLive(proc.pid, media, process.env, undefined, [identity.env.HOME, os.homedir()].filter((home): home is string => !!home))
  let settled = false
  proc.stdin.on('error', () => { /* early process exit is handled below */ })
  proc.stdin.end(provider === 'codex' ? task.prompt : undefined)

  // Buffer lines and flush to DB + SSE every 500ms to avoid hammering
  let buffer = ''
  let flushTimer: ReturnType<typeof setInterval> | null = null
  // Full accumulated log, kept in-memory so the stuckpoint-capture hook can
  // read the whole transcript at close without a DB round-trip. Capped to
  // avoid unbounded growth on very long runs.
  const MAX_CAPTURE_LOG = 256 * 1024 // 256KB
  let fullLog = ''

  // Mask each stream before formatting stderr or interleaving the two streams.
  function streamMasker() {
    const maskToken = tokenMasker(credentials.token)
    const maskPass = tokenMasker(credentials.pass)
    return (text: string, last = false) => maskPass(maskToken(text, last), last)
  }
  const stdoutMask = streamMasker()
  const stderrMask = streamMasker()
  function flush(last = false) {
    if (!buffer && !last) return
    const chunk = last ? buffer + stdoutMask('', true) + stderrMask('', true) : buffer
    buffer = ''
    if (!chunk) return
    if (fullLog.length < MAX_CAPTURE_LOG) {
      fullLog += chunk
    }
    appendLog(task.id, chunk)
    emitter.emit('event', makeEvent('log', chunk))
  }

  flushTimer = setInterval(() => flush(), 500)

  // A task that stops producing output, or finishes but never exits, is killed and reported instead of
  // sitting in `running` forever.
  const limits = watchdogLimits({ stallMinutes: task.stallMinutes, exitGraceMinutes: task.exitGraceMinutes })
  const watchdog = new StallWatchdog(limits, Date.now(), provider === 'agy')
  let files: FSWatcher | undefined
  if (provider === 'agy') {
    try {
      files = watch(task.repo, () => watchdog.output())
      files.on('error', () => files?.close())
    } catch { /* process liveness and the hard deadline still apply */ }
  }
  let verdict: StallVerdict | null = null
  // Everything the agent has started, refreshed each tick: a shell orphaned when its parent exits is reparented
  // away from the agent's tree but still has to die with the task.
  let seen: Proc[] = []
  const watchdogTimer = setInterval(() => {
    if (proc.pid) seen = [...survivors(seen), ...processTree(proc.pid).filter(p => p.pid !== proc.pid)]
    if (verdict) return
    if (provider === 'agy' && proc.exitCode === null && proc.signalCode === null) watchdog.output()
    verdict = watchdog.check()
    if (!verdict) return
    buffer += `[forge] watchdog: ${verdict.message}; killing the agent's process tree\n`
    flush()
    void killTree(proc.pid, KILL_ESCALATION_MS, seen)
  }, watchdogIntervalMs(limits))
  watchdogTimer.unref()

  // After the agent is gone: anything it left running (tracked descendants, and for a per-task workspace anything
  // still working inside it) is killed before the workspace is released.
  async function reapLeftovers() {
    const alive = survivors(seen)
    if (alive.length) await killTree(undefined, KILL_ESCALATION_MS, alive)
    const inWorkspace = task.workspace ? pidsWithCwdIn(task.repo) : []
    for (const pid of inWorkspace) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
    if (alive.length || inWorkspace.length) {
      log(`[forge] reaped ${alive.length} leftover process(es)${inWorkspace.length ? ` and ${inWorkspace.length} still in the workspace` : ''}\n`)
    }
  }

  // Claude prints stream-json events: each becomes a short log line, never raw JSON. Codex output is kept as is.
  const claudeStream = provider === 'claude' ? new ClaudeStreamParser(undefined, task.repo) : null
  // agy emits one final JSON object. Never stream the envelope or its diagnostics.
  const maxAgyJson = 1024 * 1024
  let agyJson = ''
  if (claudeStream || provider === 'agy') proc.stdout.setEncoding('utf8') // decodes characters split across chunks
  proc.stdout.on('data', (data: Buffer | string) => {
    watchdog.output()
    if (provider === 'agy') {
      if (agyJson.length <= maxAgyJson) agyJson += data
      return
    }
    const before = claudeStream?.outcome
    buffer += stdoutMask(claudeStream ? claudeStream.push(String(data)) : data.toString())
    if (claudeStream && claudeStream.outcome !== before) watchdog.result()
  })

  proc.stderr.on('data', (data: Buffer) => {
    watchdog.output()
    if (provider === 'agy') return
    const text = stderrMask(data.toString()).split('\n').map(l => l ? `[stderr] ${l}` : '').join('\n')
    buffer += text
  })

  proc.on('close', async (code) => {
    if (settled) return
    settled = true
    files?.close()
    clearInterval(watchdogTimer)
    void live.stop()
    // Final flush before wrapping up
    if (flushTimer) clearInterval(flushTimer)
    if (claudeStream) buffer += stdoutMask(claudeStream.end()) + outcomeLine(claudeStream.outcome)
    const result = provider === 'agy' ? agyResult(agyJson, maxAgyJson) : undefined
    if (result?.conversationId) saveConversation(task.id, result.conversationId)
    if (result && !result.error && code === 0) buffer += stdoutMask(result.answer + '\n')
    flush(true)

    activeProcs.delete(task.id)
    const stopped = cancelled.delete(task.id)

    // Killed only because it would not exit after a successful result: the agent's work stands.
    const finishedThenKilled = verdict?.kind === 'lingering' && claudeStream?.outcome !== undefined
      && !claudeStream.outcome.isError
    let problem = result?.error
    const cancelledNow = () => getTask(task.id)?.status !== 'running'
    if (result && !stopped && !problem && !verdict && code === 0) {
      try {
        if (!start) throw new PublishError('publishing requires a task workspace')
        await reapLeftovers()
        const url = await publish(task, start, identity, log, sha => {
          setCommitSha(task.id, sha)
          log(`[forge] committed: ${sha}\n`)
        }, cancelledNow)
        log(outcomeLine({ prUrl: url }))
      } catch (err) {
        problem = err instanceof PublishError ? err.message : 'could not commit or publish Gemini changes'
      }
    }
    if (!stopped && !problem && !(result && (verdict || cancelledNow())) && (code === 0 || finishedThenKilled)) {
      // Auto-commit if enabled
      if (!result && (task.autoCommit ?? config.autoCommit)) {
        try {
          const sha = gitCommit(
            task.repo,
            `${config.commitMessagePrefix} ${task.prompt.slice(0, 72)}`, identity
          )
          if (sha) {
            setCommitSha(task.id, sha)
            const commitMsg = `[forge] committed: ${sha}\n`
            appendLog(task.id, commitMsg)
            emitter.emit('event', makeEvent('log', commitMsg))
          } else {
            const noopMsg = `[forge] no changes to commit\n`
            appendLog(task.id, noopMsg)
            emitter.emit('event', makeEvent('log', noopMsg))
          }
        } catch (err: any) {
          const errMsg = `[forge] git commit failed: ${err.message}\n`
          appendLog(task.id, errMsg)
          emitter.emit('event', makeEvent('log', errMsg))
        }
      }

      updateTaskStatus(task.id, 'completed')
      emitter.emit('event', makeEvent('complete', 'Task completed successfully'))
    } else {
      const reason = stopped || (result && cancelledNow()) ? CANCELLED_BY_REQUEST
        : verdict ? `watchdog: ${verdict.message}`
        : problem && (code === 0 || agyJson.trim()) ? problem
        : `${provider} exited with code ${code}`
      const errMsg = `[forge] ${reason}\n`
      appendLog(task.id, errMsg)
      setErrorMessage(task.id, (!stopped && !verdict && failureReason(claudeStream?.outcome)) || reason)
      updateTaskStatus(task.id, 'failed')
      emitter.emit('event', makeEvent('error', errMsg))
    }

    try {
      await reapLeftovers()
      await releaseWorkspace()
    } finally {
      releaseCheckout()
    }
    emitter.emit('done')
    removeEmitter(task.id)
  })

  proc.on('error', (err) => {
    if (settled) return
    settled = true
    files?.close()
    clearInterval(watchdogTimer)
    void live.stop()
    if (flushTimer) clearInterval(flushTimer)
    if (claudeStream) buffer += stdoutMask(claudeStream.end())
    flush(true)
    activeProcs.delete(task.id)

    const errMsg = `[forge] failed to spawn ${provider}: ${err.message}. Check installation and login for the configured runner user.\n`
    appendLog(task.id, errMsg)
    setErrorMessage(task.id, err.message)
    updateTaskStatus(task.id, 'failed')
    emitter.emit('event', makeEvent('error', errMsg))
    void releaseWorkspace().finally(() => {
      releaseCheckout()
      emitter.emit('done')
      removeEmitter(task.id)
    })
  })
}
