import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProvider } from '@forge/shared'

// Every Forge agent is an Atlas agent (ATL-97): it must be able to reach the
// shared Brain knowledge graph (brain_search / brain_context / brain_capture)
// and the forge/Teska tools so context is preserved across sessions. This
// module builds the per-task MCP configuration, the standard Atlas preamble,
// and the end-of-task Brain capture — all without ever placing a credential in
// argv or in the task log.

export interface AtlasConfig {
  // Master switch. When false the runner launches agents exactly as before.
  enabled: boolean
  // Node binary + entrypoint for the Brain MCP server.
  nodeCommand: string
  entrypoint: string
  // 'mail' restricts the Brain MCP server to agent-mail tools only; 'full'
  // (the default for an Atlas agent) also exposes brain_* and forge_* tools.
  mode: 'mail' | 'full'
  // Optional gateway overrides. When unset the Brain MCP server and the capture
  // call self-resolve from ~/.config/brain-*/config.json, so secrets need never
  // be supplied by the runner.
  gatewayUrl?: string
  apiKey?: string
  // Brain project the end-of-task node is captured under.
  captureProject: string
  // Standard preamble prepended to every task prompt. Empty disables injection.
  preamble: string
}

export interface BrainServerConfig {
  command: string
  args: string[]
  env: Record<string, string>
}

// Minimal injectable surface so unit tests never touch the real filesystem,
// network, or home directory.
export interface AtlasDeps {
  existsSync: (path: string) => boolean
  mkdtempSync: (prefix: string) => string
  writeFileSync: (path: string, data: string, options: { mode: number }) => void
  rmSync: (path: string, options: { recursive: boolean; force: boolean }) => void
  readFileSync: (path: string) => string
  homedir: () => string
  fetch: typeof fetch
}

const defaultDeps: AtlasDeps = {
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync: (path: string) => readFileSync(path, 'utf8'),
  homedir: () => process.env.HOME ?? '',
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
}

export const DEFAULT_ATLAS_PREAMBLE = [
  '[Atlas agent context]',
  'You are an Atlas agent running on Forge. The shared Brain knowledge graph and the',
  'forge/Teska project tools are available to you over MCP — use them, so context is',
  'preserved across sessions.',
  '- Before starting: call brain_search / brain_context to load prior decisions and',
  '  context for this work, and review the linked Teska ticket.',
  "- While working: prefer decisions Brain already records; don't re-litigate them.",
  '- At the end: call brain_capture to save the decisions and learnings from this task',
  '  (set project + tags and include the Teska ticket key) so the next session inherits',
  '  them, then brain_link the captured node to the ticket.',
  'If Brain tools are unavailable, proceed with the task anyway and say so in your final report.',
].join('\n')

// Resolves the Atlas configuration from runner environment. Kept pure (env in,
// config out) so config.ts owns the single call and tests can build configs
// directly without importing the global config module.
export function atlasConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AtlasConfig {
  const flag = env.BRAIN_MCP_ENABLED
  const enabled = flag === undefined ? true : flag !== 'false' && flag !== '0'
  const mode = env.BRAIN_MCP_MODE === 'mail' ? 'mail' : 'full'
  const preamble = env.ATLAS_PREAMBLE !== undefined
    ? env.ATLAS_PREAMBLE
    : DEFAULT_ATLAS_PREAMBLE
  return {
    enabled,
    nodeCommand: env.BRAIN_MCP_COMMAND?.trim() || '/bin/node',
    entrypoint: env.BRAIN_MCP_ENTRYPOINT?.trim() || '/opt/brain-mail-tools/brain-mcp/index.mjs',
    mode,
    gatewayUrl: env.BRAIN_GATEWAY_URL?.trim() || undefined,
    apiKey: env.BRAIN_API_KEY?.trim() || undefined,
    captureProject: env.BRAIN_CAPTURE_PROJECT?.trim() || 'untagged',
    preamble,
  }
}

// The Brain MCP server descriptor shared by both providers. The API key is the
// only secret and is included only when the runner was explicitly configured
// with one; otherwise the server self-resolves it from its own config files.
export function brainServerConfig(cfg: AtlasConfig): BrainServerConfig {
  const env: Record<string, string> = {}
  // 'full' mode is the absence of the mail-only flag — only set it to restrict.
  if (cfg.mode === 'mail') env.BRAIN_MCP_MODE = 'mail'
  if (cfg.gatewayUrl) env.BRAIN_GATEWAY_URL = cfg.gatewayUrl
  if (cfg.apiKey) env.BRAIN_API_KEY = cfg.apiKey
  return {
    command: cfg.nodeCommand,
    args: [cfg.entrypoint],
    env,
  }
}

// The JSON document passed to `claude --mcp-config`. Uses the same shape as
// ~/.claude.json's mcpServers entries.
export function claudeMcpConfigDocument(cfg: AtlasConfig): string {
  const brain = brainServerConfig(cfg)
  return JSON.stringify({
    mcpServers: {
      brain: { type: 'stdio', command: brain.command, args: brain.args, env: brain.env },
    },
  })
}

// Codex loads MCP servers from ~/.codex/config.toml; per-run `-c key=value`
// overrides add ours. The API key is DELIBERATELY never emitted here — codex
// overrides land in argv (visible in the process list), so the Brain MCP server
// must self-resolve its key from config instead. Only non-secret wiring is set.
export function codexMcpOverrides(cfg: AtlasConfig): string[] {
  const brain = brainServerConfig(cfg)
  const overrides = [
    `-c`, `mcp_servers.brain.command=${JSON.stringify(brain.command)}`,
    `-c`, `mcp_servers.brain.args=${JSON.stringify(brain.args)}`,
  ]
  const env: Record<string, string> = {}
  if (brain.env.BRAIN_MCP_MODE) env.BRAIN_MCP_MODE = brain.env.BRAIN_MCP_MODE
  if (brain.env.BRAIN_GATEWAY_URL) env.BRAIN_GATEWAY_URL = brain.env.BRAIN_GATEWAY_URL
  if (Object.keys(env).length > 0) {
    const inline = Object.entries(env)
      .map(([key, value]) => `${key} = ${JSON.stringify(value)}`)
      .join(', ')
    overrides.push('-c', `mcp_servers.brain.env={ ${inline} }`)
  }
  return overrides
}

// Prepend the Atlas preamble to the prompt the agent receives. The commit
// message and stored task prompt are untouched — only the agent's input gains
// the preamble.
export function buildAgentPrompt(cfg: AtlasConfig, prompt: string): string {
  if (!cfg.enabled || !cfg.preamble.trim()) return prompt
  return `${cfg.preamble}\n\n---\n\n${prompt}`
}

const PR_URL_PATTERN = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g
const MAX_PR_URLS = 20

// Extract unique GitHub pull-request URLs from task output so the captured node
// can point the next session at the PR(s) the task opened.
export function extractPrUrls(text: string): string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(PR_URL_PATTERN)) {
    seen.add(match[0])
    if (seen.size >= MAX_PR_URLS) break
  }
  return [...seen]
}

// Resolve gateway + key for the capture call. Runner env wins; otherwise fall
// back to the same config files the Brain MCP server reads, so capture works
// out of the box on the runner without duplicating credentials.
export function resolveCaptureCredentials(
  cfg: AtlasConfig,
  deps: AtlasDeps = defaultDeps,
): { gatewayUrl: string; apiKey: string } | null {
  let gatewayUrl = cfg.gatewayUrl
  let apiKey = cfg.apiKey
  if (!gatewayUrl || !apiKey) {
    const home = deps.homedir()
    for (const relative of ['.config/brain-mcp/config.json', '.config/brain-sessiond/config.json']) {
      if (!home) break
      try {
        const file = JSON.parse(deps.readFileSync(join(home, relative))) as {
          gatewayUrl?: unknown
          apiKey?: unknown
        }
        if (!gatewayUrl && typeof file.gatewayUrl === 'string') gatewayUrl = file.gatewayUrl
        if (!apiKey && typeof file.apiKey === 'string') apiKey = file.apiKey
      } catch {
        // Missing or malformed — try the next candidate.
      }
    }
  }
  return gatewayUrl && apiKey ? { gatewayUrl, apiKey } : null
}

export interface TaskCaptureInput {
  taskId: string
  repo: string
  branch: string
  provider: AgentProvider
  status: 'completed' | 'failed'
  prUrls: string[]
}

export type CaptureResult = { ok: true; id?: string } | { ok: false; reason: string }

function repoName(repo: string): string {
  const trimmed = repo.replace(/\/+$/, '')
  return trimmed.split('/').pop() || trimmed
}

// Record a Brain node summarising the task so the next session can find it.
// Reuses the gateway route behind brain_capture (POST /nodes). Never throws —
// a capture failure must never change the task's own outcome.
export async function recordTaskNode(
  cfg: AtlasConfig,
  input: TaskCaptureInput,
  deps: AtlasDeps = defaultDeps,
): Promise<CaptureResult> {
  if (!cfg.enabled) return { ok: false, reason: 'Atlas context disabled' }
  const creds = resolveCaptureCredentials(cfg, deps)
  if (!creds) return { ok: false, reason: 'no Brain gateway credentials configured' }

  const name = repoName(input.repo)
  const bodyLines = [
    `Forge task on \`${name}\` (branch \`${input.branch}\`, provider ${input.provider}).`,
    `Status: **${input.status}**.`,
    input.prUrls.length ? `PRs:\n${input.prUrls.map(url => `- ${url}`).join('\n')}` : 'No pull request detected in output.',
  ]
  // A stable tag lets the gateway dedupe on re-dispatch/retry (see PR body).
  const tags = ['forge', 'atlas', `forge-task:${input.taskId}`, `repo:${name}`, input.status]

  try {
    const res = await deps.fetch(`${creds.gatewayUrl.replace(/\/+$/, '')}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': creds.apiKey },
      body: JSON.stringify({
        title: `Forge task: ${name} (${input.status})`,
        body: bodyLines.join('\n\n'),
        project: cfg.captureProject,
        type: 'agentOutput',
        tags,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return { ok: false, reason: `gateway POST /nodes → ${res.status}` }
    const parsed = (await res.json().catch(() => null)) as { data?: { id?: unknown }; id?: unknown } | null
    const id = parsed?.data?.id ?? parsed?.id
    return { ok: true, id: typeof id === 'string' ? id : undefined }
  } catch (err) {
    // Only surface the Node error code / name, never a raw message that could
    // echo the gateway URL or key.
    const code = (err as NodeJS.ErrnoException)?.code
    const label = code ?? (err instanceof Error ? err.name : 'unknown error')
    return { ok: false, reason: `Brain gateway unreachable (${label})` }
  }
}

export interface AtlasLaunch {
  // Extra argv tokens to inject into the provider command.
  claudeArgs: string[]
  codexArgs: string[]
  // Cleanup removes any temp file written for the launch (best-effort).
  cleanup: () => void
  // Set when Atlas tools could not be wired up; the task still runs without them.
  unavailableReason?: string
}

// Prepare the per-task Atlas MCP wiring. For claude this writes a 0600 temp
// mcp-config file (the only place a configured key is ever written) and returns
// `--mcp-config <file>`. For codex it returns `-c` overrides with no secret.
// On any problem it returns an unavailableReason and empty args so the caller
// runs the agent without Brain tools rather than failing the task.
export function prepareAtlasLaunch(
  provider: AgentProvider,
  cfg: AtlasConfig,
  deps: AtlasDeps = defaultDeps,
): AtlasLaunch {
  const empty: AtlasLaunch = { claudeArgs: [], codexArgs: [], cleanup: () => {} }
  if (!cfg.enabled) return { ...empty, unavailableReason: 'Atlas context disabled (BRAIN_MCP_ENABLED=false)' }
  if (!deps.existsSync(cfg.entrypoint)) {
    return { ...empty, unavailableReason: `Brain MCP entrypoint not found at ${cfg.entrypoint}` }
  }

  if (provider === 'codex') {
    return { ...empty, codexArgs: codexMcpOverrides(cfg) }
  }

  // claude: materialise the config in a 0600 temp file we delete after the task.
  let dir: string
  try {
    dir = deps.mkdtempSync(join(tmpdir(), 'forge-atlas-'))
  } catch {
    return { ...empty, unavailableReason: 'could not create a temp dir for the Brain MCP config' }
  }
  const path = join(dir, `mcp-${randomUUID()}.json`)
  try {
    deps.writeFileSync(path, claudeMcpConfigDocument(cfg), { mode: 0o600 })
  } catch {
    try { deps.rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort */ }
    return { ...empty, unavailableReason: 'could not write the Brain MCP config' }
  }
  return {
    claudeArgs: ['--mcp-config', path],
    codexArgs: [],
    cleanup: () => { try { deps.rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort */ } },
  }
}
