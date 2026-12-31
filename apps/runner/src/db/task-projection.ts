import type Database from 'better-sqlite3'

export const LOG_TAIL_BYTES = 262144
export type TaskView = 'status' | 'detail'

// SQLite projects the byte suffix before materializing it in Node. A suffix can
// start inside a UTF-8 codepoint; omit only its leading continuation bytes.
export function decodeTail(bytes: Buffer): string {
  let start = 0
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}

/** The columns a database made by an older runner may not have yet. */
function optionalColumns(db: Database.Database): string {
  const have = new Set((db.pragma('table_info(tasks)') as { name: string }[]).map(column => column.name))
  return ['provider', 'model'].filter(name => have.has(name)).map(name => `, ${name}`).join('')
}

export function readTaskProjection(db: Database.Database, id: string, view: TaskView) {
  const optional = optionalColumns(db)
  const detail = view === 'detail'
    ? `, repo, branch, prompt, error_message AS errorMessage,
       substr(CAST(COALESCE(log, '') AS BLOB), -${LOG_TAIL_BYTES}) AS log_tail,
       length(CAST(COALESCE(log, '') AS BLOB)) > ${LOG_TAIL_BYTES} AS log_truncated`
    : ''
  const row = db.prepare(`SELECT id, status, created_at AS createdAt,
    started_at AS startedAt, completed_at AS completedAt, commit_sha AS commitSha
    ${optional}${detail} FROM tasks WHERE id = ?`).get(id) as Record<string, unknown> | undefined
  if (!row) return undefined
  if (view === 'detail') {
    // SQLite gives NULL, not an empty blob, for the tail of a log that has nothing in it yet.
    row.log = decodeTail((row.log_tail as Buffer | null) ?? Buffer.alloc(0))
    row.log_truncated = Boolean(row.log_truncated)
    delete row.log_tail
  }
  return { ...row, read_projection_version: 1 }
}

/** Every unfinished task, however old, and the 20 newest finished ones: newest first. */
export const LISTED = `WHERE status NOT IN ('completed', 'failed') OR id IN (
  SELECT id FROM tasks WHERE status IN ('completed', 'failed') ORDER BY created_at DESC LIMIT 20
) ORDER BY created_at DESC`

/** The same tasks as /tasks, without loading prompts or logs into Node. */
export function readTaskStatusList(db: Database.Database, id?: string): Record<string, unknown>[] {
  const optional = optionalColumns(db)
  const rows = db.prepare(`SELECT id, repo, status, created_at AS createdAt,
    started_at AS startedAt, completed_at AS completedAt${optional}
    FROM tasks ${id ? 'WHERE id = ?' : LISTED}`).all(id ? [id] : []) as Record<string, unknown>[]
  return rows.map(row => ({ ...row, read_projection_version: 1 }))
}

// Atlas puts its branch steps ("BRANCH SETUP ...", then an empty line) in front of what the person asked for. They are
// longer than the preview, so without this a list could show neither the ask nor the branch the steps name.
const SETUP_END = `instr(substr(prompt, 1, 8192), char(10, 10))`
const PREVIEW_CHARS = `(256 + CASE WHEN substr(prompt, 1, 12) = 'BRANCH SETUP' AND ${SETUP_END} > 0 THEN ${SETUP_END} + 1 ELSE 0 END)`

/** List labels need a small prompt preview, never the multi-megabyte execution log. */
export function readTaskPreviewList(db: Database.Database, id?: string): Record<string, unknown>[] {
  const optional = optionalColumns(db)
  const rows = db.prepare(`SELECT id, repo, branch, status, created_at AS createdAt,
    started_at AS startedAt, completed_at AS completedAt, commit_sha AS commitSha,
    substr(prompt, 1, ${PREVIEW_CHARS}) AS prompt, length(prompt) > ${PREVIEW_CHARS} AS prompt_truncated,
    substr(error_message, 1, 1024) AS errorMessage,
    length(COALESCE(log, '')) > 0 AS log_truncated${optional}
    FROM tasks ${id ? 'WHERE id = ?' : LISTED}`).all(id ? [id] : []) as Record<string, unknown>[]
  return rows.map(row => ({ ...row, prompt_truncated: Boolean(row.prompt_truncated),
    log_truncated: Boolean(row.log_truncated), read_projection_version: 1 }))
}
