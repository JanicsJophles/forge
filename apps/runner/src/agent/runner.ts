import { spawn } from 'node:child_process'
import { execSync } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { AgentTask } from '@forge/shared'
import { config } from '../config.js'
import {
  updateTaskStatus,
  appendLog,
  setErrorMessage,
  setCommitSha,
} from '../db/queries.js'
import { removeEmitter, makeEvent } from './stream.js'
import { gitPull, gitCommit } from './git.js'
import { killTree } from './proctree.js'
import { TaskWatchdog, watchdogLimits, watchdogIntervalMs } from './watchdog.js'

interface ActiveRun {
  pid: number | undefined
  /** Terminate the whole process group and settle the task; idempotent. */
  terminate: (settleAs: 'failed' | 'completed', note: string, errorMessage?: string) => void
}

// Active runs keyed by taskId, for cancel (DELETE /tasks/:id) and the watchdog.
const activeRuns = new Map<string, ActiveRun>()

/** SIGTERM->SIGKILL the task's whole process group and settle it failed. Returns false if the task isn't running. */
export function killTask(taskId: string): boolean {
  const run = activeRuns.get(taskId)
  if (!run) return false
  run.terminate('failed', 'cancelled by request', 'cancelled by request')
  return true
}

export function countActiveProcs(): number {
  return activeRuns.size
}

export async function runTask(task: AgentTask, emitter: EventEmitter): Promise<void> {
  // Resolve the run user's uid/gid FIRST. Every subsequent git op runs
  // as that user so we never leave root-owned objects under .git/ for the
  // forge user to choke on later (RAC-229).
  let uid: number | undefined
  let gid: number | undefined
  let claudeHome: string = process.env.HOME ?? '/root'
  try {
    const pw = execSync(`getent passwd ${config.claudeRunUser}`, { encoding: 'utf8' }).trim()
    const parts = pw.split(':')
    uid = parseInt(parts[2], 10)
    gid = parseInt(parts[3], 10)
    claudeHome = parts[5]
  } catch {
    console.warn(`[runner] CLAUDE_RUN_USER "${config.claudeRunUser}" not found — running as current user`)
  }
  const runAs = uid !== undefined && gid !== undefined ? { uid, gid } : {}

  // --- git pull before starting ---
  try {
    gitPull(task.repo, runAs)
    const pullMsg = `[forge] git pull completed\n`
    appendLog(task.id, pullMsg)
    emitter.emit('event', makeEvent('log', pullMsg))
  } catch (err: any) {
    const msg = `[forge] git pull failed: ${err.message}\n`
    appendLog(task.id, msg)
    setErrorMessage(task.id, `git pull failed: ${err.message}`)
    updateTaskStatus(task.id, 'failed')
    emitter.emit('event', makeEvent('error', msg))
    emitter.emit('done')
    removeEmitter(task.id)
    return
  }

  updateTaskStatus(task.id, 'running')
  emitter.emit('event', makeEvent('status', 'running'))

  const startMsg = `[forge] starting claude agent in ${task.repo}\n`
  appendLog(task.id, startMsg)
  emitter.emit('event', makeEvent('log', startMsg))

  // detached: true puts claude in its own process group so we can terminate the WHOLE tree — the agent, its
  // tool-call shells, and any background `until ...; do sleep; done` poll loops (which Claude Code runs in their
  // own groups and which have kept finished tasks alive for ~23h). Group leader pgid === pid.
  const proc = spawn(
    config.claudeCommand,
    ['--dangerously-skip-permissions', '-p', task.prompt],
    {
      cwd: task.repo,
      env: { ...process.env, HOME: claudeHome },
      detached: true,
      ...(uid !== undefined ? { uid, gid } : {}),
    }
  )

  // Buffer lines and flush to DB + SSE every 500ms to avoid hammering
  let buffer = ''
  let flushTimer: ReturnType<typeof setInterval> | null = null

  function flush() {
    if (!buffer) return
    const chunk = buffer
    buffer = ''
    appendLog(task.id, chunk)
    emitter.emit('event', makeEvent('log', chunk))
  }

  flushTimer = setInterval(flush, 500)

  // --- watchdog: wall-clock timeout, output-idle stall, (dormant) lingering, 2h warning ---
  const limits = watchdogLimits({
    timeoutMinutes: task.timeoutMinutes,
    stallMinutes: task.stallMinutes,
    exitGraceMinutes: task.exitGraceMinutes,
  })
  const watchdog = new TaskWatchdog(limits)

  // Why the task will be settled when the process closes: set once by terminate(), honored by the close handler
  // in preference to the raw exit code (a killed agent exits 143/SIGKILL, which must not read as a plain failure).
  let pending: { settleAs: 'failed' | 'completed'; errorMessage?: string } | null = null
  let killing = false

  function terminate(settleAs: 'failed' | 'completed', note: string, errorMessage?: string): void {
    if (killing) return
    killing = true
    pending = { settleAs, errorMessage }
    const line = `[forge] ${note}\n`
    appendLog(task.id, line)
    emitter.emit('event', makeEvent('log', line))
    // Fire-and-forget: the group dies, proc 'close' fires, and the close handler settles with `pending`.
    void killTree(proc.pid, config.killGraceMs).then((left) => {
      if (left.length) {
        const warn = `[forge] warning: ${left.length} process(es) survived SIGKILL\n`
        appendLog(task.id, warn)
        emitter.emit('event', makeEvent('log', warn))
      }
    })
  }

  const watchTimer = setInterval(() => {
    const warning = watchdog.takeWarning()
    if (warning) {
      const line = `[forge] watchdog: ${warning}\n`
      appendLog(task.id, line)
      emitter.emit('event', makeEvent('log', line))
    }
    const verdict = watchdog.check()
    if (verdict) {
      clearInterval(watchTimer)
      if (verdict.kind === 'lingering') {
        terminate('completed', `watchdog: ${verdict.message}`)
      } else {
        terminate('failed', `watchdog: ${verdict.message}`, verdict.message)
      }
    }
  }, watchdogIntervalMs(limits))

  activeRuns.set(task.id, { pid: proc.pid, terminate })

  proc.stdout.on('data', (data: Buffer) => {
    watchdog.output()
    buffer += data.toString()
  })

  proc.stderr.on('data', (data: Buffer) => {
    watchdog.output()
    const text = data.toString().split('\n').map(l => l ? `[stderr] ${l}` : '').join('\n')
    buffer += text
  })

  function autoCommit() {
    if (!config.autoCommit) return
    try {
      const sha = gitCommit(
        task.repo,
        `${config.commitMessagePrefix} ${task.prompt.slice(0, 72)}`,
        runAs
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

  proc.on('close', async (code) => {
    // Final flush before wrapping up
    if (flushTimer) clearInterval(flushTimer)
    clearInterval(watchTimer)
    flush()

    activeRuns.delete(task.id)

    if (pending) {
      // The watchdog or a cancel decided the outcome; the raw exit code (usually 143) is noise here.
      if (pending.settleAs === 'completed') {
        autoCommit()
        updateTaskStatus(task.id, 'completed')
        emitter.emit('event', makeEvent('complete', 'Task completed successfully'))
      } else {
        setErrorMessage(task.id, pending.errorMessage ?? 'terminated')
        updateTaskStatus(task.id, 'failed')
        emitter.emit('event', makeEvent('error', pending.errorMessage ?? 'terminated'))
      }
    } else if (code === 0) {
      autoCommit()
      updateTaskStatus(task.id, 'completed')
      emitter.emit('event', makeEvent('complete', 'Task completed successfully'))
    } else {
      const errMsg = `[forge] claude exited with code ${code}\n`
      appendLog(task.id, errMsg)
      setErrorMessage(task.id, `claude exited with code ${code}`)
      updateTaskStatus(task.id, 'failed')
      emitter.emit('event', makeEvent('error', errMsg))
    }

    emitter.emit('done')
    removeEmitter(task.id)
  })

  proc.on('error', (err) => {
    if (flushTimer) clearInterval(flushTimer)
    clearInterval(watchTimer)
    flush()
    activeRuns.delete(task.id)

    const errMsg = `[forge] failed to spawn claude: ${err.message}\n`
    appendLog(task.id, errMsg)
    setErrorMessage(task.id, err.message)
    updateTaskStatus(task.id, 'failed')
    emitter.emit('event', makeEvent('error', errMsg))
    emitter.emit('done')
    removeEmitter(task.id)
  })
}
