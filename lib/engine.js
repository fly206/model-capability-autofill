import {
  endpointCapabilities,
  indexModelsDev,
  parseListing,
  planModelFields,
  resolveModelsDevCapability,
} from './capabilities.js'

export const DEFAULT_OPTIONS = {
  requestTimeoutMs: 10000,
  modelsDevFallback: false,
  modelsDevTimeoutMs: 45000,
  fillTextOnlyInput: false,
  catalogCacheMs: 60000,
  retryCooldownMs: 600000,
}

export function listingUrl(baseURL, api) {
  const base = String(baseURL).replace(/\/+$/, '')
  if (api !== 'anthropic-messages') return `${base}/models`
  const root = base.endsWith('/v1') ? base.slice(0, -3) : base
  return `${root}/v1/models?limit=1000`
}

export function buildListingHeaders(profile, apiKey) {
  const headers = { accept: 'application/json' }
  if (profile.headers && typeof profile.headers === 'object' && !Array.isArray(profile.headers)) {
    for (const [k, v] of Object.entries(profile.headers)) {
      if (typeof v === 'string' && v.length > 0) headers[k] = v
    }
  }
  if (apiKey) {
    if (profile.api === 'anthropic-messages') {
      headers['x-api-key'] = apiKey
      if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01'
    } else {
      headers.authorization = `Bearer ${apiKey}`
    }
  }
  return headers
}

async function fetchJson(url, headers, timeoutMs, signal, fetchImpl) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  const response = await fetchImpl(url, { method: 'GET', headers, signal: combined })
  const bodyText = await response.text()
  if (!response.ok) {
    const snippet = bodyText.replace(/\s+/g, ' ').slice(0, 200)
    throw new Error(`HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`)
  }
  try {
    return JSON.parse(bodyText)
  } catch {
    throw new Error('models endpoint returned non-JSON body')
  }
}

function modelNeedsEnrichment(model, overwrite) {
  if (!model) return false
  if (overwrite) return true
  return !(Array.isArray(model.input) && model.input.length > 0) || model.reasoningEfforts === undefined
}

export function providerNeedsEnrichment(models, overwrite = false) {
  if (!Array.isArray(models) || models.length === 0) return false
  return models.some(m => modelNeedsEnrichment(m, overwrite))
}

export function modelsMissingSignature(models, overwrite = false) {
  return (Array.isArray(models) ? models : [])
    .filter(m => modelNeedsEnrichment(m, overwrite))
    .map(m => `${m.id}:${m.input ? m.input.join('+') : '-'}:${m.reasoningEfforts === undefined ? '-' : JSON.stringify(m.reasoningEfforts)}`)
    .join('|')
}

/** Merge planned capabilities into a providers config object; returns { next, changes }. */
export function mergeCapabilityPatches(providersConfig, capabilityPlans, options = {}) {
  const next = structuredClone(providersConfig)
  const changes = []
  const opts = {
    overwrite: options.overwrite === true,
    fillTextOnlyInput: options.fillTextOnlyInput === true,
    useModelsDev: options.useModelsDev === true,
  }
  for (const [providerId, plan] of capabilityPlans.entries()) {
    const provider = next?.[providerId]
    if (!provider || !Array.isArray(provider.models) || provider.models.length === 0) continue
    if (plan.error || !plan.capsById) continue
    for (const model of provider.models) {
      if (!model || typeof model.id !== 'string') continue
      const endpointCap = plan.capsById.get(model.id)
      const modelsDevCap = plan.modelsDevById?.get(model.id)
      const patch = planModelFields(model, endpointCap, modelsDevCap, opts)
      const keys = Object.keys(patch)
      if (keys.length === 0) continue
      Object.assign(model, patch)
      changes.push({ provider: providerId, model: model.id, fields: keys, input: model.input, reasoningEfforts: model.reasoningEfforts })
    }
  }
  return { next, changes }
}

export function createEngine({ fetchImpl = globalThis.fetch, resolveApiKey, log = console, now = () => Date.now() } = {}) {
  const catalogCache = new Map()
  const lastAttempts = new Map()
  let modelsDevCache = null

  async function getModelsDev(options, signal) {
    if (modelsDevCache && now() - modelsDevCache.at < 3600_000) return modelsDevCache.index
    try {
      const body = await fetchJson(
        'https://models.dev/api.json',
        { accept: 'application/json', 'accept-encoding': 'identity' },
        options.modelsDevTimeoutMs,
        signal,
        fetchImpl,
      )
      const index = indexModelsDev(body)
      modelsDevCache = { at: now(), index }
      return index
    } catch (error) {
      log.warn?.(`[model-capability-autofill] models.dev fallback unavailable: ${error?.message ?? error}`)
      return null
    }
  }

  async function planProviders(currentProviders, optionsIn = {}) {
    const options = { ...DEFAULT_OPTIONS, ...optionsIn }
    const useModelsDev = options.useModelsDev ?? options.modelsDevFallback ?? false
    const plans = new Map()
    const summary = []
    const targetIds = options.providerIds?.length
      ? new Set(options.providerIds)
      : null

    for (const providerId of Object.keys(currentProviders ?? {})) {
      if (targetIds && !targetIds.has(providerId)) continue
      const provider = currentProviders[providerId]
      if (!provider || typeof provider !== 'object') continue
      if ((options.excludeProviders ?? []).includes(providerId)) continue
      if (options.includeProviders?.length && !options.includeProviders.includes(providerId)) continue
      if (typeof provider.baseURL !== 'string' || !provider.baseURL.trim()) {
        summary.push({ provider: providerId, skipped: true, reason: 'no baseURL (adapter/builtin catalog route)' })
        continue
      }
      const overwrite = options.overwrite === true
      if (!providerNeedsEnrichment(provider.models, overwrite)) {
        summary.push({ provider: providerId, skipped: true, reason: 'all models already declare input and reasoningEfforts' })
        continue
      }

      const signature = modelsMissingSignature(provider.models, overwrite)
      const prevAttempt = lastAttempts.get(providerId)
      if (options.respectCooldown === true && prevAttempt && prevAttempt.signature === signature && now() - prevAttempt.at < options.retryCooldownMs) {
        summary.push({ provider: providerId, skipped: true, reason: 'cooldown after unchanged probe' })
        continue
      }

      let apiKey
      try {
        apiKey = typeof resolveApiKey === 'function' ? await resolveApiKey(provider, providerId) : undefined
      } catch (error) {
        summary.push({ provider: providerId, error: `credential resolution failed: ${error?.message ?? error}` })
        continue
      }

      const url = listingUrl(provider.baseURL, provider.api)
      let parsed
      try {
        const cacheEntry = catalogCache.get(providerId)
        const reuse = options.forceRefresh !== true && cacheEntry && now() - cacheEntry.at < options.catalogCacheMs
          && cacheEntry.url === url && cacheEntry.apiKey === apiKey
        if (reuse) {
          parsed = cacheEntry.parsed
        } else {
          const body = await fetchJson(url, buildListingHeaders(provider, apiKey), options.requestTimeoutMs, options.signal, fetchImpl)
          parsed = parseListing(body)
          catalogCache.set(providerId, { at: now(), url, apiKey, parsed })
        }
      } catch (error) {
        lastAttempts.set(providerId, { at: now(), signature })
        const isTimeout = error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR'
        summary.push({ provider: providerId, skipped: true, error: `probe failed: ${isTimeout ? 'timeout/aborted' : error?.message ?? error}` })
        continue
      }

      const capsById = new Map()
      for (const model of provider.models) {
        if (!model || typeof model.id !== 'string') continue
        const row = parsed.byId.get(model.id)
        if (!row) continue
        capsById.set(model.id, endpointCapabilities(row, parsed.byId))
      }

      // Only hit models.dev when at least one model still lacks a field after endpoint-only fill
      let needModelsDev = false
      if (useModelsDev) {
        for (const model of provider.models) {
          if (!modelNeedsEnrichment(model, overwrite)) continue
          const endpointPatch = planModelFields(model, capsById.get(model.id), undefined, {
            overwrite,
            fillTextOnlyInput: options.fillTextOnlyInput,
            useModelsDev: false,
          })
          const simulated = { ...model, ...endpointPatch }
          if (modelNeedsEnrichment(simulated, overwrite)) { needModelsDev = true; break }
        }
      }

      const modelsDevById = new Map()
      if (needModelsDev) {
        const modelsDevIndex = await getModelsDev(options, options.signal)
        if (modelsDevIndex) {
          for (const model of provider.models) {
            if (!model || typeof model.id !== 'string') continue
            const md = resolveModelsDevCapability(modelsDevIndex, model.id, provider.baseURL)
            if (md.input || md.reasoning) modelsDevById.set(model.id, md)
          }
        }
      }

      const preview = []
      for (const model of provider.models) {
        if (!model || typeof model.id !== 'string') continue
        const patch = planModelFields(model, capsById.get(model.id), modelsDevById.get(model.id), {
          overwrite,
          fillTextOnlyInput: options.fillTextOnlyInput,
          useModelsDev,
        })
        if (Object.keys(patch).length > 0) {
          preview.push({ model: model.id, fields: Object.keys(patch), ...patch })
        }
      }
      lastAttempts.set(providerId, { at: now(), signature })
      plans.set(providerId, { capsById, modelsDevById })
      summary.push({
        provider: providerId,
        skipped: false,
        endpointModels: parsed.rows.length,
        proposedCount: preview.length,
        preview: preview.slice(0, options.previewLimit ?? 40),
        previewTruncated: Math.max(0, preview.length - (options.previewLimit ?? 40)),
      })
    }
    return { plans, summary }
  }

  return { planProviders }
}

export function statusOfProviders(providers) {
  return Object.entries(providers ?? {}).map(([id, p]) => {
    const models = Array.isArray(p?.models) ? p.models : []
    const explicitImage = models.filter(m => Array.isArray(m?.input) && m.input.includes('image')).length
    const explicitInput = models.filter(m => Array.isArray(m?.input) && m.input.length > 0).length
    const explicitReasoning = models.filter(m => m?.reasoningEfforts && typeof m.reasoningEfforts === 'object' && Object.keys(m.reasoningEfforts).length > 0).length
    return {
      provider: id,
      displayName: p?.displayName,
      baseURL: p?.baseURL,
      api: p?.api,
      modelCount: models.length,
      explicitInputCount: explicitInput,
      explicitImageCount: explicitImage,
      explicitReasoningCount: explicitReasoning,
    }
  })
}
