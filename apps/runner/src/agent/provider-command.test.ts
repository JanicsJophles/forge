import assert from 'node:assert/strict'
import { test } from 'node:test'

import { providerCommand } from './provider.js'

test('providerCommand appends --model for claude only when a model is set', () => {
  assert.deepEqual(providerCommand('claude', 'claude-haiku-4-5'), {
    command: 'claude',
    args: ['--dangerously-skip-permissions', '--model', 'claude-haiku-4-5', '-p'],
  })
})

test('providerCommand appends -m for codex only when a model is set', () => {
  assert.deepEqual(providerCommand('codex', 'gpt-5-codex'), {
    command: 'codex',
    args: ['exec', '--sandbox', 'workspace-write', '-m', 'gpt-5-codex', '-'],
  })
})

test('providerCommand preserves the default args when no model is supplied', () => {
  assert.deepEqual(providerCommand('claude'), {
    command: 'claude',
    args: ['--dangerously-skip-permissions', '-p'],
  })
  assert.deepEqual(providerCommand('codex'), {
    command: 'codex',
    args: ['exec', '--sandbox', 'workspace-write', '-'],
  })
})

test('providerCommand keeps the model as a single separate argv token', () => {
  // A model with hyphens and dots must never be split or shell-interpolated.
  const { args } = providerCommand('claude', 'claude-opus-4.6')
  assert.ok(args.includes('claude-opus-4.6'))
  assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-4.6')
})

test('providerCommand injects Atlas args before the prompt flag for claude', () => {
  const { args } = providerCommand('claude', undefined, {
    claudeArgs: ['--mcp-config', '/tmp/forge-atlas/mcp.json'],
  })
  // Atlas flags must precede `-p` so they are never swallowed as the prompt.
  assert.deepEqual(args, [
    '--dangerously-skip-permissions',
    '--mcp-config',
    '/tmp/forge-atlas/mcp.json',
    '-p',
  ])
})

test('providerCommand injects Atlas overrides for codex before the stdin token', () => {
  const { args } = providerCommand('codex', undefined, {
    codexArgs: ['-c', 'mcp_servers.brain.command="/bin/node"'],
  })
  assert.deepEqual(args, [
    'exec', '--sandbox', 'workspace-write',
    '-c', 'mcp_servers.brain.command="/bin/node"',
    '-',
  ])
})
