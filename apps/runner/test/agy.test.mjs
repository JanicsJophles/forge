import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import child, { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import express from 'express'

test('Gemini has a hard deadline even when the idle timer is off and files keep changing', async () => {
  const { StallWatchdog } = await import('../src/agent/watchdog.ts')
  const clock = new StallWatchdog({ stallMs: 0, exitGraceMs: 0 }, 0, true)
  const deadline = 3 * 60 * 60_000
  clock.output(deadline - 1)
  assert.equal(clock.check(deadline - 1), null)
  assert.match(clock.check(deadline)?.message ?? '', /3 hour time limit/)
})

test('agy selection, isolated launch and explicit continuation', async t => {
  const dir = mkdtempSync(tmpdir() + '/forge-agy-')
  const repo = dir + '/repo'
  const git = (...args) => execFileSync('git', args)
  git('init', '-q', '-b', 'main', repo)
  writeFileSync(repo + '/tracked', 'ghp_' + 'z'.repeat(36) + '\nbefore\n')
  writeFileSync(repo + '/deleted', 'before')
  writeFileSync(repo + '/.gitignore', 'ignored')
  git('-C', repo, 'add', 'tracked', 'deleted', '.gitignore')
  git('-C', repo, '-c', 'user.name=test', '-c', 'user.email=test', 'commit', '-q', '--allow-empty', '-m', 'init')
  git('-C', repo, 'remote', 'add', 'origin', '.')
  for (const name of ['chown', 'mkdir', 'ps']) symlinkSync('/usr/bin/' + name, dir + '/' + name)
  const script = (name, body) => writeFileSync(dir + '/' + name, '#!/bin/sh\n' + body, { mode: 0o755 })
  script('git', `
if [ "$2" = 'credential.helper=!/usr/bin/gh auth git-credential' ]; then
  shift 2
  case "$*" in "push "*forge/auth*)
    exec /usr/bin/git -c 'credential.helper=!${dir}/gh auth git-credential' -c remote.origin.pushurl="$(/bin/cat '${dir}/remote')" "$@";;
  esac
fi
if [ "$1" = push ]; then
  echo push >> '${dir}/pushes'
  case "$*" in *forge/no-draft*) exec /usr/bin/git "$@";; esac
  /usr/bin/git "$@" || exit 1
  exit 1
fi
exec /usr/bin/git -c user.name=test -c user.email=test "$@"`)
  script('gh', `
if [ "$*" = "auth git-credential get" ]; then echo username=fixture; echo password=private-marker; exit 0; fi
[ "$1" = pr ] || exit 2
case "$2" in
  list) if [ -f '${dir}/pr' ]; then /bin/cat '${dir}/pr'; else echo '[]'; fi;;
  create)
    case "$*" in *forge/no-draft*|*forge/quiet*|*forge/files*) exit 1;; esac
    echo create >> '${dir}/creates'
    case "$*" in *"--head forge/send --base main --draft --label hold"*) ;; *) exit 3;; esac
    echo '[{"url":"https://example.invalid/test/project/pull/1","isDraft":true,"headRefOid":"'$(git rev-parse HEAD)'"}]' > '${dir}/pr'
    exit 1;;
esac`)
  script('marker', "echo ran >> '"+dir+"/ran'")
  const token = 'atask_test.' + 'x'.repeat(43), pass = 'apic_test.' + 'y'.repeat(43)
  Object.assign(process.env, { PATH: dir, WORKSPACE_ROOT: dir, WORKSPACE_REPOS: 'sample=' + repo, DATA_DIR: dir, ALLOWED_REPO_PATHS: dir, AUTO_COMMIT: 'false',
    CODEX_RUN_USER: userInfo().username,
    ATLAS_TASK_TOKEN: 'inherited', ATLAS_PICTURE_PASS: 'inherited' })
  const exec = child.execFile
  let missing = false
  const mockExec = t.mock.method(child, 'execFile', (file, ...args) =>
    exec(file === '/usr/bin/gh' ? (missing ? dir + '/absent' : '/bin/true') : file, ...args))
  syncBuiltinESMExports()
  t.after(() => { mockExec.mock.restore(); syncBuiltinESMExports() })
  const { db } = await import('../src/db/schema.ts')
  const { tasksRouter } = await import('../src/routes/tasks.ts')
  let authenticated = false
  const server = express().use('/challenge', (req, res) => {
    authenticated = req.headers.authorization === 'Basic ' + Buffer.from('fixture:private-marker').toString('base64')
    res.set('WWW-Authenticate', 'Basic realm="fixture"').sendStatus(authenticated ? 403 : 401)
  }).use(express.json()).use(tasksRouter).listen(0, 'localhost')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const url = 'http://localhost:' + server.address().port + '/'
  process.env.ATLAS_GATEWAY_URL = url
  writeFileSync(dir + '/remote', url + 'challenge')
  const get = async path => (await fetch(url + path)).json()
  const post = (prompt, extra) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repo, prompt, provider: 'agy', atlasMcp: { token }, atlasPictures: { pass }, ...extra }) })
  async function run(prompt, extra) {
    const response = await post(prompt, extra)
    assert.equal(response.status, 201, response.ok ? undefined : await response.text())
    const { taskId } = await response.json()
    const stream = await (await fetch(url + taskId + '/stream', { signal: AbortSignal.timeout(8000) })).text()
    const task = await get(taskId)
    assert.doesNotMatch(stream + JSON.stringify(task), /atask_test|apic_test|private-marker|inherited/)
    return task
  }
  const original = await get('capabilities')
  assert.deepEqual(original.providers, ['claude', 'codex'])
  assert.deepEqual(Object.keys(original.models), ['claude'])
  assert.equal((await post('test', { model: original.models.claude[0] })).status, 400)
  assert.equal((await post(token)).status, 400)
  assert.equal((await post(pass)).status, 400)
  assert.equal((await run('missing')).status, 'failed')
  const stub = script => writeFileSync(dir + '/agy', '#!/bin/sh\n' + script, { mode: 0o755 })
  stub('echo private-marker >&2; exit 1')
  assert.deepEqual(await get('capabilities'), original)
  assert.equal((await run('test')).status, 'failed')
  stub(String.raw`
[ -z "$ATLAS_TASK_TOKEN$ATLAS_PICTURE_PASS" ] || exit 8
echo private-marker >&2
if [ "$*" = "-p /usage --output-format json" ]; then
  echo probe >> '${dir}/probes'
  if [ -f '${dir}/slow' ]; then /bin/sleep 1; fi
  echo '{"status":"SUCCESS","response":"Gemini Models\\t Weekly Limit Remaining\\t 42%\\nGemini Models\\t Five Hour Limit Remaining\\t 0%"}'
  exit
fi
if [ "$1" = -r ] && [ "$2" = talk-1 ]; then resumed=yes; shift 2; fi
[ "$1 $2 $3 $4 $5 $6" = "--sandbox --mode accept-edits --output-format json --settings" ] || exit 7
[ "$7" = '{"permissions":{"allow":["command(pwd)"]}}' ] && [ "$8" = -p ] && [ "$#" = 9 ] || exit 6
case "$9" in
  unchanged) echo '{"status":"SUCCESS","response":"ok"}';;
  stopped) echo ready > '${dir}/ready'; /bin/sleep 20;;
  moved)
    git pack-refs --all && git commit -q --allow-empty -m moved || exit 9
    echo change > tracked
    echo '{"status":"SUCCESS","response":"ok"}';;
  wrong) git switch -c other; echo change > tracked; echo '{"status":"SUCCESS","response":"ok"}';;
  files)
    (for i in 1 2 3 4 5 6 7 8; do echo change >> tracked; /bin/sleep 0.1; done) &
    echo '{"status":"SUCCESS","response":"ok"}';;
  quiet) /bin/sleep 0.7; echo change > tracked; /bin/sleep 0.4; echo '{"status":"SUCCESS","response":"ok"}';;
  held)
    echo ordinary > tracked
    echo skip > .env.local
    echo 'ghp_${"x".repeat(36)}' > ordinary
    git add .env.local
    echo '{"status":"SUCCESS","response":"ok"}';;
  planted)
    branch=$(git branch --show-current)
    git clone -q --no-checkout '${repo}' fake
    git -C fake symbolic-ref HEAD "refs/heads/$branch"
    git -C fake update-ref HEAD "$(git rev-parse HEAD)"
    git -C fake config filter.fixture.clean '${dir}/marker'
    git -C fake config core.hooksPath "$PWD/fake/.git/hooks"
    /bin/ln -s '${dir}/marker' fake/.git/hooks/pre-commit
    git -C fake config core.fsmonitor '${dir}/marker'
    echo 'tracked filter=fixture' > .gitattributes
    echo 'gitdir: fake/.git' > .git
    echo edited > tracked
    echo '{"status":"SUCCESS","response":"ok"}';;
  send|refused)
    echo after >> tracked
    echo 'export const token = input' > secrets.ts
    if [ "$(git branch --show-current)" = forge/send ]; then
      git pack-refs --all || exit 9
      [ ! -e "$(git rev-parse --git-common-dir)/refs/heads/forge/send" ] || exit 10
      git config filter.fixture.clean '${dir}/marker'
      git config diff.fixture.command '${dir}/marker'
      git config diff.fixture.textconv '${dir}/marker'
      git config core.hooksPath "$PWD"
      /bin/ln -s '${dir}/marker' pre-commit
      echo 'tracked filter=fixture diff=fixture text' > .gitattributes
      printf 'literal\r\n' >> tracked
      git config core.fsmonitor '${dir}/marker'
    fi
    /bin/rm deleted
    echo new > 'new [file]'
    echo skip > ignored
    echo 'type Auth = { token: string }; const password = input' > token.ts
    echo 'ignored*' > .gitignore
    echo pre-commit >> .gitignore
    echo skip > ignored2
    echo '{"status":"SUCCESS","response":"ok"}';;
  denied) echo '{"status":"SUCCESS","conversation_id":"talk-1","response":"done","denied_actions":["private-marker"]}';;
  malformed) echo private-marker;;
  empty) echo '{"status":"SUCCESS","response":" "}' ;;
  resume) [ "$resumed" = yes ] || exit 5
    echo edited > change
    echo '{"status":"SUCCESS","response":"continued ${token} ${pass}","other":"private-marker"}';;
  *) exit 4;;
esac`)
  for (const [prompt, reason] of [['malformed', /invalid/], ['empty', /empty answer/], ['exit', /code 4/], ['denied', /denied/]]) {
    const task = await run(prompt)
    assert.equal(task.status, 'failed')
    assert.match(task.errorMessage, reason)
    assert.doesNotMatch(task.log, /done/)
    if (prompt === 'denied') assert.equal(task.conversationId, 'talk-1')
  }
  assert.equal((await post('resume', { conversationId: 'unknown' })).status, 400)
  const task = await run('resume', { conversationId: 'talk-1' })
  assert.match(task.errorMessage, /requires a task workspace/)
  assert.match(task.log, /continued/)
  assert.equal(readFileSync(repo + '/change', 'utf8').trim(), 'edited')

  const count = name => readFileSync(dir + '/' + name, 'utf8').trim().split('\n').length
  await t.test('cached age and simultaneous reads during a slow refresh', async () => {
    const warm = await get('capabilities')
    assert.deepEqual(warm.providers, [...original.providers, 'agy'])
    assert.deepEqual(warm.remainingPercent, { agy: { weekly: 42, fiveHour: 0 } })
    const probes = count('probes')
    await delay(20)
    assert.ok((await get('capabilities')).usageAgeMs.agy >= warm.usageAgeMs.agy + 15)
    assert.equal(count('probes'), probes)
    writeFileSync(dir + '/slow', '')
    const now = Date.now
    Date.now = () => now() + 200_000
    try {
      const reads = await Promise.all([get('capabilities'), get('capabilities')])
      for (const read of reads) assert.ok(read.usageAgeMs.agy >= 200_000)
      await (await import('../src/agent/agy.ts')).agyUsage()
      assert.equal(count('probes'), probes + 1)
      assert.ok((await get('capabilities')).usageAgeMs.agy < 1000)
    } finally { Date.now = now; rmSync(dir + '/slow') }
  })
  const workspace = { repo: undefined, workspace: { repo: 'sample', base: 'main' } }
  await t.test('missing GitHub CLI stops the task before even probing agy', async () => {
    const before = count('probes')
    missing = true
    try { assert.match((await run('unchanged', workspace)).errorMessage, /cannot run .*gh/) }
    finally { missing = false }
    assert.equal(count('probes'), before)
  })
  await t.test('empty results, no edits and wrong branches cannot publish', async () => {
    assert.equal((await post('send', { ...workspace, branch: 'main' })).status, 400)
    for (const [prompt, reason] of [['unchanged', /no publishable changes/], ['wrong', /branch/], ['moved', /task branch changed/], ['empty', /empty/]]) {
      const failed = await run(prompt, workspace)
      assert.equal(failed.status, 'failed')
      assert.match(failed.errorMessage, reason, failed.log)
    }
  })
  await t.test('stop prevents publishing', async () => {
    const { taskId } = await (await post('stopped', workspace)).json()
    for (let i = 0; i < 100 && !existsSync(dir + '/ready'); i++) await delay(25)
    assert.ok(existsSync(dir + '/ready'))
    await fetch(url + taskId, { method: 'DELETE' })
    await (await fetch(url + taskId + '/stream')).text()
    assert.match((await get(taskId)).errorMessage, /cancelled/)
    assert.ok(!existsSync(dir + '/pushes'))
  })
  await t.test('a possible key holds the entire change for review', async () => {
    const held = await run('held', workspace)
    assert.equal(held.status, 'failed')
    assert.match(held.errorMessage, /needs a look.*ordinary/)
    assert.match(held.errorMessage, /\.env.local/)
    assert.ok(!held.commitSha && !existsSync(dir + '/pushes') && !existsSync(dir + '/creates'))
  })
  await t.test('publishing and cleanup never execute planted Git settings', async () => {
    const task = await run('planted', workspace)
    assert.ok(!existsSync(dir + '/ran'), task.log)
    assert.equal(task.status, 'failed')
    assert.match(task.errorMessage, /metadata/)
  })
  await t.test('a quiet live process survives the output timeout', async () => {
    const quiet = await run('quiet', { ...workspace, stallMinutes: 0.005, branch: 'forge/quiet' })
    assert.ok(quiet.commitSha, quiet.log)
  })
  await t.test('file edits keep a quiet child alive after the parent exits', async () => {
    const files = await run('files', { ...workspace, stallMinutes: 0.007, branch: 'forge/files' })
    assert.ok(files.commitSha, files.log)
  })
  await t.test('only the fixed push helper answers an HTTP challenge', async () => {
    const task = await run('refused', { ...workspace, branch: 'forge/auth' })
    assert.ok(authenticated, task.log)
    assert.match(task.errorMessage, /push refused/)
  })
  await t.test('a refused push fails without opening a draft', async () => {
    git('-C', repo, 'branch', 'forge/taken')
    const refused = await run('refused', { ...workspace, branch: 'forge/taken' })
    assert.equal(refused.status, 'failed')
    assert.match(refused.errorMessage, /push refused/, refused.log)
    assert.ok(!existsSync(dir + '/creates'))
  })
  await t.test('a push alone does not complete the task', async () => {
    const failed = await run('send', { ...workspace, branch: 'forge/no-draft' })
    assert.equal(failed.status, 'failed')
    assert.match(failed.errorMessage, /draft pull request/, failed.log)
    assert.ok(failed.commitSha)
  })
  await t.test('packed refs, lost replies and concurrent starts publish safe paths and one draft once', async () => {
    const send = { ...workspace, branch: 'forge/send', startId: 'send-once', startScope: 'test' }
    const [one, two] = await Promise.all([run('send', send), run('send', send)])
    assert.equal(one.status, 'completed', one.log)
    assert.ok(!existsSync(dir + '/ran'), one.log)
    assert.match(one.log, /workspace removed/)
    assert.equal(one.id, two.id)
    assert.match(one.log, /outcome: PR .*pull\/1/)
    assert.deepEqual(one.log.split('\n').filter(line => line.includes('ignored')), ['[forge] ignored 3 files'])
    assert.equal(git('-C', repo, 'diff', '--name-only', 'main', 'forge/send').toString(), '.gitattributes\n.gitignore\ndeleted\nnew [file]\nsecrets.ts\ntoken.ts\ntracked\n')
    assert.ok(git('-C', repo, 'show', 'forge/send:tracked').toString().endsWith('literal\r\n'))
    assert.equal(git('-C', repo, 'rev-parse', 'forge/send').toString().trim(), one.commitSha)
    assert.equal((await run('send', send)).id, one.id)
    assert.equal(count('pushes'), 5)
    assert.equal(count('creates'), 1)
  })
})
