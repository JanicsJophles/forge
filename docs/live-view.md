# Live view: what an agent is testing, as it tests

Atlas shows a running task's browser on the task's page, refreshed every two seconds (ATL-382). The runner makes
that possible. It is **off** until the runner's environment says `FORGE_LIVE_VIEW=on`, so installing this code
changes nothing by itself.

## How it works

Playwright and Puppeteer talk to the Chromium they start over a pipe. Nothing outside can use a pipe, so a browser
started that way cannot be looked at. Two small parts fix that without the agent doing anything:

1. **A port for the browser** (`src/live/preload.ts`). The agent's environment gets
   `NODE_OPTIONS=--require <file>`. The file is loaded by every Node process the agent starts. It does one thing:
   when that process starts a Chromium with `--remote-debugging-pipe`, it adds `--remote-debugging-port=0`.
   Chromium then also listens on a free port on `127.0.0.1` (its default; nothing widens it) and writes the port to
   `DevToolsActivePort` in its profile folder. Every other program, and a Chromium started any other way, is
   started exactly as before.
2. **A watcher** (`src/live/watch.ts`). Every two seconds the runner lists the processes under the task's agent
   (`proctree.ts`), finds a Chromium among them, reads its port, and asks the first real page for one JPEG of at
   most 1024 x 768 (`Page.startScreencast` for a single frame, which scales inside the browser). It sends the JPEG
   to the Atlas gateway with the task's own pass (`POST /forge/task-media`, header `x-live: 1`). The gateway keeps
   only the newest one, in memory.

Chosen over the alternatives because:

- **A watcher alone cannot work.** With only a pipe there is no port to connect to, and a headless browser has no
  window to photograph. This was checked: Playwright 1.65 reads no environment variable that adds browser arguments.
- **A wrapper around the browser binary** would need Playwright pointed at it, which only the agent's own code or
  config can do.

## What it costs

Measured on a Mac with Playwright 1.65 and its headless Chromium, the same 4 tests run 4 times each way:

| | Tests took | 
|---|---|
| Without | 22.3 s on average (21.5 to 23.7) |
| With | 22.5 s on average (21.5 to 24.3) |

The difference is smaller than the spread between two identical runs. One picture takes the browser 6 to 18 ms and
is 11 to 22 KB for a simple page. The watcher used about 80 ms of processor time in 22 s. In memory it holds one
picture at a time (at most 300 KB; a larger one is dropped) plus one small process listing. It has **not** been
measured on the Linux build machine.

## Rules it keeps

- Only browsers that descend from the task's own agent process are looked at.
- Only `127.0.0.1`. The page is asked for a picture and nothing else; no script runs in it and nothing is clicked.
- One picture at a time. Every step has a deadline of 2.5 s. A failure is "no picture this time": nothing is thrown
  at the task and nothing is written to its log.
- The pass ran out, or the gateway is older than this: after five refusals the task stops sending. A gateway that
  would keep live pictures as ordinary pictures gets one, then no more.
- `NODE_OPTIONS` is only set after a trial `node` process, started as the agent's user with the same setting, has
  loaded the file. If that fails the task runs without the live view.

## What can go wrong

- **The file goes missing while a task runs.** Then every `node` the agent starts fails with "Cannot find module".
  This is why the file is written to `/var/lib/forge-live` (or `FORGE_LIVE_DIR`), not to a temp folder that gets
  cleaned, and only falls back to the temp folder when that cannot be created. Do not delete that folder while
  tasks run.
- **Anything on the machine can reach the port.** The port is on loopback, so only programs on the build machine can
  connect, but any of them can, including another task's agent. Agents on one runner already share one user account
  and can read each other's files, so this adds no new reach. On a runner shared by people who must not see each
  other's work it would.
- **A command sets `NODE_OPTIONS` itself.** Then ours is replaced for that command and there is no picture.
- **Firefox and WebKit** are not shown. Neither are browsers started by programs that are not Node (they would need
  to pass `--remote-debugging-port` themselves; one that does is shown).

## Turn it on

1. Update the gateway first (it must know `x-live`).
2. On the runner: `git pull`, `npm ci`, `npm run build`.
3. Add to the runner's `.env`: `FORGE_LIVE_VIEW=on`. `ATLAS_GATEWAY_URL` must already be set (the Atlas tools use
   it). Optional: `FORGE_LIVE_SECONDS=2` (1 to 60), `FORGE_LIVE_DIR=/var/lib/forge-live`.
4. Restart the runner when no task is running.
5. Check: `ls -l /var/lib/forge-live/chromium-port.cjs` shows a file everyone can read, and
   `sudo -u forge env NODE_OPTIONS="--require /var/lib/forge-live/chromium-port.cjs" node -e 'console.log(require("child_process").spawn.name)'`
   prints `spawn`.

No picture on a task that is testing in a browser: add `FORGE_LIVE_DEBUG=1` and restart. The runner's own log
(not the task's) then says, for each two seconds without a picture, which of these it was: no browser under the
agent, a browser with no port yet, or a browser with no page to show.

To turn it off: remove the line and restart. Running tasks keep the setting they started with.

## Recording the tests

A workspace can ask for a video of its agents' tests (Atlas: Settings > General > Test recordings; off by
default). The runner does not need to be told: each time the gateway takes a live picture it answers whether that
workspace wants a recording, and the runner then keeps the same pictures.

- **What it is.** The live view's own pictures, one every two seconds, written to one WebM by `ffmpeg` and played
  back at four pictures a second. Nothing more is taken from the browser. A 66 second test run gave a 7.5 second,
  140 KB video.
- **Where it goes.** When the task ends the video is sent to the gateway with the task's pass, like the pictures an
  agent sends itself, and shows under "What the agent saw". The file on the runner is removed as soon as it is sent
  or given up on. The gateway keeps at most 25 MB of recordings per task and removes them after 14 days.
- **Limits on the runner.** One `ffmpeg` per task, on one thread, at the lowest priority. At most 900 pictures
  (30 minutes of testing) and 20 MB, after which the recording ends and the task goes on. A picture that arrives
  while `ffmpeg` is behind is dropped, not queued. A window that changes size mid-run is left out from then on.
- **Which ffmpeg.** `FORGE_FFMPEG` if set, else `ffmpeg` on the runner's PATH, else the small one Playwright
  installs for its own videos (`~/.cache/ms-playwright/ffmpeg-*`, looked for in the agent user's home and the
  runner's). None of them: no recording, and with `FORGE_LIVE_DEBUG=1` the log says so.
- **Off switch on the runner.** `FORGE_RECORD_TESTS=off` refuses recordings for every workspace.
- **Needs** the live view (`FORGE_LIVE_VIEW=on`): no pictures, no recording.

## The Android test phone (not built)

The phone is an emulator on another host. It plugs into the same path at one point: the watcher's `take` function.

- Today `take(port)` asks a Chromium for a JPEG. A second source would run `adb exec-out screencap -p` against the
  phone (about 1 to 2 MB PNG at 1080 x 2400), scale and re-encode it to a JPEG under 300 KB, and hand it to the same
  `onFrame`. Everything after that (the pass, the gateway, who may see it, the page) is unchanged.
- When to take it: only while the task's own process tree holds an `adb`, `maestro` or `flutter` process, so a phone
  another task is using is never shown as this task's.
- What is missing: the runner has no way to reach the phone (it lives on the office host behind a private network),
  nothing on the runner scales a PNG (it needs `ffmpeg` or a small image library), and one phone shared by several
  tasks needs a rule for whose picture it is.

## iOS

Not possible on this runner. An iOS simulator needs a Mac and agents run on Linux. There is nothing to plug in
until agents can run on a Mac; Atlas shows no iOS view.

## Viewer-controlled motion (requires gateway support)

With live view enabled the runner first opens one authenticated `GET /forge/task-media/demand` per task.
Both new routes use the same bearer pass as pictures. The gateway must flush 200 headers within five seconds,
with `Content-Type: application/octet-stream`, no buffering and no caching. Send the current state as one ASCII
byte immediately and on changes. Renew active states every second. No separators.

| Byte | Runner behavior |
| --- | --- |
| `0` | Stop watching. Only the demand connection remains open. |
| `1` | Use the existing picture endpoint and recording policy. |
| `2` | Stream motion. On failure send pictures temporarily and retry motion after five seconds. |

Only request motion with an authorized viewer. Select pictures for workspaces requiring the existing recording
workflow. An idle gateway needs no heartbeat. Active states expire after three seconds without renewal.
Disconnects stop capture and retry the control connection after two seconds. Once the channel was open, a 401 or
403 ends the watch. Before that, 401, 403, 404, 405 and 501 all select legacy snapshots for the task: a gateway
without this route may refuse the pass before it looks for the route, and each snapshot is checked on its own.

Motion is a single streaming `POST /forge/task-media/motion`, content type `application/octet-stream`.
Read records across arbitrary chunk boundaries. Each has a 4-byte unsigned big-endian JPEG length (up to
512 KiB), 8-byte unsigned big-endian capture time (Unix milliseconds), then exactly that many JPEG bytes.
Use the JPEG dimensions, at most 1920 by 1080. Keep the upload open. A response or interruption ends motion.
Discard partial records on close. The sender skips frames during a pending write. A blocked write (500 ms),
invalid or stale frame (over 250 ms), lost browser or failed command interrupts motion. A quiet page keeps
its session open with a read-only browser health check. Idle demand cancels retries.

Start at native size capped at 1080p and 60 fps. When busy, sample every second paint, then limit the same
cadence to 1280 by 720, then sample every fourth paint. Under persistent pressure release capture for 300 ms
between samples on the same upload. Probe for recovery and climb one step at a time. Dimensions may change
within a POST. Eight intervals estimate paint time relative to 60 Hz, accounting for skipped paints. More
than 25% extra time or repeated late or blocked deliveries triggers a reduction. Sparse paints alone do not.
Three healthy windows allow an increase. This estimates pressure, not actual task slowdown. No page scripts
or additional encoder run.

The gateway must bind both routes to the pass's run, enforce task and private-note visibility on every
subscription and revocation, and stop forwarding immediately on loss of access. Keep only the latest frame
in memory. Relay to authorized subscribers over a binary connection, with no history or slow-client queue.
The page should subscribe only while visible, decode as JPEG, preserve aspect ratio, discard superseded
frames, and remove the live indicator within a second of the last fresh capture. Resume timestamped snapshot
polling on interruption. Do not display an old snapshot as live.
