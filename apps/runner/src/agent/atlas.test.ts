import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  atlasConfigFromEnv,
  brainServerConfig,
  buildAgentPrompt,
  claudeMcpConfigDocument,
  codexMcpOverrides,
  DEFAULT_ATLAS_PREAMBLE,
  extractPrUrls,
  prepareAtlasLaunch,
  recordTaskNode,
  resolveCaptureCredentials,
  type AtlasConfig,
  type AtlasDeps,
} from './atlas.js'

function baseConfig(overrides: Partial<AtlasConfig> = {}): AtlasConfig {
  return {
    enabled: true,
    nodeCommand: '/bin/node',
    entrypoint: '/opt/brain-mail-tools/brain-mcp/index.mjs',
    mode: 'full',
    captureProject: 'forge',
    preamble: DEFAULT_ATLAS_PREAMBLE,
    ...overrides,
  }
}

// Deps that fail loudly if a test touches the filesystem/network it didn't stub.
function stubDeps(overrides: Partial<AtlasDeps> = {}): AtlasDeps {
  return {
    existsSync: () => true,
    mkdtempSync: () => { throw new Error('mkdtempSync not stubbed') },
    writeFileSync: () => { throw new Error('writeFileSync not stubbed') },
    rmSync: () => {},
    readFileSync: () => { throw new Error('readFileSync not stubbed') },
    homedir: () => '',
    fetch: () => { throw new Error('fetch not stubbed') },
    ...overrides,
  }
}

test('atlasConfigFromEnv defaults to an enabled full-mode Atlas agent', () => {
  const cfg = atlasConfigFromEnv({})
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.mode, 'full')
  assert.equal(cfg.nodeCommand, '/bin/node')
  assert.equal(cfg.entrypoint, '/opt/brain-mail-tools/brain-mcp/index.mjs')
  assert.equal(cfg.captureProject, 'untagged')
  assert.equal(cfg.preamble, DEFAULT_ATLAS_PREAMBLE)
  assert.equal(cfg.gatewayUrl, undefined)
  assert.equal(cfg.apiKey, undefined)
})

test('atlasConfigFromEnv honours overrides and disable flags', () => {
  assert.equal(atlasConfigFromEnv({ BRAIN_MCP_ENABLED: 'false' }).enabled, false)
  assert.equal(atlasConfigFromEnv({ BRAIN_MCP_ENABLED: '0' }).enabled, false)
  assert.equal(atlasConfigFromEnv({ BRAIN_MCP_ENABLED: 'true' }).enabled, true)
  const cfg = atlasConfigFromEnv({
    BRAIN_MCP_MODE: 'mail',
    BRAIN_MCP_COMMAND: '/usr/bin/node',
    BRAIN_MCP_ENTRYPOINT: '/srv/brain/index.mjs',
    BRAIN_GATEWAY_URL: 'http://gw:8787',
    BRAIN_API_KEY: 'secret-key',
    BRAIN_CAPTURE_PROJECT: 'forge',
    ATLAS_PREAMBLE: 'custom',
  })
  assert.equal(cfg.mode, 'mail')
  assert.equal(cfg.nodeCommand, '/usr/bin/node')
  assert.equal(cfg.entrypoint, '/srv/brain/index.mjs')
  assert.equal(cfg.gatewayUrl, 'http://gw:8787')
  assert.equal(cfg.apiKey, 'secret-key')
  assert.equal(cfg.captureProject, 'forge')
  assert.equal(cfg.preamble, 'custom')
})

test('brainServerConfig only sets the mail flag to restrict, and only emits a key when configured', () => {
  const full = brainServerConfig(baseConfig())
  assert.equal(full.env.BRAIN_MCP_MODE, undefined)
  assert.equal(full.env.BRAIN_API_KEY, undefined)
  assert.deepEqual(full.args, ['/opt/brain-mail-tools/brain-mcp/index.mjs'])

  const restricted = brainServerConfig(baseConfig({ mode: 'mail', apiKey: 'k', gatewayUrl: 'http://gw' }))
  assert.equal(restricted.env.BRAIN_MCP_MODE, 'mail')
  assert.equal(restricted.env.BRAIN_API_KEY, 'k')
  assert.equal(restricted.env.BRAIN_GATEWAY_URL, 'http://gw')
})

test('claudeMcpConfigDocument is a stdio brain server with the key only when set', () => {
  const doc = JSON.parse(claudeMcpConfigDocument(baseConfig({ apiKey: 'secret-key' })))
  assert.equal(doc.mcpServers.brain.type, 'stdio')
  assert.equal(doc.mcpServers.brain.command, '/bin/node')
  assert.deepEqual(doc.mcpServers.brain.args, ['/opt/brain-mail-tools/brain-mcp/index.mjs'])
  assert.equal(doc.mcpServers.brain.env.BRAIN_API_KEY, 'secret-key')
})

test('codexMcpOverrides never place the api key in argv', () => {
  const overrides = codexMcpOverrides(baseConfig({ apiKey: 'top-secret', gatewayUrl: 'http://gw', mode: 'mail' }))
  const joined = overrides.join(' ')
  assert.ok(!joined.includes('top-secret'), 'api key must never appear in codex argv overrides')
  // Non-secret wiring is allowed (and expected).
  assert.ok(joined.includes('mcp_servers.brain.command'))
  assert.ok(joined.includes('BRAIN_GATEWAY_URL'))
  assert.ok(joined.includes('BRAIN_MCP_MODE'))
})

test('buildAgentPrompt prepends the preamble and is a no-op when disabled or empty', () => {
  const withPreamble = buildAgentPrompt(baseConfig({ preamble: 'HELLO' }), 'do the thing')
  assert.equal(withPreamble, 'HELLO\n\n---\n\ndo the thing')
  assert.equal(buildAgentPrompt(baseConfig({ enabled: false }), 'p'), 'p')
  assert.equal(buildAgentPrompt(baseConfig({ preamble: '   ' }), 'p'), 'p')
})

test('extractPrUrls dedupes and caps results', () => {
  const text = `
    opened https://github.com/rackmind-ai/forge/pull/42 and
    again https://github.com/rackmind-ai/forge/pull/42
    plus https://github.com/rackmind-ai/forge/pull/43
    not-a-pr https://github.com/rackmind-ai/forge/issues/9
  `
  assert.deepEqual(extractPrUrls(text), [
    'https://github.com/rackmind-ai/forge/pull/42',
    'https://github.com/rackmind-ai/forge/pull/43',
  ])
  const many = Array.from({ length: 30 }, (_, i) => `https://github.com/o/r/pull/${i}`).join(' ')
  assert.equal(extractPrUrls(many).length, 20)
})

test('prepareAtlasLaunch degrades gracefully when disabled', () => {
  const launch = prepareAtlasLaunch('claude', baseConfig({ enabled: false }), stubDeps())
  assert.deepEqual(launch.claudeArgs, [])
  assert.deepEqual(launch.codexArgs, [])
  assert.match(launch.unavailableReason ?? '', /disabled/)
})

test('prepareAtlasLaunch degrades gracefully when the entrypoint is missing', () => {
  const launch = prepareAtlasLaunch('claude', baseConfig(), stubDeps({ existsSync: () => false }))
  assert.deepEqual(launch.claudeArgs, [])
  assert.match(launch.unavailableReason ?? '', /entrypoint not found/)
})

test('prepareAtlasLaunch writes a 0600 claude mcp-config and returns --mcp-config; the key is in the file, not argv', () => {
  let writtenPath = ''
  let writtenData = ''
  let writtenMode = 0
  let removed = ''
  const launch = prepareAtlasLaunch('claude', baseConfig({ apiKey: 'file-only-secret' }), stubDeps({
    mkdtempSync: () => '/tmp/forge-atlas-xyz',
    writeFileSync: (path, data, options) => { writtenPath = path; writtenData = data; writtenMode = options.mode },
    rmSync: (path) => { removed = path },
  }))
  assert.equal(launch.unavailableReason, undefined)
  assert.equal(launch.claudeArgs.length, 2)
  assert.equal(launch.claudeArgs[0], '--mcp-config')
  assert.equal(launch.claudeArgs[1], writtenPath)
  // The secret lives in the temp file (mode 0600), never in argv.
  assert.equal(writtenMode, 0o600)
  assert.ok(writtenData.includes('file-only-secret'))
  assert.ok(!launch.claudeArgs.join(' ').includes('file-only-secret'))
  launch.cleanup()
  assert.equal(removed, '/tmp/forge-atlas-xyz')
})

test('prepareAtlasLaunch for codex returns -c overrides and no temp file', () => {
  const launch = prepareAtlasLaunch('codex', baseConfig({ apiKey: 'nope' }), stubDeps())
  assert.equal(launch.unavailableReason, undefined)
  assert.deepEqual(launch.claudeArgs, [])
  assert.ok(launch.codexArgs.includes('-c'))
  assert.ok(!launch.codexArgs.join(' ').includes('nope'))
})

test('resolveCaptureCredentials prefers config, then the brain config files', () => {
  const fromCfg = resolveCaptureCredentials(baseConfig({ gatewayUrl: 'http://gw', apiKey: 'k' }), stubDeps())
  assert.deepEqual(fromCfg, { gatewayUrl: 'http://gw', apiKey: 'k' })

  const fromFile = resolveCaptureCredentials(baseConfig(), stubDeps({
    homedir: () => '/home/forge',
    readFileSync: (path) => {
      if (path.endsWith('.config/brain-mcp/config.json')) {
        return JSON.stringify({ gatewayUrl: 'http://file-gw', apiKey: 'file-key' })
      }
      throw new Error('missing')
    },
  }))
  assert.deepEqual(fromFile, { gatewayUrl: 'http://file-gw', apiKey: 'file-key' })

  const none = resolveCaptureCredentials(baseConfig(), stubDeps({
    homedir: () => '/home/forge',
    readFileSync: () => { throw new Error('missing') },
  }))
  assert.equal(none, null)
})

test('recordTaskNode posts a well-formed node and returns the new id', async () => {
  let captured: { url: string; init: RequestInit } | null = null
  const result = await recordTaskNode(
    baseConfig({ gatewayUrl: 'http://gw/', apiKey: 'k', captureProject: 'forge' }),
    {
      taskId: 'task-123',
      repo: '/opt/repos/fleet-forge/',
      branch: 'main',
      provider: 'claude',
      status: 'completed',
      prUrls: ['https://github.com/o/r/pull/7'],
    },
    stubDeps({
      fetch: (async (url: string, init: RequestInit) => {
        captured = { url, init }
        return new Response(JSON.stringify({ data: { id: 'node-9' } }), { status: 201 })
      }) as unknown as typeof fetch,
    }),
  )
  assert.deepEqual(result, { ok: true, id: 'node-9' })
  assert.ok(captured)
  const { url, init } = captured!
  assert.equal(url, 'http://gw/nodes')
  assert.equal((init.headers as Record<string, string>)['X-API-Key'], 'k')
  const body = JSON.parse(init.body as string)
  assert.equal(body.type, 'agentOutput')
  assert.equal(body.project, 'forge')
  assert.deepEqual(body.tags, ['forge', 'atlas', 'forge-task:task-123', 'repo:fleet-forge', 'completed'])
  assert.ok(body.body.includes('https://github.com/o/r/pull/7'))
})

test('recordTaskNode never throws and reports missing credentials', async () => {
  const noCreds = await recordTaskNode(baseConfig(), {
    taskId: 't', repo: '/r', branch: 'b', provider: 'claude', status: 'failed', prUrls: [],
  }, stubDeps({ homedir: () => '', readFileSync: () => { throw new Error('nope') } }))
  assert.deepEqual(noCreds, { ok: false, reason: 'no Brain gateway credentials configured' })

  const disabled = await recordTaskNode(baseConfig({ enabled: false }), {
    taskId: 't', repo: '/r', branch: 'b', provider: 'claude', status: 'failed', prUrls: [],
  }, stubDeps())
  assert.deepEqual(disabled, { ok: false, reason: 'Atlas context disabled' })
})

test('recordTaskNode swallows fetch errors without leaking the gateway url', async () => {
  const result = await recordTaskNode(
    baseConfig({ gatewayUrl: 'http://secret-host/', apiKey: 'k' }),
    { taskId: 't', repo: '/r', branch: 'b', provider: 'codex', status: 'failed', prUrls: [] },
    stubDeps({
      fetch: (async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }) as unknown as typeof fetch,
    }),
  )
  assert.equal(result.ok, false)
  assert.ok(!JSON.stringify(result).includes('secret-host'))
  if (!result.ok) assert.match(result.reason, /ECONNREFUSED/)
})
