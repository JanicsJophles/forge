import os from 'node:os'
import { installPreload, nodeOptions, probePreload, type Identity } from './preload.js'
import { encoderOf, findFfmpeg, Recorder } from './record.js'
import { gatewayOrigin, gatewaySender, type Sender } from './send.js'
import { followDemand, gatewayStream, type Demand } from './stream.js'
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

/** A runner can refuse to record whatever a workspace asks: FORGE_RECORD_TESTS=off. */
export function recordingAllowed(env = process.env): boolean {
  return !/^(?:off|0|false)$/i.test(env.FORGE_RECORD_TESTS ?? '')
}

export interface LiveHandle {
  /** Stops looking. Resolves once a recording, if there is one, was sent or given up on. Never rejects. */
  stop(): Promise<void>
}

/** Starts looking at the browsers under `pid`. Returns at once; nothing it does can fail the task. */
export function startLive(
  pid: number | undefined, token: string | undefined, env = process.env, sender?: Sender,
  homes: string[] = [os.homedir()], ffmpeg?: string | null,
): LiveHandle {
  const origin = gatewayOrigin(env.ATLAS_GATEWAY_URL)
  if (!pid || !token || !origin || !liveViewOn(env)) return { stop: async () => {} }
  const to = sender ?? gatewaySender(origin, token)
  const onMiss = env.FORGE_LIVE_DEBUG === '1' ? (why: string) => console.error(`[live] ${pid}: ${why}`) : undefined
  // The recording is the same pictures, kept. It starts with the first picture the gateway says to record.
  let recorder: Recorder | null = null
  let looked = false
  const controller = new AbortController()
  const onFrame = async (jpeg: Buffer): Promise<void> => {
    const { record } = await to.live(jpeg)
    if (controller.signal.aborted || !record || !recordingAllowed(env)) return
    if (!looked) {
      looked = true
      const found = ffmpeg === undefined ? findFfmpeg(env, homes) : ffmpeg
      const encoder = found ? encoderOf(found) : null
      if (found && encoder) recorder = new Recorder({ ffmpeg: found, encoder })
      else onMiss?.('no ffmpeg to record with')
    }
    recorder?.add(jpeg)
  }
  let watch: BrowserWatch | undefined
  let demand: Demand = 'idle'
  const pictures = { rootPid: pid, intervalMs: liveIntervalMs(env), onFrame, onMiss }
  let retry: NodeJS.Timeout | undefined
  const change = (mode: Demand, retrying = false) => {
    if (controller.signal.aborted || (!retrying && mode === demand)) return
    clearTimeout(retry)
    demand = mode
    watch?.stop()
    watch = undefined
    if (mode === 'idle') return
    const fallback = () => {
      if (watch !== trial || controller.signal.aborted) return
      trial.stop()
      watch = new BrowserWatch(pictures)
      watch.start()
      void watch.tick()
      retry = setTimeout(() => change('motion', true), 5000).unref()
    }
    const trial = new BrowserWatch({
      ...pictures,
      ...(mode === 'motion' && {
        intervalMs: 1000, motion: { publish: gatewayStream(origin, token), fallback },
      }),
    })
    watch = trial
    trial.start()
    if (mode === 'motion') void trial.tick()
  }
  if (sender) change('pictures')
  else void followDemand(origin, token, controller.signal, change)
  let stopped: Promise<void> | null = null
  return {
    stop: () => stopped ??= (async () => {
      clearTimeout(retry)
      controller.abort()
      watch?.stop()
      try {
        const video = await recorder?.finish()
        if (video) await to.keep(video, 'video/webm', 'Recording of the tests', 'recording')
      } catch { /* no recording */ }
    })(),
  }
}
