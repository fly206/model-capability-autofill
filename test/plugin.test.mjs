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
