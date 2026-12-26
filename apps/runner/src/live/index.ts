import { installPreload, nodeOptions, probePreload, type Identity } from './preload.js'
import { gatewayOrigin, gatewaySender, type Sender } from './send.js'
import { BrowserWatch } from './watch.js'

// Live view of what an agent is testing (ATL-382). Off unless the runner's environment says FORGE_LIVE_VIEW=on, so
// installing this code changes nothing by itself. See preload.ts for how a browser becomes visible, watch.ts for how
// it is looked at, and docs/live-view.md for what it costs and how to turn it on.

export function liveViewOn(env = process.env): boolean {
  return /^(?:on|1|true)$/i.test(env.FORGE_LIVE_VIEW ?? '')
}

export function liveIntervalMs(env = process.env): number {
  const seconds = Number(env.FORGE_LIVE_SECONDS)
  return Number.isFinite(seconds) && seconds >= 1 && seconds <= 60 ? Math.round(seconds * 1000) : 2000
}

const probed = new Map<string, boolean>()

/**
 * What to add to the agent's environment so the browsers it starts can be looked at: NODE_OPTIONS with the preload,
 * or nothing. Nothing when the live view is off, when there is nowhere to send pictures, or when a trial Node
 * process running as the agent's user did not start cleanly with the preload (asked once per user).
 */
export function liveLaunch(identity: Identity, token: string | undefined, env = process.env): Record<string, string> {
  if (!liveViewOn(env) || !token || !gatewayOrigin(env.ATLAS_GATEWAY_URL)) return {}
  const file = installPreload()
  if (!file) return {}
  const key = `${identity.uid ?? ''}|${file}`
  if (!probed.has(key)) probed.set(key, probePreload(file, identity))
  return probed.get(key) ? { NODE_OPTIONS: nodeOptions(identity.env.NODE_OPTIONS, file) } : {}
}

export interface LiveHandle { stop(): void }

/** Starts looking at the browsers under `pid`. Returns at once; nothing it does can fail the task. */
export function startLive(pid: number | undefined, token: string | undefined, env = process.env, sender?: Sender): LiveHandle {
  const origin = gatewayOrigin(env.ATLAS_GATEWAY_URL)
  if (!pid || !token || !origin || !liveViewOn(env)) return { stop() {} }
  const to = sender ?? gatewaySender(origin, token)
  const onMiss = env.FORGE_LIVE_DEBUG === '1' ? (why: string) => console.error(`[live] ${pid}: ${why}`) : undefined
  const watch = new BrowserWatch({ rootPid: pid, intervalMs: liveIntervalMs(env), onFrame: jpeg => to.live(jpeg), onMiss })
  watch.start()
  return { stop: () => watch.stop() }
}
