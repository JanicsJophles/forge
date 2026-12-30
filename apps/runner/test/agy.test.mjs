import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import express from 'express'

test('agy selection, isolated launch and explicit continuation', async t => {
  const dir = mkdtempSync(tmpdir() + '/forge-agy-')
  const repo = dir + '/repo'
  const git = (...args) => execFileSync('git', args)
  git('init', '-q', '-b', 'main', repo)
  git('-C', repo, '-c', 'user.name=test', '-c', 'user.email=test', 'commit', '-q', '--allow-empty', '-m', 'init')
  git('-C', repo, 'remote', 'add', 'origin', '.')
  for (const name of ['git', 'chown']) symlinkSync('/usr/bin/' + name, dir + '/' + name)
  const token = 'atask_test.' + 'x'.repeat(43), pass = 'apic_test.' + 'y'.repeat(43)
  Object.assign(process.env, { PATH: dir, DATA_DIR: dir, ALLOWED_REPO_PATHS: dir, AUTO_COMMIT: 'false',
    CODEX_RUN_USER: userInfo().username,
    ATLAS_TASK_TOKEN: 'inherited', ATLAS_PICTURE_PASS: 'inherited' })
  const { db } = await import('../src/db/schema.ts')
  const { tasksRouter } = await import('../src/routes/tasks.ts')
  const server = express().use(express.json()).use(tasksRouter).listen(0, 'localhost')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const url = 'http://localhost:' + server.address().port + '/'
  process.env.ATLAS_GATEWAY_URL = url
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
  echo '{"status":"SUCCESS","response":"Gemini Models\\t Weekly Limit Remaining\\t 42%\\nGemini Models\\t Five Hour Limit Remaining\\t 0%"}'
  exit
fi
if [ "$1" = -r ] && [ "$2" = talk-1 ]; then resumed=yes; shift 2; fi
[ "$1 $2 $3 $4 $5 $6" = "--sandbox --mode accept-edits --output-format json --settings" ] || exit 7
[ "$7" = '{"permissions":{"allow":["command(pwd)"]}}' ] && [ "$8" = -p ] && [ "$#" = 9 ] || exit 6
case "$9" in
  denied) echo '{"status":"SUCCESS","conversation_id":"talk-1","response":"done","denied_actions":["private-marker"]}';;
  malformed) echo private-marker;;
  empty) echo '{"status":"SUCCESS","response":" "}' ;;
  resume) [ "$resumed" = yes ] || exit 5
    echo edited > change
    echo '{"status":"SUCCESS","response":"continued ${token} ${pass}","other":"private-marker"}';;
  *) exit 4;;
esac`)
  assert.deepEqual(await get('capabilities'), { ...original, providers: [...original.providers, 'agy'],
    remainingPercent: { agy: { weekly: 42, fiveHour: 0 } } })
  for (const [prompt, reason] of [['malformed', /invalid/], ['empty', /empty answer/], ['exit', /code 4/], ['denied', /denied/]]) {
    const task = await run(prompt)
    assert.equal(task.status, 'failed')
    assert.match(task.errorMessage, reason)
    assert.doesNotMatch(task.log, /done/)
    if (prompt === 'denied') assert.equal(task.conversationId, 'talk-1')
  }
  assert.equal((await post('resume', { conversationId: 'unknown' })).status, 400)
  const task = await run('resume', { conversationId: 'talk-1' })
  assert.equal(task.status, 'completed', task.log)
  assert.match(task.log, /continued/)
  assert.equal(readFileSync(repo + '/change', 'utf8').trim(), 'edited')
})
