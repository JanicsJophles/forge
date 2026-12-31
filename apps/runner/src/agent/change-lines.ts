import { redact } from './redact.js'

// Turns a file-changing tool call (Edit, MultiEdit, Write) into log lines that carry the change itself, so a person
// can open a step of a run and read the code. The format is described at the top of claude-stream.ts.
//
// The text is agent-written and can hold anything: credentials are masked over the whole text before it is split into
// lines (a secret can span two), files that exist to hold secrets are named but never shown, and every line starts
// with a marker that neutralize() keeps out of all other agent text.

/** Most lines, and bytes, one change may add to the log. */
export const CHANGE_LINES = 80
export const CHANGE_BYTES = 6 * 1024
/** Most bytes of code one task may add. Atlas shows the last 256 KB of a log, and steps must not push steps out. */
export const TASK_CODE_BYTES = 128 * 1024
const LINE_CHARS = 300
const PATH_CHARS = 300
const CONTEXT = 3
/** Work allowed for lining up old and new text; past it, a change shows as all old lines then all new ones. */
const MAX_CELLS = 1_000_000

const SECRET_FILE = new RegExp([
  String.raw`^\.env`, String.raw`\.env$`, // .env, .env.local, prod.env
  String.raw`\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|tfvars|tfstate|ovpn|mobileprovision)$`,
  String.raw`credential`, String.raw`^secrets?(?:\.|$)`, String.raw`^id_[^.]*(?:\.pub)?$`,
  String.raw`^\.(?:npmrc|netrc|pgpass|pypirc|htpasswd|dockercfg|git-credentials|vault[-_]?pass.*)$`,
  String.raw`^(?:kubeconfig|authorized_keys|auth\.json|service[-_]?account.*\.json)$`,
].join('|'), 'i')
const SECRET_FOLDER = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|secrets?)[\\/]/i

/** Files whose content is never logged: the file is named and the log says its text was hidden. */
export function isSecretFile(path: string): boolean {
  return SECRET_FOLDER.test(path) || SECRET_FILE.test(path.split(/[\\/]/).pop() ?? '')
}

/** `path` as seen from the workspace. A file outside it keeps its full path. */
export function relativePath(path: string, cwd?: string): string {
  const root = cwd?.replace(/\/+$/, '')
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
}

// Every character some reader could treat as a line break, so no piece of a change can start a line of its own.
const BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/
// A file ends with a line break; that is not one more empty line.
function toLines(text: string): string[] {
  if (!text) return []
  const lines = text.split(BREAK)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

// Half of a key pasted without its BEGIN line is still a key: a line that is nothing but a long base64 run.
const BARE_KEY_LINE = /^[ \t]*[A-Za-z0-9+/]{60,}={0,2}[ \t]*$/gm

function cleanLines(text: string): string[] {
  return toLines(redact(text).replace(BARE_KEY_LINE, '***')).map(line => {
    // eslint-disable-next-line no-control-regex
    const clean = line.replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g, '')
    return clean.length > LINE_CHARS ? `${clean.slice(0, LINE_CHARS - 1)}…` : clean
  })
}

type Row = { kind: '=' | '-' | '+'; text: string }

/** Old and new lines in reading order. `cells` is the work budget left, shared by the edits of one call. */
function diff(a: string[], b: string[], cells: { left: number }): Row[] {
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const n = endA - start
  const m = endB - start
  const rows: Row[] = a.slice(0, start).map(text => ({ kind: '=', text }))
  if (n && m && n * m <= cells.left) {
    cells.left -= n * m
    // Longest common subsequence, filled from the end so the walk below runs forwards.
    const width = m + 1
    const best = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        best[i * width + j] = a[start + i] === b[start + j] ? best[(i + 1) * width + j + 1] + 1
          : Math.max(best[(i + 1) * width + j], best[i * width + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { rows.push({ kind: '=', text: a[start + i++] }); j++ }
      else if (i < n && (j >= m || best[(i + 1) * width + j] >= best[i * width + j + 1])) rows.push({ kind: '-', text: a[start + i++] })
      else rows.push({ kind: '+', text: b[start + j++] })
    }
  } else {
    for (let i = start; i < endA; i++) rows.push({ kind: '-', text: a[i] })
    for (let j = start; j < endB; j++) rows.push({ kind: '+', text: b[j] })
  }
  for (let i = endA; i < a.length; i++) rows.push({ kind: '=', text: a[i] })
  return rows
}

/** Changed rows with a few unchanged ones around them, as separate blocks where the gap is long. */
function blocks(rows: Row[]): Row[][] {
  const keep = new Uint8Array(rows.length)
  rows.forEach((row, i) => {
    if (row.kind !== '=') keep.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1)
  })
  const out: Row[][] = []
  rows.forEach((row, i) => {
    if (!keep[i]) return
    if (!keep[i - 1]) out.push([])
    out[out.length - 1].push(row)
  })
  return out
}

function editsOf(name: string, input: Record<string, unknown>): { old: string; new: string }[] {
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  if (name === 'Write') return [{ old: '', new: text(input.content) }]
  const edits = name === 'MultiEdit' ? (Array.isArray(input.edits) ? input.edits : []) : [input]
  return edits.filter(e => e && typeof e === 'object').map(e => ({ old: text(e.old_string), new: text(e.new_string) }))
}

/**
 * The lines to log under a `[tool]` line, or none when the call changes no file or carries no text. `budget` is what
 * the task may still add; it is reduced by what this returns.
 */
export function changeLines(name: string, input: unknown, options: { cwd?: string; budget?: { left: number } } = {}): string[] {
  if (name !== 'Edit' && name !== 'MultiEdit' && name !== 'Write') return []
  const record = input && typeof input === 'object' ? input as Record<string, unknown> : {}
  if (typeof record.file_path !== 'string' || !record.file_path) return []
  const path = redact(relativePath(record.file_path, options.cwd), PATH_CHARS).replace(/[\s\u0000-\u001f\u0085]+/g, ' ')
  const edits = editsOf(name, record)
  if (!edits.some(e => e.old || e.new)) return []
  const header = `  |@ ${path}`
  if (isSecretFile(record.file_path)) return [header, '  |~ hidden: this file can hold secrets']

  // What really changed, counted on the original text, so what is left out can be said exactly.
  const cells = { left: MAX_CELLS }
  const left = { '+': 0, '-': 0 }
  for (const edit of edits) {
    for (const row of diff(toLines(edit.old), toLines(edit.new), cells)) if (row.kind !== '=') left[row.kind]++
  }

  const budget = options.budget ?? { left: TASK_CODE_BYTES }
  let room = Math.min(CHANGE_BYTES, budget.left)
  const out: string[] = []
  const put = (line: string): boolean => {
    const size = Buffer.byteLength(line) + 1
    if (out.length >= CHANGE_LINES || size > room) return false
    room -= size
    budget.left -= size
    out.push(line)
    return true
  }
  const shown = { left: MAX_CELLS }
  write: for (const edit of edits) {
    if (room <= header.length || out.length >= CHANGE_LINES) break // nothing more fits: skip the masking work too
    for (const block of blocks(diff(cleanLines(edit.old), cleanLines(edit.new), shown))) {
      if (!put(header)) break write
      for (const row of block) {
        if (!put(`  |${row.kind} ${row.text}`)) break write
        if (row.kind !== '=') left[row.kind]--
      }
    }
  }
  if (!out.length) out.push(header)
  // A masked key can fold several lines into one, so either count can end below zero.
  const added = Math.max(0, left['+'])
  const removed = Math.max(0, left['-'])
  if (added + removed) out.push(`  |~ ${added + removed} more changed lines not kept (+${added} -${removed})`)
  return out
}
