// Time-based safety net for agent processes.
//
// The runner only settles a task when the agent process closes. Several ways a task can then sit in `running`
// forever, all of which this watchdog catches from timestamps alone (no knowledge of what the agent runs):
//   - timeout:   the task simply runs too long (wall-clock cap).
//   - stalled:   the agent stops producing any output (a tool call that never returns, e.g. a hung headless Chrome).
//   - lingering: the agent already printed its final `result` event, but the process does not exit while a
//                background shell it started is still alive. On 2026-11-25 two tasks sat ~23h this way: each had
//                left an `until <condition>; do sleep 5; done` poll whose condition could never become true (one
//                used `pgrep -f atlas-check.sh`, which matches its own command line).
//
// The watchdog is pure: it decides verdicts from timestamps and leaves the killing/settling to the runner, so the
// decision logic is unit-testable without real processes.

export type StallKind = 'timeout' | 'stalled' | 'lingering'

export interface StallVerdict {
  kind: StallKind
  /** Milliseconds relevant to the verdict: elapsed (timeout) or idle since last output / final result. */
  ms: number
  /** Final human-readable reason; the runner uses it verbatim as the task's error / log note. */
  message: string
}

export interface WatchdogLimits {
  /** Wall-clock cap for the whole task. */
  timeoutMs: number
  /** No output at all for this long means the agent is stuck. */
  stallMs: number
  /** After the final result, the process gets this long to exit on its own. */
  exitGraceMs: number
  /** Emit a one-time warning once the task has run this long. */
  warnMs: number
}

function minutesFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  // 0 or a negative value turns that check off; anything unparsable keeps the default.
  return Number.isFinite(value) ? value : fallback
}

/** Per-task overrides from POST /tasks, in minutes; anything unset falls back to the runner's env defaults. */
export interface WatchdogOverrides {
  timeoutMinutes?: number
  stallMinutes?: number
  exitGraceMinutes?: number
}

export const MAX_WATCHDOG_MINUTES = 7 * 24 * 60

/** Error text for an invalid override, or null. 0 turns a check off; fractions are allowed. */
export function invalidWatchdogOverride(name: string, value: unknown): string | null {
  if (value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_WATCHDOG_MINUTES) {
    return `${name} must be a number of minutes from 0 to ${MAX_WATCHDOG_MINUTES}`
  }
  return null
}

export function watchdogLimits(overrides: WatchdogOverrides = {}): WatchdogLimits {
  return {
    timeoutMs: (overrides.timeoutMinutes ?? minutesFromEnv('TASK_TIMEOUT_MINUTES', 180)) * 60_000,
    stallMs: (overrides.stallMinutes ?? minutesFromEnv('TASK_STALL_MINUTES', 20)) * 60_000,
    exitGraceMs: (overrides.exitGraceMinutes ?? minutesFromEnv('TASK_EXIT_GRACE_MINUTES', 5)) * 60_000,
    warnMs: minutesFromEnv('TASK_WARN_MINUTES', 120) * 60_000,
  }
}

/** How often to poll: a quarter of the shortest active idle/grace limit, between 200 ms and 30 s. */
export function watchdogIntervalMs(limits: WatchdogLimits): number {
  const active = [limits.timeoutMs, limits.stallMs, limits.exitGraceMs, limits.warnMs].filter(ms => ms > 0)
  if (!active.length) return 30_000
  return Math.max(200, Math.min(30_000, Math.floor(Math.min(...active) / 4)))
}

const minutes = (ms: number) => Math.round(ms / 60_000)

export class TaskWatchdog {
  private lastOutputAt: number
  private readonly startedAt: number
  private resultAt: number | null = null
  private warned = false

  constructor(
    private readonly limits: WatchdogLimits,
    startedAt: number = Date.now()
  ) {
    this.startedAt = startedAt
    this.lastOutputAt = startedAt
  }

  /** Any stdout or stderr from the agent. */
  output(now: number = Date.now()): void {
    this.lastOutputAt = now
    // The agent can print a result, get re-invoked by a finished background task, and print another one:
    // new output after a result restarts the exit grace from the next result.
    this.resultAt = null
  }

  /**
   * The agent printed its final result event. Call after output() for the same chunk.
   * NOTE: only reachable when the launch emits a machine-readable result marker (stream-json). The plain-text
   * `claude -p` launch on `main` never calls this, so the lingering check is dormant until that launch lands.
   */
  result(now: number = Date.now()): void {
    this.resultAt = now
  }

  /** A terminal verdict, or null if the task is still healthy. */
  check(now: number = Date.now()): StallVerdict | null {
    if (this.limits.timeoutMs > 0) {
      const ms = now - this.startedAt
      if (ms >= this.limits.timeoutMs) {
        return { kind: 'timeout', ms, message: `timed out after ${minutes(ms)} min` }
      }
    }
    if (this.resultAt !== null && this.limits.exitGraceMs > 0) {
      const ms = now - this.resultAt
      if (ms >= this.limits.exitGraceMs) {
        return {
          kind: 'lingering',
          ms,
          message: `agent finished ${minutes(ms)} min ago but its process did not exit (a background shell is likely still running)`,
        }
      }
    }
    if (this.limits.stallMs > 0) {
      const ms = now - this.lastOutputAt
      if (ms >= this.limits.stallMs) {
        return { kind: 'stalled', ms, message: `stalled: no output for ${minutes(ms)} min` }
      }
    }
    return null
  }

  /** The one-time warning message once the task passes the warn threshold, else null. */
  takeWarning(now: number = Date.now()): string | null {
    if (this.warned || this.limits.warnMs <= 0) return null
    if (now - this.startedAt >= this.limits.warnMs) {
      this.warned = true
      return `task still running after ${minutes(now - this.startedAt)} min`
    }
    return null
  }
}
