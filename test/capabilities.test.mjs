import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  endpointCapabilities,
  modelIdCandidates,
  parseListing,
  planModelFields,
  indexModelsDev,
  resolveModelsDevCapability,
} from '../lib/capabilities.js'
import { mergeCapabilityPatches, createEngine, listingUrl, buildListingHeaders } from '../lib/engine.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/wb-models.json'), 'utf8'))

test('WorkBuddy real listing: endpointCapabilities matches all concrete reasoning levels without template guessing', () => {
  const listing = parseListing(fixture)
  // Paid variants resolve via paid_variant_of
  const sg = endpointCapabilities(listing.byId.get('global:deepseek-v4.1-flash-sg'), listing.byId)
  assert.deepEqual(sg.input, ['text', 'image'])
  assert.deepEqual(sg.reasoning, { low: 'low', high: 'high', max: 'max', off: null })

  const hyPaid = endpointCapabilities(listing.byId.get('global:hy4.1-flash-paid'), listing.byId)
  assert.deepEqual(hyPaid.reasoning, { high: 'high' })

  const kimiPaid = endpointCapabilities(listing.byId.get('global:kimi-k3.2-flash-paid'), listing.byId)
  assert.deepEqual(kimiPaid.reasoning, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })

  // medium-only model gets no off and no invented levels
  const fast = endpointCapabilities(listing.byId.get('cn:fast-model'), listing.byId)
  assert.deepEqual(fast.reasoning, { medium: 'medium' })

  // Media generation rows never receive reasoningEfforts
  const media = endpointCapabilities(listing.byId.get('cn:kling-video-v3'), listing.byId)
  assert.equal(media.reasoning, undefined)
})

test('mergeCapabilityPatches fills bare models, preserves manual overrides, and is idempotent', () => {
  const listing = parseListing(fixture)
  const bareProviders = {
    wb: {
      baseURL: 'http://127.0.0.1:7863/v1',
      models: [
        { id: 'cn:deepseek-v4.1-flash' },
        { id: 'cn:fast-model' },
        { id: 'global:deepseek-v4.1-flash-sg' },
        { id: 'global:hy4flash', input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' } },
        { id: 'cn:custom-disabled', reasoningEfforts: false },
        { id: 'cn:kling-video-v3' },
      ],
    },
  }
  const capsById = new Map()
  for (const id of ['cn:deepseek-v4.1-flash', 'cn:fast-model', 'global:deepseek-v4.1-flash-sg', 'global:hy4flash', 'cn:kling-video-v3']) {
    const row = listing.byId.get(id)
    capsById.set(id, endpointCapabilities(row, listing.byId))
  }
  const plans = new Map([['wb', { capsById, modelsDevById: new Map() }]])
  const opts = { overwrite: false, fillTextOnlyInput: false, useModelsDev: false }

  const first = mergeCapabilityPatches(bareProviders, plans, opts)
  assert.equal(first.changes.length, 3)
  const models = first.next.wb.models
  assert.deepEqual(models[0].reasoningEfforts, { low: 'low', high: 'high', max: 'max', off: null })
  assert.deepEqual(models[1].reasoningEfforts, { medium: 'medium' })
  assert.deepEqual(models[2].reasoningEfforts, { low: 'low', high: 'high', max: 'max', off: null })
  assert.deepEqual(models[3].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' }, 'manual global:hy4flash preserved')
  assert.equal(models[4].reasoningEfforts, false, 'explicit reasoningEfforts: false preserved')
  assert.equal(models[5].input, undefined, 'text-only media model left to default inheritance when fillTextOnlyInput=false')
  assert.equal(models[5].reasoningEfforts, undefined)

  const second = mergeCapabilityPatches(first.next, plans, opts)
  assert.equal(second.changes.length, 0, 'second pass must make zero changes (no write loop)')
})

test('never invents reasoning efforts for reasoning: true without disclosed levels (CC-Switch regression)', () => {
  const patch = planModelFields({ id: 'x' }, endpointCapabilities({ id: 'x', reasoning: true, supports_images: false }), undefined, {})
  assert.equal(patch.reasoningEfforts, undefined)
  assert.equal(patch.input, undefined)
  const patchText = planModelFields({ id: 'x' }, endpointCapabilities({ id: 'x', reasoning: true, supports_images: false }), undefined, { fillTextOnlyInput: true })
  assert.deepEqual(patchText.input, ['text'])
})

test('modelIdCandidates handles cn:/global: realm prefixes without truncating to "cn"', () => {
  const candidates = modelIdCandidates('cn:deepseek-v4.1-flash')
  assert.ok(candidates.includes('deepseek-v4.1-flash'))
  assert.ok(!candidates.includes('cn'), 'must never reduce to bare realm "cn"')
  assert.ok(!candidates.includes('global'))
})

test('models.dev fallback matches realm-prefixed IDs via vendor and respects toggle vs effort-only', () => {
  const mdData = {
    deepseek: {
      api: 'https://api.deepseek.com/v1',
      models: {
        'deepseek-v4.1-flash': {
          id: 'deepseek-v4.1-flash',
          modalities: { input: ['text', 'image'], output: ['text'] },
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }, { type: 'toggle' }],
        },
        'fixed-thinker': {
          id: 'fixed-thinker',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['high'] }],
        },
      },
    },
  }
  const index = indexModelsDev(mdData)
  const found = resolveModelsDevCapability(index, 'cn:deepseek-v4.1-flash', 'http://127.0.0.1:7863/v1')
  assert.deepEqual(found.input, ['text', 'image'])
  assert.deepEqual(found.reasoning, { low: 'low', high: 'high', max: 'max', off: null })

  const fixed = resolveModelsDevCapability(index, 'global:fixed-thinker', 'http://127.0.0.1:7863/v1')
  assert.deepEqual(fixed.reasoning, { high: 'high' }, 'no off added when toggle absent')
})

test('engine preview + apply merge respects concurrent user edits between fetch and write', async () => {
  let fetchCalls = 0
  const fetchImpl = async (url) => {
    fetchCalls++
    return { ok: true, status: 200, async text() { return JSON.stringify(fixture) } }
  }
  const engine = createEngine({ fetchImpl, resolveApiKey: async () => 'test-key', log: { warn() {} } })
  const currentProviders = {
    'cc-switch-wb2api': {
      api: 'openai-responses',
      baseURL: 'http://127.0.0.1:7863/v1',
      apiKeyEnv: 'DUMMY_REF',
      models: [{ id: 'cn:fast-model', input: ['text'] }, { id: 'global:kimi-k3', input: ['text'] }],
    },
  }
  const { plans } = await engine.planProviders(currentProviders, { useModelsDev: false })
  assert.equal(fetchCalls, 1)

  // User edits cn:fast-model reasoningEfforts concurrently before write commits
  const concurrent = structuredClone(currentProviders)
  concurrent['cc-switch-wb2api'].models[0].reasoningEfforts = { medium: 'medium' }
  const { next, changes } = mergeCapabilityPatches(concurrent, plans, { overwrite: false, fillTextOnlyInput: false, useModelsDev: false })
  assert.equal(changes.length, 1)
  assert.equal(changes[0].model, 'global:kimi-k3')
  assert.deepEqual(next['cc-switch-wb2api'].models[0].reasoningEfforts, { medium: 'medium' })
  assert.deepEqual(next['cc-switch-wb2api'].models[1].reasoningEfforts, { medium: 'medium' })

  assert.equal(listingUrl('https://api.anthropic.com/v1/', 'anthropic-messages'), 'https://api.anthropic.com/v1/models?limit=1000')
  const headers = buildListingHeaders({ api: 'anthropic-messages' }, 'sk-ant')
  assert.equal(headers['x-api-key'], 'sk-ant')
  assert.equal(headers['anthropic-version'], '2023-06-01')
})

test('OpenCode Go listing: MIME image modalities and nested capabilities.reasoning.effort are recognized', () => {
  const listing = parseListing({
    object: 'list',
    data: [
      {
        id: 'deepseek-v4.1-flash',
        modalities: { input: ['text', 'image/jpeg', 'image/png', 'image/gif', 'image/webp'], output: ['text'] },
        capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
      },
      {
        id: 'claude-haiku-5-5',
        modalities: { input: ['text', 'image/png', 'application/pdf'], output: ['text'] },
        capabilities: { reasoning: { supported: true, toggle: true, effort: ['low', 'medium', 'high', 'xhigh', 'max'] } },
      },
      {
        id: 'iceman-contributor-free',
        modalities: { input: ['text'], output: ['text'] },
        capabilities: { reasoning: { supported: true } },
      },
    ],
  })
  const ds = endpointCapabilities(listing.byId.get('deepseek-v4.1-flash'), listing.byId)
  assert.deepEqual(ds.input, ['text', 'image'])
  assert.deepEqual(ds.reasoning, { low: 'low', high: 'high', max: 'max' })

  const claude = endpointCapabilities(listing.byId.get('claude-haiku-5-5'), listing.byId)
  assert.deepEqual(claude.input, ['text', 'image'])
  assert.deepEqual(claude.reasoning, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', off: null })

  const ice = endpointCapabilities(listing.byId.get('iceman-contributor-free'), listing.byId)
  assert.equal(ice.reasoning, undefined, 'must not invent levels when only reasoning.supported is declared')
})

test('Baidu Qianfan listing: object-shaped input_modalities entries are recognized', () => {
  const listing = parseListing({
    data: [
      {
        id: 'glm-5.4-intl',
        input_modalities: [{ type: 'text' }, { type: 'image' }, { type: 'video' }],
        supported_features: ['tools', 'structured_outputs', 'reasoning'],
      },
      {
        id: 'ernie-5.5-flash-preview',
        input_modalities: [{ type: 'text' }],
      },
    ],
  })
  const img = endpointCapabilities(listing.byId.get('glm-5.4-intl'), listing.byId)
  assert.deepEqual(img.input, ['text', 'image'], 'object-shaped image modality must be recognized')
  assert.equal(img.reasoning, undefined, 'reasoning feature without levels must not invent efforts')
  const textOnly = endpointCapabilities(listing.byId.get('ernie-5.5-flash-preview'), listing.byId)
  assert.deepEqual(textOnly.input, ['text'])
})

test('conflicting input evidence is rejected instead of picked by field order', () => {
  const listing = parseListing({
    data: [
      {
        id: 'conflict-flag',
        modalities: { input: ['text', 'image'] },
        supports_vision: false,
      },
      {
        id: 'conflict-lists',
        modalities: { input: ['text', 'image'] },
        input_modalities: ['text'],
      },
      {
        id: 'consistent',
        modalities: { input: ['text', 'image'] },
        supports_images: true,
      },
    ],
  })
  assert.equal(endpointCapabilities(listing.byId.get('conflict-flag'), listing.byId).input, undefined)
  assert.equal(endpointCapabilities(listing.byId.get('conflict-lists'), listing.byId).input, undefined)
  assert.deepEqual(endpointCapabilities(listing.byId.get('consistent'), listing.byId).input, ['text', 'image'])
})

test('image-only input is never written; text-only input requires explicit opt-in', () => {
  const listing = parseListing({
    data: [
      { id: 'image-only', input_modalities: ['image'] },
      { id: 'text-only', input_modalities: ['text'] },
    ],
  })
  const imageOnly = endpointCapabilities(listing.byId.get('image-only'), listing.byId)
  assert.deepEqual(imageOnly.input, ['image'])
  assert.equal(planModelFields({ id: 'image-only' }, imageOnly, undefined, {}).input, undefined)
  assert.equal(
    planModelFields({ id: 'image-only' }, imageOnly, undefined, { fillTextOnlyInput: true }).input,
    undefined,
    'fillTextOnlyInput must not turn image-only into a written input',
  )
  const textOnly = endpointCapabilities(listing.byId.get('text-only'), listing.byId)
  assert.equal(planModelFields({ id: 'text-only' }, textOnly, undefined, {}).input, undefined)
  assert.deepEqual(
    planModelFields({ id: 'text-only' }, textOnly, undefined, { fillTextOnlyInput: true }).input,
    ['text'],
  )
})

test('conflicting reasoning declarations are rejected and default-only values are ignored', () => {
  const listing = parseListing({
    data: [
      {
        id: 'conflict-levels',
        reasoning_supported_efforts: ['low', 'high'],
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      },
      {
        id: 'default-only',
        reasoning: true,
        supports_reasoning: true,
        reasoning_effort: 'medium',
        reasoning_default_effort: 'medium',
        supported_features: ['reasoning'],
      },
      {
        id: 'off-blocked',
        reasoning_options: [
          { type: 'effort', values: ['low', 'high'] },
          { type: 'toggle' },
        ],
        can_disable_thinking: false,
      },
      {
        id: 'disabled-with-levels',
        reasoning: false,
        reasoning_options: [{ type: 'effort', values: ['low'] }],
      },
      {
        id: 'nested-disabled-with-levels',
        capabilities: {
          reasoning: { supported: false, effort: ['low', 'high'] },
        },
      },
    ],
  })
  assert.equal(endpointCapabilities(listing.byId.get('conflict-levels'), listing.byId).reasoning, undefined)
  assert.equal(endpointCapabilities(listing.byId.get('default-only'), listing.byId).reasoning, undefined)
  assert.deepEqual(
    endpointCapabilities(listing.byId.get('off-blocked'), listing.byId).reasoning,
    { low: 'low', high: 'high' },
    'explicit can_disable_thinking: false suppresses off but keeps disclosed levels',
  )
  assert.equal(endpointCapabilities(listing.byId.get('disabled-with-levels'), listing.byId).reasoning, undefined)
  assert.equal(endpointCapabilities(listing.byId.get('nested-disabled-with-levels'), listing.byId).reasoning, undefined)
})

test('Ollama tags URL is only derived from /v1 OpenAI-compatible base URLs', async () => {
  const { ollamaTagsUrl } = await import('../lib/engine.js')
  assert.equal(ollamaTagsUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/api/tags')
  assert.equal(ollamaTagsUrl('http://192.168.31.244:11434/v1/'), 'http://192.168.31.244:11434/api/tags')
  assert.equal(ollamaTagsUrl('https://open.bigmodel.cn/api/paas/v4'), '')
  assert.equal(ollamaTagsUrl('https://example.com/v1beta'), '')
})
