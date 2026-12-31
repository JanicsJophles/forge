import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Playwright and Puppeteer talk to the Chromium they start over a pipe, which nothing else can use. To look at such a
// browser from outside, it also has to listen on a port. This is the smallest change that gets one: a file every Node
// process of the agent loads first (NODE_OPTIONS=--require), which adds `--remote-debugging-port=0` when that process
// starts a Chromium with `--remote-debugging-pipe`. Port 0 lets Chromium pick a free port on 127.0.0.1 (its default
// address; nothing here widens it) and write it to DevToolsActivePort in its profile folder, where watch.ts reads it.
//
// It must never break an agent: the file is plain old JavaScript with every step inside try/catch, it touches nothing
// unless the program being started is a Chromium that was already asked for remote debugging, and the runner only
// sets NODE_OPTIONS after a real Node process, started as the agent's user, has loaded it (probePreload).

export const PRELOAD_SOURCE = `'use strict';
// Written by the Forge runner (live view). Adds a loopback debugging port to a Chromium this process starts.
try {
  var cp = require('child_process');
  var realSpawn = cp.spawn;
  var BROWSER = /(?:^|[\\\\/])(?:chrome|chromium|chromium-browser|google-chrome(?:-stable|-beta)?|headless_shell|chrome-headless-shell|msedge|microsoft-edge(?:-stable)?|Chromium|Google Chrome(?: for Testing)?)(?:\\.exe)?$/;
  cp.spawn = function spawn(file, args) {
    try {
      if (typeof file === 'string' && Array.isArray(args) && BROWSER.test(file)) {
        var pipe = args.indexOf('--remote-debugging-pipe');
        var hasPort = false;
        for (var i = 0; i < args.length; i++) if (typeof args[i] === 'string' && args[i].indexOf('--remote-debugging-port') === 0) hasPort = true;
        if (pipe !== -1 && !hasPort) {
          var next = args.slice();
          next.splice(pipe + 1, 0, '--remote-debugging-port=0');
          var rest = Array.prototype.slice.call(arguments);
          rest[1] = next;
          return realSpawn.apply(this, rest);
        }
      }
    } catch (e) {}
    return realSpawn.apply(this, arguments);
  };
} catch (e) {}
`

const FILE = 'chromium-port.cjs'
/** NODE_OPTIONS is split on spaces, so the path may hold none, nor anything a shell or Node would read as more. */
const SAFE_PATH = /^[A-Za-z0-9_./-]+$/

/**
 * Writes the file where the agent's user can read it and returns its path, or null. A folder that outlives the
 * temp cleaner is tried first: if the file went missing while NODE_OPTIONS names it, every Node process would fail.
 */
export function installPreload(candidates: string[] = preloadFolders()): string | null {
  for (const dir of candidates) {
    try {
      if (!SAFE_PATH.test(dir)) continue
      mkdirSync(dir, { recursive: true, mode: 0o755 })
      chmodSync(dir, 0o755)
      const file = join(dir, FILE)
      if (!existsSync(file) || readFileSync(file, 'utf8') !== PRELOAD_SOURCE) writeFileSync(file, PRELOAD_SOURCE, { mode: 0o644 })
      chmodSync(file, 0o644)
      return file
    } catch { /* try the next folder */ }
  }
  return null
}

export function preloadFolders(env = process.env): string[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return [env.FORGE_LIVE_DIR, '/var/lib/forge-live', join(tmpdir(), `forge-live-${uid}`)].filter((d): d is string => !!d)
}

/** NODE_OPTIONS with the file added, keeping what was already there. */
export function nodeOptions(existing: string | undefined, file: string): string {
  const flag = `--require ${file}`
  if (existing?.includes(flag)) return existing
  return existing?.trim() ? `${existing.trim()} ${flag}` : flag
}

export interface Identity { uid?: number; gid?: number; env: NodeJS.ProcessEnv }

/**
 * Proof that the agent's Node processes still start with the file in place: one `node -e` as the agent's user with
 * the same NODE_OPTIONS, which must print the marker. Anything else and the live view stays off for the task.
 */
export function probePreload(file: string, identity: Identity, node = 'node'): boolean {
  try {
    const { uid, gid, env } = identity
    const out = spawnSync(node, ['-e', 'process.stdout.write(require("child_process").spawn.name)'], {
      uid, gid, env: { ...env, NODE_OPTIONS: nodeOptions(env.NODE_OPTIONS, file) }, encoding: 'utf8', timeout: 10_000,
    })
    return out.status === 0 && out.stdout === 'spawn'
  } catch { return false }
}
