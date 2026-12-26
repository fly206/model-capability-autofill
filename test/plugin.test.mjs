import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/wb-models.json'), 'utf8'))

test('plugin entry registers model_capability_sync and writes via configEditor with credentials resolved', async (t) => {
  const originalFetch = globalThis.fetch
  const seenAuth = []
  globalThis.fetch = async (_url, init) => {
    seenAuth.push(init?.headers?.authorization)
    return { ok: true, status: 200, async text() { return JSON.stringify(fixture) } }
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const entry = {
    options: {
      id: 'llm-pi-ai',
      config: {
        providers: {
          wb: {
            api: 'openai-responses',
            baseURL: 'http://127.0.0.1:7863/v1',
            apiKeyEnv: 'WB_SECRET_REF',
            models: [{ id: 'cn:fast-model' }, { id: 'cn:deepseek-v4.1-flash' }],
          },
        },
      },
    },
    fiber: {},
  }
  let editCalls = 0
  const editor = {
    entries: () => [entry],
    async edit(target, change) {
      editCalls++
      target.options.config = change(structuredClone(target.options.config))
    },
  }
  const credentials = {
    async resolve(ref) {
      assert.equal(ref, 'WB_SECRET_REF')
      return { value: 'super-secret-token-123' }
    },
  }

  let registeredTool
  const effectCleanups = []
  const ctx = {
    tools: { register: (tool) => { registeredTool = tool; return () => {} } },
    logger: { info() {}, warn() {} },
    get: (name) => ({ configEditor: editor, credentials, tools: { register: (t) => { registeredTool = t; return () => {} } } })[name],
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') effectCleanups.push(cleanup) },
    on: () => () => {},
  }

  apply(ctx, { autoEnrich: false, requestTimeoutMs: 2000 })
  assert.ok(registeredTool)
  assert.equal(registeredTool.name, 'model_capability_sync')

  const previewText = await registeredTool.execute({ action: 'preview', provider: 'wb' }, {})
  assert.ok(!previewText.includes('super-secret-token-123'), 'preview output must never leak API key')
  const preview = JSON.parse(previewText)
  assert.equal(preview.totalPlannedChanges, 2)
  assert.equal(editCalls, 0, 'preview must not write config')

  const applyText = await registeredTool.execute({ action: 'apply', provider: 'wb' }, {})
  assert.ok(!applyText.includes('super-secret-token-123'))
  const applied = JSON.parse(applyText)
  assert.equal(applied.changedCount, 2)
  assert.equal(applied.hotReloaded, true)
  assert.equal(editCalls, 1)
  assert.equal(seenAuth.at(-1), 'Bearer super-secret-token-123')
  assert.deepEqual(entry.options.config.providers.wb.models[0].reasoningEfforts, { medium: 'medium' })
  assert.deepEqual(entry.options.config.providers.wb.models[1].reasoningEfforts, { low: 'low', high: 'high', max: 'max', off: null })

  await registeredTool.execute({ action: 'apply', provider: 'wb' }, {})
  assert.equal(editCalls, 1, 'second apply finds nothing missing and skips configEditor.edit entirely')
})


test('auto mode triggered by loader/volatile-update fills missing capabilities and records lastRun', async (t) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, async text() { return JSON.stringify(fixture) } })
  t.after(() => { globalThis.fetch = originalFetch })

  const entry = {
    options: {
      id: 'llm-pi-ai',
      config: {
        providers: {
          wb: {
            api: 'openai-responses',
            baseURL: 'http://127.0.0.1:7863/v1',
            apiKeyEnv: 'WB_SECRET_REF',
            models: [{ id: 'cn:fast-model' }, { id: 'cn:deepseek-v4.1-flash' }],
          },
        },
      },
    },
    fiber: {},
  }
  let editCalls = 0
  const editor = {
    entries: () => [entry],
    async edit(target, change) {
      editCalls++
      target.options.config = change(structuredClone(target.options.config))
    },
  }
  const credentials = { async resolve() { return { value: 'super-secret-token-123' } } }

  let registeredTool
  let volatileListener
  const ctx = {
    tools: { register: (tool) => { registeredTool = tool; return () => {} } },
    logger: { info() {}, warn() {} },
    get: (name) => ({ configEditor: editor, credentials })[name],
    effect: (fn) => { fn() },
    on: (event, listener) => {
      if (event === 'loader/volatile-update') volatileListener = listener
      return () => {}
    },
  }

  apply(ctx, { autoEnrich: true, initialDelayMs: 60000, debounceMs: 5, requestTimeoutMs: 2000, catalogCacheMs: 1 })
  assert.ok(volatileListener, 'plugin must subscribe to loader/volatile-update for auto mode')

  // 模拟设置页保存：配置被重写（模型仍是裸模型），然后 loader 触发 volatile-update
  entry.options.config = {
    providers: {
      wb: {
        api: 'openai-responses',
        baseURL: 'http://127.0.0.1:7863/v1',
        apiKeyEnv: 'WB_SECRET_REF',
        name: 'WorkBuddy',
        models: [{ id: 'cn:fast-model' }, { id: 'cn:deepseek-v4.1-flash' }],
      },
    },
  }
  volatileListener([['providers']])
  const deadline = Date.now() + 5000
  while (editCalls === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))

  assert.equal(editCalls, 1, 'auto mode must write config through configEditor.edit')
  assert.deepEqual(entry.options.config.providers.wb.models[0].reasoningEfforts, { medium: 'medium' })
  assert.deepEqual(entry.options.config.providers.wb.models[1].reasoningEfforts, { low: 'low', high: 'high', max: 'max', off: null })

  // 通过已注册工具的 status 分支确认 lastRun 被自动模式更新
  const statusText = await registeredTool.execute({ action: 'status' }, {})
  const status = JSON.parse(statusText)
  assert.equal(status.lastRun.mode, 'auto')
  assert.equal(status.lastRun.changedCount, 2)
})


test('volatile-update only probes the provider that changed (not all providers)', async (t) => {
  const originalFetch = globalThis.fetch
  const probed = []
  globalThis.fetch = async (url) => {
    probed.push(String(url))
    return { ok: true, status: 200, async text() { return JSON.stringify(fixture) } }
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const makeProvider = (id, baseURL) => ({
    api: 'openai-responses', baseURL, apiKeyEnv: 'WB_SECRET_REF',
    models: [{ id: 'cn:fast-model' }, { id: 'cn:deepseek-v4.1-flash' }],
  })
  const entry = {
    options: {
      id: 'llm-pi-ai',
      config: {
        providers: {
          untouched: makeProvider('untouched', 'http://127.0.0.1:1111/v1'),
          changed: makeProvider('changed', 'http://127.0.0.1:7863/v1'),
        },
      },
    },
    fiber: {},
  }
  let editCalls = 0
  const editor = {
    entries: () => [entry],
    async edit(target, change) {
      editCalls++
      target.options.config = change(structuredClone(target.options.config))
    },
  }
  const credentials = { async resolve() { return { value: 'super-secret-token-123' } } }
  let volatileListener
  const ctx = {
    tools: { register: () => () => {} },
    logger: { info() {}, warn() {} },
    get: (name) => ({ configEditor: editor, credentials })[name],
    effect: (fn) => { fn() },
    on: (event, listener) => { if (event === 'loader/volatile-update') volatileListener = listener; return () => {} },
  }

  apply(ctx, { autoEnrich: true, initialDelayMs: 60000, debounceMs: 5, requestTimeoutMs: 2000, catalogCacheMs: 1 })
  probed.length = 0

  // 只改动 changed 这个 provider 的配置（模拟设置页保存）
  entry.options.config.providers.changed.models.push({ id: 'cn:kimi-k3.2-flash' })
  volatileListener([['providers']])

  const deadline = Date.now() + 3000
  while (editCalls === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))

  assert.ok(probed.length > 0, 'should have probed the changed provider')
  assert.ok(probed.every(u => u.includes(':7863')), `must only probe changed provider, got: ${probed.join(', ')}`)
  assert.equal(editCalls, 1)
  assert.ok(entry.options.config.providers.changed.models[2].reasoningEfforts, 'newly added model must be filled')
  assert.ok(entry.options.config.providers.untouched.models[0].reasoningEfforts === undefined, 'untouched provider must not be written')
})


test('Ollama provider merges /api/tags vision and on/off thinking toggle (off maps to none)', async (t) => {
  const { createEngine, mergeCapabilityPatches } = await import('../lib/engine.js')
  const { inputFromRow, parseListing } = await import('../lib/capabilities.js')

  // 单元断言
  assert.deepEqual(inputFromRow({ name: 'lfm3-omni:2b', capabilities: ['completion', 'vision', 'audio'] }), ['text', 'image'])
  assert.deepEqual(inputFromRow({ name: 'qwen2.5-coder:7b', capabilities: ['completion', 'tools'] }), ['text'])
  assert.equal(inputFromRow({ id: 'x', capabilities: [] }), undefined)
  const parsed = parseListing({ models: [{ name: 'm1', capabilities: ['vision'] }] })
  assert.ok(parsed.byId.get('m1'))

  const urls = []
  const fakeFetch = async (url) => {
    urls.push(String(url))
    if (String(url).endsWith('/api/tags')) {
      return {
        ok: true, status: 200,
        async text() {
          return JSON.stringify({
            models: [
              {
                name: 'lfm3-omni:2b',
                model: 'lfm3-omni:2b',
                modified_at: '2026-12-20T00:00:00Z',
                digest: 'sha256:lfm',
                details: { family: 'lfm' },
                capabilities: ['completion', 'vision', 'tools'],
              },
              {
                name: 'qwen3.5:0.8b',
                model: 'qwen3.5:0.8b',
                modified_at: '2026-12-20T00:00:00Z',
                digest: 'sha256:qwen',
                details: { family: 'qwen' },
                capabilities: ['completion', 'vision', 'thinking'],
              },
              {
                name: 'qwen2.5-coder:7b',
                model: 'qwen2.5-coder:7b',
                modified_at: '2026-12-20T00:00:00Z',
                digest: 'sha256:coder',
                details: { family: 'qwen' },
                capabilities: ['completion', 'tools'],
              },
            ],
          })
        },
      }
    }
    return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'lfm3-omni:2b' }, { id: 'qwen3.5:0.8b' }, { id: 'qwen2.5-coder:7b' }] }) } }
  }

  const engine = createEngine({ fetchImpl: fakeFetch, resolveApiKey: async () => undefined, log: { info() {}, warn() {} } })
  const providers = {
    ollama: {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1',
      models: [{ id: 'lfm3-omni:2b' }, { id: 'qwen3.5:0.8b' }, { id: 'qwen2.5-coder:7b' }],
    },
  }
  const { plans } = await engine.planProviders(providers, {
    overwrite: false, useModelsDev: false, respectCooldown: false, forceRefresh: true,
    fillTextOnlyInput: false, includeProviders: [], excludeProviders: [],
    retryCooldownMs: 600000, requestTimeoutMs: 2000, catalogCacheMs: 0, previewLimit: 5,
  })
  const { changes } = mergeCapabilityPatches(providers, plans, { overwrite: false, fillTextOnlyInput: false, useModelsDev: false })

  assert.ok(urls.some(u => u === 'http://127.0.0.1:11434/api/tags'), 'must query /api/tags on ollama host root')
  assert.deepEqual(changes.map(c => c.model).sort(), ['lfm3-omni:2b', 'qwen3.5:0.8b'])
  const byModel = Object.fromEntries(changes.map(c => [c.model, c]))
  assert.deepEqual(byModel['lfm3-omni:2b'].input, ['text', 'image'])
  assert.equal(byModel['lfm3-omni:2b'].reasoningEfforts, undefined, 'non-thinking model must not get reasoningEfforts')
  assert.deepEqual(byModel['qwen3.5:0.8b'].input, ['text', 'image'])
  assert.deepEqual(byModel['qwen3.5:0.8b'].reasoningEfforts, { high: 'high', off: 'none' }, 'thinking model gets on/off toggle with wire off=none')

  // 非 Ollama 端点：/api/tags 返回 404 时静默回退，不报错也不写错字段
  const nonOllamaFetch = async (url) => {
    if (String(url).endsWith('/api/tags')) return { ok: false, status: 404, async text() { return 'not found' } }
    return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'plain' }] }) } }
  }
  const e2 = createEngine({ fetchImpl: nonOllamaFetch, log: { info() {}, warn() {} } })
  const r2 = await e2.planProviders({ p: { api: 'openai-completions', baseURL: 'http://192.0.2.10:8000/v1', models: [{ id: 'plain' }] } }, { forceRefresh: true })
  assert.equal(r2.summary[0].error, undefined)
  assert.equal(r2.summary[0].proposedCount, 0)
})

test('Ollama tags probe rejects non-native shapes and non-/v1 base URLs', async () => {
  const { createEngine, mergeCapabilityPatches } = await import('../lib/engine.js')
  const urls = []
  const fakeFetch = async (url) => {
    urls.push(String(url))
    if (String(url).endsWith('/api/tags')) {
      return {
        ok: true, status: 200,
        async text() {
          // 只有 name + capabilities，没有 Ollama 原生字段；不得当作 Ollama 能力合并
          return JSON.stringify({ models: [{ name: 'plain', capabilities: ['vision', 'thinking'] }] })
        },
      }
    }
    return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'plain' }] }) } }
  }
  const engine = createEngine({ fetchImpl: fakeFetch, log: { info() {}, warn() {} } })
  const providers = {
    p: {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:11434/v1',
      models: [{ id: 'plain' }],
    },
  }
  const { plans } = await engine.planProviders(providers, { forceRefresh: true })
  const { changes } = mergeCapabilityPatches(providers, plans, { overwrite: false, fillTextOnlyInput: false, useModelsDev: false })
  assert.ok(urls.some(u => u === 'http://127.0.0.1:11434/api/tags'))
  assert.equal(changes.length, 0, 'non-native /api/tags response must not be merged')

  urls.length = 0
  const base = {
    api: 'openai-completions',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    models: [{ id: 'plain' }],
  }
  const r2 = await engine.planProviders({ p: base }, { forceRefresh: true })
  assert.ok(urls.every(u => !u.includes('/api/tags')), 'non-/v1 base URL must not probe /api/tags')
  assert.equal(r2.summary[0].proposedCount, 0)
})
