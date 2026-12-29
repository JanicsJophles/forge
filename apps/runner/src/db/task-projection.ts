import type Database from 'better-sqlite3'

// Only these two statuses finish a task. Keep unknown and NULL states visible.
const finished = "status IN ('completed', 'failed')"
const newest = 'ORDER BY created_at DESC, rowid DESC'

function readTaskList(db: Database.Database, columns: string) {
  return db.prepare(`SELECT ${columns} FROM tasks
    WHERE status IS NULL OR NOT (${finished}) OR rowid IN (
      SELECT rowid FROM tasks WHERE ${finished} ${newest} LIMIT 20
    ) ${newest}`).all() as Record<string, unknown>[]
}

const statusColumns = `id, repo, status, created_at AS createdAt,
  started_at AS startedAt, completed_at AS completedAt`

// Newer runner databases also record the selected provider and model.
function optionalColumns(db: Database.Database) {
  const columns = db.pragma('table_info(tasks)') as { name: string }[]
  return ['provider', 'model'].filter(name => columns.some(c => c.name === name))
    .map(name => `, ${name}`).join('')
}

export function readTaskStatusList(db: Database.Database) {
  return readTaskList(db, statusColumns + optionalColumns(db)).map(row => ({ ...row, read_projection_version: 1 }))
}

// Include the ask after Atlas's branch setup instructions.
const setupEnd = 'instr(substr(prompt, 1, 8192), char(10, 10))'
const previewChars = `(256 + CASE WHEN substr(prompt, 1, 12) = 'BRANCH SETUP' AND ${setupEnd} > 0
  THEN ${setupEnd} + 1 ELSE 0 END)`

export function readTaskPreviewList(db: Database.Database) {
  const rows = readTaskList(db, `${statusColumns}, branch, commit_sha AS commitSha,
    substr(prompt, 1, ${previewChars}) AS prompt, length(prompt) > ${previewChars} AS prompt_truncated,
    substr(error_message, 1, 1024) AS errorMessage, length(CAST(log AS BLOB)) > 0 AS log_truncated${optionalColumns(db)}`)
  return rows.map(row => ({ ...row, prompt_truncated: Boolean(row.prompt_truncated),
    log_truncated: Boolean(row.log_truncated), read_projection_version: 1 }))
}

export function listTasks(db: Database.Database) {
  const rows = readTaskList(db, `${statusColumns}, branch, prompt,
    error_message AS errorMessage, commit_sha AS commitSha`)
  // The original plain list omits unset optional fields.
  return rows.map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)))
}
