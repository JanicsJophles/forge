import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from '../config.js'
import { executionIdentity } from './provider.js'

export function agyIdentity() {
  const { uid, gid, env: { HOME, USER, LOGNAME, PATH, LANG } } = executionIdentity(config.codexRunUser)
  return { uid, gid, env: { HOME, USER, LOGNAME, PATH, LANG } }
}

export function agyResult(raw: string, maxLength = Infinity) {
  if (raw.length > maxLength) return { error: 'agy result too large', answer: '', conversationId: undefined }
  let result: Record<string, unknown> | undefined
  try { result = JSON.parse(raw) } catch { /* never forward CLI diagnostics */ }
  const id = result?.conversation_id
  const conversationId = typeof id === 'string' && /^[\w-]{1,128}$/.test(id) ? id : undefined
  const denied = result?.denied_actions
  const answer = typeof result?.response === 'string' ? result.response.trim() : ''
  let error: string | undefined
  if (!raw.trim()) error = 'agy returned an empty answer'
  else if (denied && (!Array.isArray(denied) || denied.length)) error = 'agy denied an action. The requested operation is not allowed.'
  else if (result?.status !== 'SUCCESS') error = 'agy returned an invalid or unsuccessful result'
  else if (!answer) error = 'agy returned an empty answer. A command may have been refused.'
  return { answer, error, conversationId }
}

// /usage is also the sign-in probe. Only expose the Gemini rows, never the
// raw output, account information, or stderr. Coalesce concurrent probes.
async function probe() {
  try {
    const identity = agyIdentity()
    const check = promisify(execFile)('agy', ['-p', '/usage', '--output-format', 'json'], {
      ...identity, cwd: identity.env.HOME, timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 262144,
    })
    check.child.stdin?.end()
    const { answer, error } = agyResult((await check).stdout)
    if (error) return
    let weekly: number | undefined, fiveHour: number | undefined
    for (const line of answer.split('\n')) {
      const match = /^\s*Gemini[^\t]*\t\s*(Weekly|Five Hour|5[- ]hour) Limit Remaining\s+(\d{1,3})%/i.exec(line)
      if (!match || Number(match[2]) > 100) continue
      if (/weekly/i.test(match[1])) weekly = Number(match[2])
      else fiveHour = Number(match[2])
    }
    if (weekly !== undefined && fiveHour !== undefined) return { weekly, fiveHour }
  } catch { /* missing, signed out, or timed out */ }
}

let pending: ReturnType<typeof probe> | undefined
export function agyUsage() {
  return pending ??= probe().finally(() => { pending = undefined })
}
