import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProvider } from '@forge/shared'

/**
 * A task's own pass to the Atlas gateway: it names one workspace and one member and expires by itself (two hours
 * by default). It is given to the agent's process as an environment variable and nowhere else: never argv, the
 * task row, the log or a file.
 */
export const TOKEN_ENV = 'ATLAS_TASK_TOKEN'
export const PICTURE_ENV = 'ATLAS_PICTURE_PASS'
const PICTURE_PASS = /^apic_[A-Za-z0-9_-]{1,440}\.[A-Za-z0-9_-]{43}$/
const TOKEN = /^atask_[A-Za-z0-9_-]{1,440}\.[A-Za-z0-9_-]{43}$/

/** The gateway's MCP endpoint, or null when this runner has none set up. */
export function atlasUrl(raw = process.env.ATLAS_GATEWAY_URL): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return `${url.origin}/mcp`
  } catch { return null }
}

/** The token in a request's `atlasMcp`, undefined when it has none; throws when one is there but malformed. */
export function taskToken(atlasMcp: unknown): string | undefined {
  if (atlasMcp === undefined) return undefined
  const token = (atlasMcp as { token?: unknown } | null)?.token
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new Error('atlasMcp is not valid')
  return token
}

export function picturePass(atlasPictures: unknown): string | undefined {
  if (atlasPictures === undefined) return undefined
  if (!atlasPictures || typeof atlasPictures !== 'object' || !('pass' in atlasPictures) || Object.keys(atlasPictures).length !== 1) {
    throw new Error('atlasPictures is not valid')
  }
  const { pass } = atlasPictures
  if (typeof pass !== 'string' || !PICTURE_PASS.test(pass)) throw new Error('atlasPictures is not valid')
  return pass
}

let claudeConfig: { url: string; file: string } | null = null
/** One config file for every Claude task. It holds the variable's name, which Claude fills in, not a token. */
function claudeConfigFile(url: string): string {
  // Temp folders get cleaned while the service runs, so it is written again when gone.
  if (claudeConfig?.url === url && existsSync(claudeConfig.file)) return claudeConfig.file
  const dir = mkdtempSync(join(tmpdir(), 'forge-atlas-'))
  chmodSync(dir, 0o755)
  const file = join(dir, 'mcp.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { atlas: { type: 'http', url, headers: { Authorization: `Bearer \${${TOKEN_ENV}}` } } } }), { mode: 0o644 })
  claudeConfig = { url, file }
  return file
}

export interface AtlasCredentials {
  token?: string
  pass?: string
}

/** What to add to the agent's launch so it can use the Atlas tools: arguments that go first, and its environment. */
export function atlasLaunch(provider: AgentProvider, { token, pass }: AtlasCredentials, url = atlasUrl()): { args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {}
  if (provider === 'agy') return { args: [], env }
  if (url && pass) env[PICTURE_ENV] = pass
  if (!token || !url) return { args: [], env }
  return {
    env: { ...env, [TOKEN_ENV]: token },
    args: provider === 'claude'
      ? ['--mcp-config', claudeConfigFile(url)]
      : ['-c', `mcp_servers.atlas.url=${JSON.stringify(url)}`, '-c', `mcp_servers.atlas.bearer_token_env_var=${JSON.stringify(TOKEN_ENV)}`],
  }
}

export function mediaToken(env: Record<string, string>): string | undefined {
  return env[TOKEN_ENV] ?? env[PICTURE_ENV]
}

/**
 * Masks this task's token in agent output about to be stored or streamed. Codex output is otherwise kept as is.
 * Output arrives in pieces, so an ending that could be the start of the token is held for the next call.
 */
export function tokenMasker(token: string | undefined): (text: string, last?: boolean) => string {
  let held = ''
  return (text, last = false) => {
    if (!token) return text
    let out = (held + text).split(token).join('***')
    held = ''
    if (last) return out
    for (let n = Math.min(token.length - 1, out.length); n > 0; n--) {
      if (out.endsWith(token.slice(0, n))) { held = out.slice(-n); out = out.slice(0, -n); break }
    }
    return out
  }
}
