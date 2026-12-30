import { execFileSync, spawn } from 'node:child_process'
import { userInfo } from 'node:os'
import type { AgentProvider } from '@forge/shared'

/** The Claude models a task may ask for. The gateway offers what `GET /tasks/capabilities` lists here, nothing else. */
export const CLAUDE_MODELS = ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'] as const

/** Why this model cannot run on this engine, in words for the person who picked it. Null when it can, or none was picked. */
export function modelProblem(provider: AgentProvider, model: unknown): string | null {
  if (model === undefined) return null
  if (provider !== 'claude') return 'a model can only be picked for Claude Code'
  return (CLAUDE_MODELS as readonly unknown[]).includes(model) ? null : `model must be one of ${CLAUDE_MODELS.join(', ')}`
}

// These prefixes may run OUTSIDE the sandbox. Never add a shell, interpreter or command dispatcher.
const agySettings = JSON.stringify({ permissions: { allow: ['command(pwd)'] } })

export function providerCommand(provider: AgentProvider, model?: string): { command: string; args: string[] } {
  switch (provider) {
    // stream-json (which needs --verbose with -p) gives one event per line: the runner turns them into live log lines.
    // FORGE_CLAUDE_COMMAND points tests (or a pinned install) at another binary; it takes the same arguments.
    case 'claude': return {
      command: process.env.FORGE_CLAUDE_COMMAND || 'claude',
      args: ['--dangerously-skip-permissions', '-p', '--output-format', 'stream-json', '--verbose', ...(model ? ['--model', model] : [])],
    }
    // Stdin keeps user prompts out of argv. Codex's own sandbox (bubblewrap) cannot create its mount namespace in
    // the runner's unprivileged LXC ("bwrap: Failed to make / slave: Permission denied"), so every shell command
    // failed while the task still reported success. Like Claude above, Codex relies on the container and the
    // non-root run user (executionIdentity refuses uid 0) as its sandbox.
    case 'codex': return { command: 'codex', args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '-'] }
    case 'agy': return {
      command: 'agy', args: ['--sandbox', '--mode', 'accept-edits', '--output-format', 'json', '--settings', agySettings, '-p'],
    }
    default: throw new Error('Unsupported agent provider')
  }
}

export function executionIdentity(username: string) {
  const current = userInfo()
  let uid = current.uid, gid = current.gid, home = current.homedir
  if (username !== current.username) {
    const fields = execFileSync('getent', ['passwd', username], { encoding: 'utf8', timeout: 5000 }).trim().split(':')
    uid = Number(fields[2]); gid = Number(fields[3]); home = fields[5]
    if (fields[0] !== username || !Number.isInteger(uid) || !Number.isInteger(gid) || !home?.startsWith('/')) {
      throw new Error('Invalid runner account')
    }
  }
  if (uid === 0) throw new Error('Agent runner must use a non-root account')
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USER: username, LOGNAME: username }
  // Never borrow the service/root account's credential directory or API keys.
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ATLAS_TASK_TOKEN', 'ATLAS_PICTURE_PASS']) delete env[key]
  return { uid, gid, env }
}

export function checkCodexLogin(options: ReturnType<typeof executionIdentity>): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('codex', ['login', 'status'], { ...options, stdio: 'ignore' })
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('Codex login check timed out')) }, 10_000)
    proc.once('error', () => { clearTimeout(timer); reject(new Error('Codex CLI is unavailable for the configured runner account')) })
    proc.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error('Codex is not signed in. Run codex login --device-auth as CODEX_RUN_USER on the runner host.'))
    })
  })
}
