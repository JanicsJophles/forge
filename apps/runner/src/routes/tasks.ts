import { Router, Request, Response } from 'express'
import { v4 as uuidv4 } from 'uuid'
import { config } from '../config.js'
import { resolveAllowedRepo } from '../agent/repo-path.js'
import { atlasUrl, picturePass, taskToken } from '../agent/atlas.js'
import { CLAUDE_MODELS, modelProblem } from '../agent/provider.js'
import {
  isAllowedTopic, isRefName, taskWorkspacePath, validateWorkspace, workspaceLayout, workspaceTopic,
  type RunnerTask, type TaskRequest, type WorkspaceRequest,
} from '../agent/workspace.js'
import {
  admitTask,
  knownConversation,
  findStartId,
  type StartKey,
  getTask,
  listTasks,
  setErrorMessage,
  updateTaskStatus,
} from '../db/queries.js'
import { createEmitter, getEmitter } from '../agent/stream.js'
import { runTask, killTask, CANCELLED_BY_REQUEST } from '../agent/runner.js'
import { invalidWatchdogOverride } from '../agent/watchdog.js'
import { db } from '../db/schema.js'
import { readTaskProjection, readTaskStatusList, readTaskPreviewList } from '../db/task-projection.js'
import { cachedUsage } from '../agent/agy.js'

export const tasksRouter = Router()
// Claude and Codex advertise the selection contract. Only advertise agy with verified usage.
tasksRouter.get('/capabilities', async (_req, res) => {
  const { usage, age } = cachedUsage()
  const providers = ['claude', 'codex']
  if (usage) providers.push('agy')
  res.json({ startIds: 1, providerSelectionVersion: 1, providers, usageAgeMs: usage && { agy: age }, remainingPercent: usage && { agy: usage }, models: { claude: CLAUDE_MODELS },
    // The gateway sends credentials only to a runner that says it can use one.
    ...(atlasUrl() ? { atlasMcp: 1, atlasPictures: 1 } : {}) })
})

function parseStart({ startId, startScope }: { startId?: unknown; startScope?: unknown }): StartKey | string | undefined {
  if (startId === undefined) return undefined
  if (typeof startId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(startId)) {
    return 'startId must be 8–100 letters, digits, dashes or underscores'
  }
  if (typeof startScope !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(startScope)) {
    return 'startScope must be 1–100 letters, digits, dashes or underscores'
  }
  return { startId, startScope }
}

// POST /tasks — create and kick off a task
tasksRouter.post('/', (req, res) => postTask(req, res, runTask))

export function postTask(req: Request, res: Response, launch: typeof runTask) {
  const body = (req.body ?? {}) as TaskRequest & { atlasMcp?: unknown; atlasPictures?: unknown }

  if (body.provider !== undefined && body.provider !== 'claude' && body.provider !== 'codex' && body.provider !== 'agy') {
    res.status(400).json({ error: 'provider must be claude, codex or agy' })
    return
  }
  const badModel = modelProblem(body.provider ?? 'claude', body.model)
  if (badModel) {
    res.status(400).json({ error: badModel })
    return
  }
  if (body.autoCommit !== undefined && typeof body.autoCommit !== 'boolean') {
    res.status(400).json({ error: 'autoCommit must be a boolean' })
    return
  }

  for (const name of ['stallMinutes', 'exitGraceMinutes'] as const) {
    const problem = invalidWatchdogOverride(name, body[name])
    if (problem) {
      res.status(400).json({ error: problem })
      return
    }
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    res.status(400).json({ error: 'prompt is required' })
    return
  }
  if (body.workspace !== undefined && body.repo !== undefined) {
    res.status(400).json({ error: 'give repo or workspace, not both' })
    return
  }

  let atlasToken: string | undefined
  try { atlasToken = taskToken(body.atlasMcp) } catch {
    res.status(400).json({ error: 'atlasMcp is not valid' })
    return
  }

  let pass: string | undefined
  try { pass = picturePass(body.atlasPictures) } catch {
    res.status(400).json({ error: 'atlasPictures is not valid' })
    return
  }

  if (body.provider === 'agy' && (body.prompt.includes('\0') ||
      (atlasToken && body.prompt.includes(atlasToken)) || (pass && body.prompt.includes(pass)))) {
    res.status(400).json({ error: 'invalid agy prompt' })
    return
  }

  const id = uuidv4()
  let repo: string
  let branch = ''
  let workspace: WorkspaceRequest | undefined
  if (body.workspace !== undefined) {
    const checked = validateWorkspace(body.workspace, workspaceLayout)
    if ('error' in checked) {
      res.status(400).json({ error: checked.error })
      return
    }
    if (body.branch !== undefined && !isAllowedTopic(body.branch, workspaceLayout)) {
      res.status(400).json({ error: `branch must be a new topic branch under ${workspaceLayout.topicPrefixes.join(', ')}` })
      return
    }
    workspace = checked.spec
    // The worktree is created when the task starts; this is where it will be.
    repo = taskWorkspacePath(workspaceLayout, id)
    branch = workspaceTopic(id, body.branch)
  } else {
    if (typeof body.repo !== 'string' || !body.repo.trim()) {
      res.status(400).json({ error: 'repo or workspace is required' })
      return
    }
    // From here on only the canonical path is used: it reaches the root runner's chown and the agent's cwd.
    const resolved = resolveAllowedRepo(body.repo, config.allowedRepoPaths)
    if (!resolved) {
      res.status(400).json({ error: 'repo path is not in ALLOWED_REPO_PATHS' })
      return
    }
    repo = resolved
    for (const name of ['branch', 'baseBranch'] as const) {
      if (body[name] !== undefined && !isRefName(body[name])) {
        res.status(400).json({ error: `${name} must be a branch name` })
        return
      }
    }
    branch = body.branch ?? (typeof body.baseBranch === 'string' ? body.baseBranch : '')
  }

  if (body.conversationId !== undefined && (body.provider !== 'agy' ||
      typeof body.conversationId !== 'string' || !knownConversation(workspace?.repo ?? repo, body.conversationId))) {
    res.status(400).json({ error: 'unknown agy conversation for this repo' })
    return
  }
  const start = parseStart(body)
  if (typeof start === 'string') {
    res.status(400).json({ error: start })
    return
  }

  const task: RunnerTask = {
    id,
    ...start,
    ...(body.conversationId ? { conversationId: body.conversationId } : {}),
    provider: body.provider ?? 'claude',
    ...(body.model ? { model: body.model } : {}),
    autoCommit: body.autoCommit ?? config.autoCommit,
    repo,
    branch,
    prompt: body.prompt,
    status: 'queued',
    log: '',
    createdAt: new Date().toISOString(),
    ...(workspace ? { workspace } : { checkout: {
      base: typeof body.baseBranch === 'string' ? body.baseBranch : undefined, branch: body.branch,
    } }),
    ...(typeof body.stallMinutes === 'number' ? { stallMinutes: body.stallMinutes } : {}),
    ...(typeof body.exitGraceMinutes === 'number' ? { exitGraceMinutes: body.exitGraceMinutes } : {}),
  }

  let admission
  try {
    admission = admitTask.immediate(task, config.maxConcurrentTasks)
  } catch (err) {
    if (!start) throw err
    return unknownStart(res)
  }
  if (admission.kind === 'repeat') {
    res.status(201).json({ taskId: admission.taskId })
    return
  }
  if (admission.kind === 'conflict') {
    res.status(409).json({ error: 'startId already used for a different repo or prompt in this scope' })
    return
  }
  if (admission.kind === 'full') {
    res.status(429).json({ error: 'max concurrent tasks reached' })
    return
  }

  const emitter = createEmitter(task.id)

  // Run async — do not await here
  launch(task, emitter, { token: atlasToken, pass }).catch((err) => {
    console.error('[runner] uncaught error in runTask', err)
  })

  res.status(201).json({ taskId: task.id })
}

function unknownStart(res: Response) {
  res.status(503).json({ error: 'start outcome unknown' })
}

// GET /tasks — every unfinished task and the 20 newest finished ones
tasksRouter.get('/', (req: Request, res: Response) => {
  const start = parseStart(req.query)
  if (typeof start === 'string') {
    res.status(400).json({ error: start })
    return
  }
  if (start) {
    res.set('Cache-Control', 'no-store')
    try {
      const id = findStartId(start)
      if (id === undefined) {
        res.json([])
        return
      }
      if (typeof id !== 'string' || !id) return unknownStart(res)
      const rows = req.query.view === 'status' ? readTaskStatusList(db, id)
        : req.query.view === 'list' ? readTaskPreviewList(db, id) : [getTask(id)]
      if (rows.length !== 1 || rows[0]?.id !== id) return unknownStart(res)
      res.json(rows)
    } catch {
      unknownStart(res)
    }
    return
  }
  res.json(req.query.view === 'status' ? readTaskStatusList(db)
    : req.query.view === 'list' ? readTaskPreviewList(db) : listTasks())
})

// GET /tasks/:id — single task
tasksRouter.get('/:id', (req: Request, res: Response) => {
  const view = req.query.view
  const task = view === 'status' || view === 'detail'
    ? readTaskProjection(db, req.params.id, view)
    : getTask(req.params.id)
  if (!task) {
    res.status(404).json({ error: 'task not found' })
    return
  }
  res.json(task)
})

// GET /tasks/:id/stream — SSE stream
tasksRouter.get('/:id/stream', (req: Request, res: Response) => {
  const task = getTask(req.params.id)
  if (!task) {
    res.status(404).json({ error: 'task not found' })
    return
  }

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no') // disable nginx buffering
  res.flushHeaders()

  function send(event: string, data: string) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  // Catch-up: send existing log immediately for reconnects
  if (task.log) {
    send('log', task.log)
  }

  // If already terminal, send final status and close
  if (task.status === 'completed' || task.status === 'failed') {
    send(task.status === 'completed' ? 'complete' : 'error', task.status)
    res.end()
    return
  }

  const emitter = getEmitter(task.id)
  if (!emitter) {
    // Task was running but emitter is gone (e.g. process crashed) — close
    send('error', 'task emitter not found — task may have crashed')
    res.end()
    return
  }

  // Ping every 15s to keep connection alive through proxies/load balancers
  const ping = setInterval(() => {
    res.write(': ping\n\n')
  }, 15_000)

  function onEvent(taskEvent: { type: string; data: string }) {
    send(taskEvent.type, taskEvent.data)
  }

  function onDone() {
    cleanup()
    res.end()
  }

  function cleanup() {
    clearInterval(ping)
    emitter!.off('event', onEvent)
    emitter!.off('done', onDone)
  }

  emitter.on('event', onEvent)
  emitter.on('done', onDone)

  // Clean up if client disconnects early
  req.on('close', cleanup)
})

// DELETE /tasks/:id — kill active task
tasksRouter.delete('/:id', (req: Request, res: Response) => {
  const task = getTask(req.params.id)
  if (!task) {
    res.status(404).json({ error: 'task not found' })
    return
  }

  if (task.status !== 'running' && task.status !== 'queued') {
    res.status(409).json({ error: 'task is not active' })
    return
  }

  const killed = killTask(task.id)
  if (!killed) {
    // Queued but not started yet: nothing to stop
    setErrorMessage(task.id, CANCELLED_BY_REQUEST)
    updateTaskStatus(task.id, 'failed')
  }

  res.json({ ok: true })
})
