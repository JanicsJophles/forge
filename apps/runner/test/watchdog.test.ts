import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  TaskWatchdog,
  watchdogLimits,
  watchdogIntervalMs,
  invalidWatchdogOverride,
} from '../src/agent/watchdog.js'

const MIN = 60_000
// timeout 3h, stall 20m, grace 5m, warn 2h
const limits = { timeoutMs: 180 * MIN, stallMs: 20 * MIN, exitGraceMs: 5 * MIN, warnMs: 120 * MIN }

test('an agent that keeps printing within the stall window is never flagged', () => {
  const w = new TaskWatchdog(limits, 0)
  for (let t = 0; t <= 150 * MIN; t += 10 * MIN) {
    w.output(t)
    assert.equal(w.check(t + 9 * MIN), null)
  }
})

test('no output for the stall limit is a stall', () => {
  const w = new TaskWatchdog(limits, 0)
  w.output(MIN)
  assert.equal(w.check(20 * MIN), null)
  const verdict = w.check(21 * MIN + 1)
  assert.equal(verdict?.kind, 'stalled')
  assert.match(verdict?.message ?? '', /stalled: no output for 20 min/)
})

test('a task that runs past the wall-clock timeout fails even while printing', () => {
  const w = new TaskWatchdog(limits, 0)
  // Output right up to the cap, so this is NOT a stall — it is a pure timeout.
  for (let t = 0; t <= 180 * MIN; t += 5 * MIN) w.output(t)
  assert.equal(w.check(179 * MIN), null)
  const verdict = w.check(180 * MIN)
  assert.equal(verdict?.kind, 'timeout')
  assert.match(verdict?.message ?? '', /timed out after 180 min/)
})

test('timeout takes priority over a simultaneous stall', () => {
  const w = new TaskWatchdog(limits, 0)
  w.output(MIN)
  // By 180m there has been no output for ~179m (a stall too), but timeout wins.
  assert.equal(w.check(180 * MIN)?.kind, 'timeout')
})

test('finished but still running after the grace is lingering, long before the stall limit', () => {
  // The 2026-11-25 case: final result printed, then a background `until ...; do sleep 5; done` kept the agent alive.
  const w = new TaskWatchdog(limits, 0)
  w.output(10 * MIN)
  w.result(10 * MIN)
  assert.equal(w.check(14 * MIN), null)
  assert.equal(w.check(15 * MIN)?.kind, 'lingering')
})

test('output after a result (agent re-invoked by a background task) restarts the grace', () => {
  const w = new TaskWatchdog(limits, 0)
  w.result(MIN)
  w.output(4 * MIN)
  assert.equal(w.check(8 * MIN), null)
  w.result(5 * MIN)
  assert.equal(w.check(10 * MIN + 1)?.kind, 'lingering')
})

test('the 2h warning fires exactly once', () => {
  const w = new TaskWatchdog(limits, 0)
  assert.equal(w.takeWarning(119 * MIN), null)
  const msg = w.takeWarning(120 * MIN)
  assert.match(msg ?? '', /running after 120 min/)
  assert.equal(w.takeWarning(130 * MIN), null, 'does not repeat')
})

test('a zero limit turns that check off', () => {
  const w = new TaskWatchdog({ timeoutMs: 0, stallMs: 0, exitGraceMs: 0, warnMs: 0 }, 0)
  w.result(0)
  assert.equal(w.check(10_000 * MIN), null)
  assert.equal(w.takeWarning(10_000 * MIN), null)
})

test('limits: env defaults, per-task overrides win, interval follows the shortest limit', () => {
  const saved = { ...process.env }
  try {
    delete process.env.TASK_TIMEOUT_MINUTES
    delete process.env.TASK_STALL_MINUTES
    delete process.env.TASK_EXIT_GRACE_MINUTES
    delete process.env.TASK_WARN_MINUTES
    assert.deepEqual(watchdogLimits(), {
      timeoutMs: 180 * MIN,
      stallMs: 20 * MIN,
      exitGraceMs: 5 * MIN,
      warnMs: 120 * MIN,
    })
    process.env.TASK_STALL_MINUTES = '10'
    process.env.TASK_EXIT_GRACE_MINUTES = 'nope' // unparsable keeps the default
    assert.equal(watchdogLimits().stallMs, 10 * MIN)
    assert.equal(watchdogLimits().exitGraceMs, 5 * MIN)
    // Per-task override beats env; 0 disables.
    assert.equal(watchdogLimits({ stallMinutes: 120 }).stallMs, 120 * MIN)
    assert.equal(watchdogLimits({ timeoutMinutes: 0 }).timeoutMs, 0)
  } finally {
    process.env = saved
  }
  assert.equal(watchdogIntervalMs({ timeoutMs: 180 * MIN, stallMs: 20 * MIN, exitGraceMs: 5 * MIN, warnMs: 120 * MIN }), 30_000)
  assert.equal(watchdogIntervalMs({ timeoutMs: 0, stallMs: 600, exitGraceMs: 0, warnMs: 0 }), 200)
  assert.equal(watchdogIntervalMs({ timeoutMs: 0, stallMs: 0, exitGraceMs: 0, warnMs: 0 }), 30_000)
})

test('override validation', () => {
  assert.equal(invalidWatchdogOverride('stallMinutes', undefined), null)
  assert.equal(invalidWatchdogOverride('stallMinutes', 0), null)
  assert.equal(invalidWatchdogOverride('stallMinutes', 90.5), null)
  for (const bad of [-1, '10', Number.NaN, 7 * 24 * 60 + 1, null]) {
    assert.match(invalidWatchdogOverride('stallMinutes', bad) ?? '', /stallMinutes must be a number of minutes/)
  }
})
