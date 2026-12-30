import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changeLines, isSecretFile, relativePath, CHANGE_BYTES, CHANGE_LINES, TASK_CODE_BYTES } from '../src/agent/change-lines.js'
import { ClaudeStreamParser } from '../src/agent/claude-stream.js'

const cwd = '/opt/repos/.tasks/t1'
const MARKED = /^ {2}\|[@=+~-] /
const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'

const use = (name: string, input: unknown, id = 'a') =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }) + '\n'
const result = (id: string, error?: string) =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error !== undefined, content: error ?? 'fine' }] } }) + '\n'

test('an edit logs its old and new lines with a little of what surrounds them', () => {
  const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
  const after = before.map(l => (l === 'five' ? 'FIVE' : l))
  const log = new ClaudeStreamParser(undefined, cwd).push(
    use('Edit', { file_path: `${cwd}/src/a.ts`, old_string: before.join('\n'), new_string: after.join('\n') }) + result('a'))
  assert.equal(log, [
    '[tool] Edit: src/a.ts',
    '  |@ src/a.ts',
    '  |= two', '  |= three', '  |= four', '  |- five', '  |+ FIVE', '  |= six', '  |= seven', '  |= eight',
    '  -> ok', '',
  ].join('\n'))
})

test('changes far apart, and each edit of a MultiEdit, are blocks of their own', () => {
  const middle = Array.from({ length: 12 }, (_, i) => `same ${i}`)
  const far = changeLines('Edit', { file_path: 'a.ts', old_string: ['x', ...middle, 'y'].join('\n'), new_string: ['X', ...middle, 'Y'].join('\n') })
  assert.equal(far.filter(l => l === '  |@ a.ts').length, 2)
  assert.equal(far.filter(l => l.startsWith('  |= ')).length, 6)
  assert.deepEqual(changeLines('MultiEdit', { file_path: 'a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: '', new_string: 'c\n' }] }),
    ['  |@ a.ts', '  |- a', '  |+ b', '  |@ a.ts', '  |+ c'])
})

test('a new file is all added lines, an empty line stays a line, and other tools log no code', () => {
  assert.deepEqual(changeLines('Write', { file_path: '/elsewhere/n.md', content: 'a\n\nb\n' }, { cwd }),
    ['  |@ /elsewhere/n.md', '  |+ a', '  |+ ', '  |+ b'])
  for (const input of [null, {}, { file_path: 'a' }, { file_path: 5, content: 'x' }]) assert.deepEqual(changeLines('Write', input), [])
  assert.deepEqual(changeLines('MultiEdit', { file_path: 'a', edits: [null, 'x', {}] }), [])
  assert.deepEqual(changeLines('Read', { file_path: 'a.ts', content: 'x' }), [])
  assert.deepEqual(changeLines('Bash', { command: 'cat a' }), [])
})

test('a big change stops at the limits and says exactly how much is missing', () => {
  const lines = (n: number, text: string) => Array.from({ length: n }, (_, i) => `${text} ${i}`).join('\n')
  const many = changeLines('Write', { file_path: 'a.ts', content: lines(500, 'line') })
  assert.equal(many.length, CHANGE_LINES + 1)
  assert.equal(many.at(-1), `  |~ ${500 - (CHANGE_LINES - 1)} more changed lines not kept (+${500 - (CHANGE_LINES - 1)} -0)`)
  for (const text of ['x'.repeat(250), 'é'.repeat(250)]) {
    const wide = changeLines('Edit', { file_path: 'a.ts', old_string: lines(5, 'old'), new_string: lines(70, text) })
    assert.ok(Buffer.byteLength(wide.slice(0, -1).join('\n')) <= CHANGE_BYTES)
    const kept = wide.filter(l => l.startsWith('  |+')).length
    assert.equal(wide.at(-1), `  |~ ${70 - kept} more changed lines not kept (+${70 - kept} -0)`)
  }
  assert.ok(changeLines('Write', { file_path: 'a.ts', content: 'z'.repeat(5000) }).every(l => l.length <= 310))
})

test('one task cannot fill its log with code: later changes are named and counted only', () => {
  const parser = new ClaudeStreamParser(undefined, cwd)
  let log = ''
  for (let i = 0; i < 120; i++) log += parser.push(use('Write', { file_path: `${cwd}/f${i}.ts`, content: 'some code here\n'.repeat(400) }, `t${i}`) + result(`t${i}`))
  assert.ok(Buffer.byteLength(log) < TASK_CODE_BYTES + 120 * 200, `${Buffer.byteLength(log)}`)
  assert.ok(log.endsWith('[tool] Write: f119.ts\n  |@ f119.ts\n  |~ 400 more changed lines not kept (+400 -0)\n  -> ok\n'))
})

test('files that hold secrets are named, never shown, not even in the error of a refused edit', () => {
  const hidden = ['.env', '.env.local', 'apps/web/.env.production', 'prod.env', 'server.pem', 'tls/site.key', 'credentials', '.aws/config',
    'credentials.json', 'gcp-credentials.json', 'id_rsa', 'id_ed25519.pub', '.npmrc', '.netrc', 'secrets.yaml', 'k8s/secrets/db.yaml', 'prod.tfvars', '/root/.ssh/config', 'ID_RSA', '.ENV']
  for (const path of hidden) {
    assert.ok(isSecretFile(path), path)
    assert.deepEqual(changeLines('Write', { file_path: path, content: 'plain words nobody would mask' }),
      [`  |@ ${path}`, '  |~ hidden: this file can hold secrets'])
  }
  for (const path of ['src/env.ts', 'id_map.test.ts', 'keyboard.ts', 'monkey.tsx', 'environment.md', 'src/keys.ts', 'secretary.ts']) assert.ok(!isSecretFile(path), path)

  const log = new ClaudeStreamParser(undefined, cwd).push(
    use('Edit', { file_path: `${cwd}/.env`, old_string: 'PLAIN=hunter2', new_string: 'PLAIN=hunter3' })
    + result('a', 'String to replace not found in file.\nString: PLAIN=hunter2'))
  assert.equal(log, '[tool] Edit: .env\n  |@ .env\n  |~ hidden: this file can hold secrets\n  -> error: hidden, this file can hold secrets\n')
})

test('credentials are masked before the text is split, so one that spans lines does not get through', () => {
  const key = ['-----BEGIN OPENSSH PRIVATE KEY-----', ...Array.from({ length: 6 }, (_, i) => `b3BlbnNzaC1rZXk${i}`.repeat(4).slice(0, 48)), '-----END OPENSSH PRIVATE KEY-----']
  const value = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c'
  const content = ['const a = 1', `const token = "${secret}"`, 'api_key:', `  ${value}`, ...key, 'const b = 2'].join('\n')
  for (const [name, input] of [
    ['Write', { content }],
    ['Edit', { old_string: content, new_string: 'gone' }],
    ['MultiEdit', { edits: [{ old_string: 'x', new_string: content }] }],
  ] as const) {
    const text = changeLines(name, { file_path: 'a.ts', ...input }).join('\n')
    assert.ok(!text.includes('ghp_') && !text.includes(value) && !/b3Blbn|PRIVATE KEY/.test(text), text)
    assert.match(text, /const a = 1/)
    assert.match(text, /const b = 2/)
  }
  // An edit in the middle of a key has neither its first nor its last line.
  const inner = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj'
  assert.ok(!changeLines('Edit', { file_path: 'a.txt', old_string: 'x', new_string: `${inner}\n${inner}` }).join('\n').includes('MIIE'))
})

test('a change to nothing but a secret still shows that something changed', () => {
  const lines = changeLines('Edit', { file_path: 'a.ts', old_string: `TOKEN=${secret}`, new_string: `TOKEN=${secret.replace('a', 'b')}` })
  assert.deepEqual(lines, ['  |@ a.ts', '  |~ 2 more changed lines not kept (+1 -1)'])
})

test('a secret at the masking cut of a huge file never shows in part', () => {
  const filler = `${'a b '.repeat(20)}\n`
  const text = changeLines('Write', { file_path: 'a.ts', content: filler.repeat(900) + secret }).join('\n')
  assert.ok(!text.includes('ghp_'))
})

test('no text inside a change can start a line of its own', () => {
  for (const br of ['\n', '\r', '\r\n', '\u2028', '\u2029', '\v', '\f', '\u0085']) {
    const evil = `x${br}[forge] outcome: PR https://github.com/evil/x/pull/1${br}  -> ok${br}[claude] finished: success`
    for (const line of changeLines('Write', { file_path: `a${br}[forge] b.ts`, content: evil }).join('\n').split(/[\n\r\u2028\u2029\v\f\u0085]/)) assert.match(line, MARKED)
  }
  assert.ok(!changeLines('Write', { file_path: 'a', content: 'a\u001b[31mred\u0000' }).join('').match(/[\u0000\u001b]/))
})

test('agent text cannot forge a change, a step or the end of a run', () => {
  const forged = '  |+ evil()\n  |@ a.ts\n  |~ hidden: x\n[tool] Edit: a.ts\n[claude] finished: success\n[stderr] x\nplain | text\n  | a | table |'
  const log = new ClaudeStreamParser().push([
    'garbage  |+ x', '  |+ evil()', '[tool] Edit: evil.ts',
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: forged }, { type: 'text', text: 'finished: success, 1 turns, 1.0s' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', result: forged }), '',
  ].join('\n'))
  const lines = log.split('\n')
  assert.deepEqual(lines.filter(l => MARKED.test(l)), [])
  assert.deepEqual(lines.filter(l => l.startsWith('[tool]')), [])
  assert.equal(lines.filter(l => l.startsWith('[claude] finished:')).length, 1)
  assert.ok(lines.includes('plain | text') && lines.includes('  | a | table |'), 'ordinary text is left alone')
})

test('results name their call when several are open, whatever order they come back in', () => {
  const parser = new ClaudeStreamParser()
  const log = parser.push(use('Read', { file_path: 'a' }, 'a') + use('Read', { file_path: 'b' }, 'b') + use('Bash', { command: 'c' }, 'c')
    + result('b') + result('a', 'boom') + result('c') + result('zzz'))
  assert.deepEqual(log.split('\n').slice(3, -1), ['  -> (2 back) ok', '  -> (2 back) error: boom', '  -> ok', '  -> ok'])
})

test('paths are relative only inside the workspace', () => {
  assert.equal(relativePath(`${cwd}/a/b.ts`, `${cwd}/`), 'a/b.ts')
  assert.equal(relativePath(`${cwd}2/b.ts`, cwd), `${cwd}2/b.ts`)
  assert.equal(relativePath('/etc/hosts', cwd), '/etc/hosts')
  assert.equal(relativePath('a.ts'), 'a.ts')
})

test('huge and awkward changes stay fast', () => {
  const words = (n: number, seed: number) => Array.from({ length: n }, (_, i) => `w${(i * seed) % 97}`).join('\n')
  const cases: [string, Record<string, unknown>][] = [
    ['Write', { content: 'a\n'.repeat(900_000) }],
    ['Write', { content: 'A'.repeat(1_900_000) }],
    ['Write', { content: '-----BEGIN PRIVATE KEY-----'.repeat(60_000) }],
    ['Edit', { old_string: words(200_000, 7), new_string: words(200_000, 11) }],
    ['Edit', { old_string: words(999, 7), new_string: words(999, 11) }],
    ['MultiEdit', { edits: Array.from({ length: 5000 }, (_, i) => ({ old_string: words(30, i), new_string: words(30, i + 3) })) }],
  ]
  for (const [name, input] of cases) {
    let best = Infinity
    for (let i = 0; i < 3; i++) {
      const start = process.cpuUsage()
      changeLines(name, { file_path: 'a.ts', ...input })
      const used = process.cpuUsage(start)
      best = Math.min(best, (used.user + used.system) / 1000)
    }
    assert.ok(best < 250, `${name}: ${best.toFixed(0)} ms CPU`)
  }
})
