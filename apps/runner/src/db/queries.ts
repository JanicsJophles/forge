import { LISTED } from './task-projection.js'
import { db } from './schema.js'
import type { TaskStatus } from '@forge/shared'
import type { RunnerTask as AgentTask } from '../agent/workspace.js'

interface TaskRow {
  provider: AgentTask['provider']
  auto_commit: number | null
  id: string
  repo: string
  branch: string
  prompt: string
  status: string
  log: string
  created_at: string
  started_at: string | null
  completed_at: string | null
  error_message: string | null
  commit_sha: string | null
  workspace_repo: string | null
  workspace_base: string | null
  start_id: string | null
  start_scope: string | null
  model: string | null
}

function rowToTask(row: TaskRow): AgentTask {
  return {
    provider: row.provider,
    ...(row.provider === 'agy' ? { conversationId: db.prepare('SELECT conversation_id FROM agy_conversations WHERE task_id = ?')
      .pluck().get(row.id) as string | undefined } : {}),
    model: row.model ?? undefined,
    autoCommit: row.auto_commit == null ? undefined : Boolean(row.auto_commit),
    id: row.id,
    startId: row.start_id ?? undefined,
    startScope: row.start_scope ?? undefined,
    repo: row.repo,
    branch: row.branch,
    prompt: row.prompt,
    status: row.status as TaskStatus,
    log: row.log,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    errorMessage: row.error_message ?? undefined,
    commitSha: row.commit_sha ?? undefined,
    workspace: row.workspace_repo && row.workspace_base
      ? { repo: row.workspace_repo, base: row.workspace_base } : undefined,
  }
}

export function insertTask(task: AgentTask): void {
  db.prepare(`
    INSERT INTO tasks (id, repo, branch, prompt, status, log, created_at, provider, auto_commit,
      workspace_repo, workspace_base, model, start_id, start_scope)
    VALUES (@id, @repo, @branch, @prompt, @status, @log, @createdAt, @provider, @autoCommit,
      @workspaceRepo, @workspaceBase, @model, @startId, @startScope)
  `).run({
    id: task.id,
    startId: task.startId ?? null,
    startScope: task.startScope ?? null,
    provider: task.provider ?? 'claude',
    autoCommit: task.autoCommit == null ? null : Number(task.autoCommit),
    repo: task.repo,
    branch: task.branch,
    prompt: task.prompt,
    status: task.status,
    log: task.log,
    createdAt: task.createdAt,
    workspaceRepo: task.workspace?.repo ?? null,
    workspaceBase: task.workspace?.base ?? null,
    model: task.model ?? null,
  })
}

export function saveConversation(id: string, conversationId: string) {
  db.prepare('INSERT OR REPLACE INTO agy_conversations VALUES (?, ?)').run(id, conversationId)
}

export function knownConversation(repo: string, conversationId: string) {
  return db.prepare(`SELECT 1 FROM agy_conversations JOIN tasks ON tasks.id = task_id
    WHERE COALESCE(workspace_repo, repo) = ? AND conversation_id = ?`).get(repo, conversationId)
}

export function getTask(id: string): AgentTask | undefined {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined
  return row ? rowToTask(row) : undefined
}

export function listTasks(): AgentTask[] {
  const rows = db.prepare(`SELECT * FROM tasks ${LISTED}`).all() as TaskRow[]
  return rows.map(rowToTask)
}

export function updateTaskStatus(id: string, status: TaskStatus): void {
  if (status === 'running') {
    db.prepare(`UPDATE tasks SET status = ?, started_at = datetime('now') WHERE id = ?`).run(status, id)
  } else if (status === 'completed' || status === 'failed') {
    db.prepare(`UPDATE tasks SET status = ?, completed_at = datetime('now') WHERE id = ?`).run(status, id)
  } else {
    db.prepare(`UPDATE tasks SET status = ? WHERE id = ?`).run(status, id)
  }
}

export function appendLog(id: string, chunk: string): void {
  db.prepare(`UPDATE tasks SET log = log || ? WHERE id = ?`).run(chunk, id)
}

export function setErrorMessage(id: string, message: string): void {
  db.prepare(`UPDATE tasks SET error_message = ? WHERE id = ?`).run(message, id)
}

export function setCommitSha(id: string, sha: string): void {
  db.prepare(`UPDATE tasks SET commit_sha = ? WHERE id = ?`).run(sha, id)
}

export function setTaskBranch(id: string, branch: string): void {
  db.prepare('UPDATE tasks SET branch = ? WHERE id = ?').run(branch, id)
}

export function countActiveTasks(): number {
  const row = db.prepare(
    `SELECT COUNT(*) as count FROM tasks WHERE status IN ('queued', 'running')`
  ).get() as { count: number }
  return row.count
}

export interface StartKey {
  startScope: string
  startId: string
}

function readStartId(key: StartKey) {
  return db.prepare('SELECT id FROM tasks WHERE start_scope = @startScope AND start_id = @startId')
    .pluck().get(key) as string | null | undefined
}

// WAL readers can miss an in-flight admission. Confirm a miss under the
// same lock as admission, while keeping known starts readable during writes.
const confirmStart = db.transaction(readStartId)
export function findStartId(key: StartKey) {
  const id = readStartId(key)
  return id === undefined ? confirmStart.immediate(key) : id
}

function findStart(key: StartKey) {
  return db.prepare(`SELECT id, COALESCE(workspace_repo, repo) AS repo, prompt
    FROM tasks WHERE start_scope = @startScope AND start_id = @startId`)
    .get(key) as Pick<TaskRow, 'id' | 'repo' | 'prompt'> | undefined
}

// Take the SQLite write lock before looking up a start, even across connections.
// Only the request that inserted the row may launch the agent.
export const admitTask = db.transaction((task: AgentTask, limit: number) => {
  if (task.startId && task.startScope) {
    const existing = findStart({ startScope: task.startScope, startId: task.startId })
    if (existing) {
      if (typeof existing.id !== 'string' || !existing.id) throw new Error('Invalid stored task id')
      if (existing.repo !== (task.workspace?.repo ?? task.repo) || existing.prompt !== task.prompt) {
        return { kind: 'conflict' } as const
      }
      return { kind: 'repeat', taskId: existing.id } as const
    }
  }
  if (countActiveTasks() >= limit) return { kind: 'full' } as const
  insertTask(task)
  return { kind: 'created' } as const
})
