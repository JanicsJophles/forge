import { changeLines, isSecretFile, relativePath, TASK_CODE_BYTES } from './change-lines.js'
import { redact } from './redact.js'

// Claude runs with `--output-format stream-json --verbose`: one JSON event per stdout line. The task log gets short
// human lines instead (tool name and its first argument, the code of a change, a result marker, the final answer), so
// a running task shows live progress and the database never stores raw event JSON.
//
// Log format, for consumers of task logs:
//   [claude] session started (<model>)
//   [tool] <name>: <first argument>             a tool call; a file in the workspace is named relative to it
//     |@ <file>                                 the change an Edit, MultiEdit or Write makes, right under its [tool]
//     |= <unchanged line>                       line: one |@ per block of nearby lines, then the lines themselves.
//     |- <old line>                             At most CHANGE_LINES lines and CHANGE_BYTES per call, and
//     |+ <new line>                             TASK_CODE_BYTES per task (change-lines.ts).
//     |~ N more changed lines not kept (+A -R)  what those limits left out, or
//     |~ hidden: this file can hold secrets     a file whose text is never logged
//     -> ok | -> error: <start>                 the result of the only call still open. With more open:
//     -> ok: 16 passed                          a test command's own counts, when it printed them (numbers only:
//     -> error: 2 failed, 14 passed. <start>    what a command printed is otherwise never logged)
//     -> (N back) ok | -> (N back) error: ...   the result of the Nth newest open call (1 is the newest)
//   [claude] <assistant text, one line>         [claude] finished: <subtype>, N turns, Xs
//   then the final answer text verbatim (the agent's answer starts after the `[claude] finished:` line), then the
//   runner's own `[forge] outcome: PR <url>` / `[forge] outcome: ABORTED <reason>` line.
// The shape of a change is what the agent asked for: it was only made if the result says ok.
// Values that look like credentials are masked everywhere. Agent text that starts a line like one of the markers above
// ("[forge]", "[tool]", "  |+", ...) is prefixed with "[agent] ", so only the runner writes lines that start with them.
// The `|` markers are punctuation only on purpose: Atlas hides private notes by matching runs of words, and a marker
// with a word in it would break up a note quoted over several lines.

/** Longest stdout line that is parsed; longer ones (huge tool results) are skipped up to their newline. */
export const MAX_EVENT_LINE = 2 * 1024 * 1024
const ARG_CHARS = 120
const TEXT_CHARS = 200
const RESULT_CHARS = 20_000

export interface ClaudeOutcome {
  /** The final `result` event's text, capped. */
  text?: string
  isError?: boolean
  /** From a `PR: <url>` line in the final text. */
  prUrl?: string
  /** From an `ABORTED: <reason>` line in the final text. */
  aborted?: string
}

// Masks credentials (on a bounded slice, before the final cut, so a cut never exposes part of one) and
// flattens to one line.
function oneLine(value: string, max: number): string {
  const flat = redact(value, max * 2).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

// The argument that says what a tool call is about, in the order tools name it.
const ARG_KEYS = ['command', 'file_path', 'pattern', 'path', 'url', 'query', 'description', 'prompt', 'skill']

const FILE_KEYS = new Set(['file_path', 'path'])

export function firstArgument(input: unknown, cwd?: string): string {
  if (!input || typeof input !== 'object') return ''
  const record = input as Record<string, unknown>
  for (const key of ARG_KEYS) {
    const value = record[key]
    if (typeof value === 'string' && value) return oneLine(FILE_KEYS.has(key) ? relativePath(value, cwd) : value, ARG_CHARS)
  }
  for (const value of Object.values(record)) if (typeof value === 'string' && value) return oneLine(value, ARG_CHARS)
  return ''
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : '')).join(' ')
  }
  return ''
}

// The runner's own lines start with these markers; agent text that does is marked so it can't pass for one.
export function neutralize(text: string): string {
  return text
    .replace(/^([ \t]*)(\[(?:forge|tool|claude|stderr)\])/gim, '$1[agent] $2')
    .replace(/^( {2}\|[@=+~-])(?=[ \t]|$)/gm, '[agent] $1')
}

/** What one run's log lines depend on beyond the event itself. */
export interface StreamState {
  /** The task's checkout: files in it are named relative to it. */
  cwd?: string
  /** Bytes of code this task may still log. */
  code: { left: number }
  /** Tool calls with no result yet, oldest first. `tests`: a command that runs tests, whose counts are worth keeping. */
  open: { id: unknown; secret: boolean; tests?: boolean }[]
}

const TEST_COMMAND = /\b(?:tests?|spec|e2e|check|playwright|cypress|vitest|jest|pytest|unittest|maestro)\b/i

function lastCount(text: string, pattern: RegExp): number | undefined {
  let found: number | undefined
  for (const match of text.matchAll(pattern)) found = Number(match[1])
  return found
}

/** "2 failed, 14 passed" from the end of what a test command printed, or ''. Built from the numbers alone. */
export function testCounts(output: string): string {
  const text = output.slice(-RESULT_CHARS)
  const failed = lastCount(text, /\b(\d{1,7}) (?:failed|failing)\b/g) ?? lastCount(text, /^# fail (\d{1,7})$/gm)
  const passed = lastCount(text, /\b(\d{1,7}) (?:passed|passing)\b/g) ?? lastCount(text, /^# pass (\d{1,7})$/gm)
  return [failed ? `${failed} failed` : '', passed === undefined ? '' : `${passed} passed`].filter(Boolean).join(', ')
}

export function streamState(cwd?: string): StreamState {
  return { cwd, code: { left: TASK_CODE_BYTES }, open: [] }
}

function filePath(input: unknown): string {
  const path = input && typeof input === 'object' ? (input as Record<string, unknown>).file_path : undefined
  return typeof path === 'string' ? path : ''
}

// Calls can run together and finish in any order, so a result says which one it belongs to unless only one is open.
function resultLine(part: any, state: StreamState): string {
  const at = state.open.findIndex(call => call.id !== undefined && call.id === part.tool_use_id)
  const which = state.open.length > 1 || (state.open.length === 1 && at < 0) ? `(${at < 0 ? 0 : state.open.length - at} back) ` : ''
  const call = at < 0 ? undefined : state.open.splice(at, 1)[0]
  const counts = call?.tests ? testCounts(resultText(part.content)) : ''
  if (!part.is_error) return `  -> ${which}ok${counts ? `: ${counts}` : ''}`
  // A refused edit quotes the file back.
  return `  -> ${which}error: ${counts ? `${counts}. ` : ''}${call?.secret ? 'hidden, this file can hold secrets' : oneLine(resultText(part.content), ARG_CHARS)}`
}

export function parseOutcome(text: string, isError: boolean): ClaudeOutcome {
  // redact() cuts first, drops a token split by the cut, then masks: a secret at the boundary never shows in part.
  const head = redact(text, RESULT_CHARS)
  const outcome: ClaudeOutcome = { text: neutralize(text.length > RESULT_CHARS ? `${head}\n…` : head), isError }
  const scan = text.slice(0, RESULT_CHARS)
  const pr = /^[ \t]*PR:[ \t]*(https:\/\/\S+)/m.exec(scan)
  if (pr) outcome.prUrl = redact(pr[1], 2000)
  const aborted = /^[ \t]*ABORTED:[ \t]*(.*)$/m.exec(scan)
  if (aborted) outcome.aborted = oneLine(aborted[1], 500)
  return outcome
}

function trimTrailingNewlines(text: string): string {
  let end = text.length
  while (end > 0 && text[end - 1] === '\n') end--
  return text.slice(0, end)
}

/** The log lines for one event (none for bookkeeping events). `state` carries what one run's events share. */
export function describeEvent(event: any, onOutcome?: (outcome: ClaudeOutcome) => void, state = streamState()): string[] {
  if (!event || typeof event !== 'object') return []
  switch (event.type) {
    case 'system':
      return event.subtype === 'init' ? [`[claude] session started${event.model ? ` (${oneLine(String(event.model), 60)})` : ''}`] : []
    case 'assistant': {
      const lines: string[] = []
      for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
        if (part?.type === 'tool_use') {
          const name = String(part.name ?? 'tool')
          const arg = firstArgument(part.input, state.cwd)
          lines.push(`[tool] ${oneLine(name, 60)}${arg ? `: ${arg}` : ''}`)
          lines.push(...changeLines(name, part.input, { cwd: state.cwd, budget: state.code }))
          const command = name === 'Bash' && typeof part.input?.command === 'string' ? part.input.command : ''
          state.open.push({ id: part.id, secret: isSecretFile(filePath(part.input)), tests: TEST_COMMAND.test(command) })
        } else if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          const text = oneLine(part.text, TEXT_CHARS)
          // The runner's own [claude] lines start with these words.
          lines.push(`[claude] ${/^(?:finished:|session started|rate limit:)/i.test(text) ? '[agent] ' : ''}${text}`)
        }
      }
      return lines
    }
    case 'user': {
      const lines: string[] = []
      for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
        if (part?.type !== 'tool_result') continue
        lines.push(resultLine(part, state))
      }
      return lines
    }
    case 'rate_limit_event': {
      const status = event.rate_limit_info?.status
      return status && status !== 'allowed' ? [`[claude] rate limit: ${oneLine(String(status), 40)}`] : []
    }
    case 'result': {
      const text = typeof event.result === 'string' ? event.result : ''
      const isError = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')
      const outcome = parseOutcome(text, isError)
      onOutcome?.(outcome)
      const turns = Number.isInteger(event.num_turns) ? `, ${event.num_turns} turns` : ''
      const secs = typeof event.duration_ms === 'number' ? `, ${(event.duration_ms / 1000).toFixed(1)}s` : ''
      const lines = [`[claude] finished: ${oneLine(String(event.subtype ?? 'done'), 40)}${turns}${secs}`]
      if (outcome.text) lines.push(trimTrailingNewlines(outcome.text))
      return lines
    }
    default:
      return []
  }
}

/** Splits stdout into lines across chunks and turns each into log lines. */
export class ClaudeStreamParser {
  private partial = ''
  private skipping = 0
  outcome: ClaudeOutcome | undefined

  private readonly state: StreamState

  constructor(private readonly maxLine = MAX_EVENT_LINE, cwd?: string) {
    this.state = streamState(cwd)
  }

  /** Feed a decoded stdout chunk; returns the log text it produced (whole lines, each ending in \n). */
  push(chunk: string): string {
    let out = ''
    let start = 0
    for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
      out += this.take(chunk.slice(start, nl), true)
      start = nl + 1
    }
    out += this.take(chunk.slice(start), false)
    return out
  }

  /** The process ended: a last line without a newline still counts. */
  end(): string {
    return this.take('', true)
  }

  private take(piece: string, complete: boolean): string {
    if (this.skipping) {
      this.skipping += piece.length
      if (!complete) return ''
      const size = this.skipping
      this.skipping = 0
      return `[forge] skipped an oversized output line (${size} characters)\n`
    }
    if (this.partial.length + piece.length > this.maxLine) {
      this.skipping = this.partial.length + piece.length
      this.partial = ''
      return complete ? this.take('', true) : ''
    }
    this.partial += piece
    if (!complete) return ''
    const line = this.partial.trim()
    this.partial = ''
    if (!line) return ''
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      // Not an event (a CLI warning, or plain text from an older CLI): keep it, shortened.
      return `${neutralize(oneLine(line, 2000))}\n`
    }
    return describeEvent(event, outcome => { this.outcome = outcome }, this.state).map(l => `${l}\n`).join('')
  }
}

/**
 * Why Claude stopped, in words for the person who started the task, or null when it did not say. Without this the
 * task only says "exited with code 1" and the reason sits in the log.
 */
export function failureReason(outcome: ClaudeOutcome | undefined): string | null {
  const text = outcome?.text?.trim() ?? ''
  if (!text) return null
  if (text.length <= 300 && /not logged in|please run \/login|oauth (?:access )?token (?:has expired|revoked|is invalid)|invalid authentication credentials/i.test(text)) {
    return 'Claude is signed out on the computer that runs the agents. Sign it in there, then run this again.'
  }
  return outcome?.isError ? oneLine(text, 300) : null
}
