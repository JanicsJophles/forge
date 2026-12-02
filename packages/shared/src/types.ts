export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed'

export interface AgentTask {
  id: string
  repo: string
  branch: string
  prompt: string
  status: TaskStatus
  log: string
  createdAt: string
  startedAt?: string
  completedAt?: string
  errorMessage?: string
  commitSha?: string
  // Per-task watchdog overrides in minutes (0 turns a check off). Not persisted — they only govern the live run.
  timeoutMinutes?: number
  stallMinutes?: number
  exitGraceMinutes?: number
}

export interface TaskEvent {
  type: 'log' | 'status' | 'complete' | 'error'
  data: string
  timestamp: string
}

export interface RunRequest {
  repo: string          // absolute path on the LXC / local machine
  branch?: string
  prompt: string
  autoCommit?: boolean
  // Optional per-task watchdog overrides, in minutes (0 disables that check).
  timeoutMinutes?: number
  stallMinutes?: number
  exitGraceMinutes?: number
}
