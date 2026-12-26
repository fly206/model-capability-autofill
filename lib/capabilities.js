/**
 * Pure capability extraction and normalization for OpenAI-compatible and
 * gateway-extended `/models` listings, plus optional models.dev fallback.
 *
 * Rules:
 * - Only `text` and `image` are valid DSH pi-ai input modalities.
 * - Never invent reasoning effort levels when an endpoint does not disclose them.
 * - `off` is emitted as `null` so DSH applies each protocol's native off instruction.
 */

export const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_SET = new Set(EFFORT_LEVELS)

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** Filter an arbitrary modality array to DSH-supported text/image, canonical order. */
export function normalizeModalities(value) {
  if (!Array.isArray(value)) return undefined
  const set = new Set(value.filter(v => typeof v === 'string').map(v => v.trim().toLowerCase()))
  const out = []
  if (set.has('text')) out.push('text')
  if (set.has('image')) out.push('image')
  return out.length > 0 ? out : undefined
}

function booleanFlag(row, keys) {
  for (const key of keys) {
    if (typeof row?.[key] === 'boolean') return row[key]
  }
  return undefined
}

/** Extract input modalities from common gateway extensions. */
export function inputFromRow(row) {
  if (!row || typeof row !== 'object') return undefined
  const candidates = [
    row.modalities?.input,
    row.input_modalities,
    row.inputModalities,
    row.architecture?.input_modalities,
    Array.isArray(row.input) ? row.input : undefined,
    Array.isArray(row.capabilities?.input) ? row.capabilities.input : undefined,
  ]
  for (const candidate of candidates) {
    const normalized = normalizeModalities(candidate)
    if (normalized !== undefined) return normalized
  }
  const image = booleanFlag(row, ['supports_images', 'supports_image', 'supports_vision', 'vision'])
  if (image === true) return ['text', 'image']
  if (image === false) return ['text']
  if (row.capabilities && typeof row.capabilities.vision === 'boolean') {
    return row.capabilities.vision ? ['text', 'image'] : ['text']
  }
  return undefined
}

/**
 * Extract disclosed reasoning effort levels from gateway / models.dev shapes.
 * Returns undefined when no concrete non-off level is disclosed.
 */
export function effortsFromRow(row) {
  if (!row || typeof row !== 'object') return undefined
  const levels = new Set()
  let supportsOff = false

  const consume = (value) => {
    if (typeof value !== 'string') return
    const v = value.trim().toLowerCase()
    if (v === 'none' || v === 'off') { supportsOff = true; return }
    if (EFFORT_SET.has(v)) levels.add(v)
  }

  if (Array.isArray(row.reasoning_supported_efforts)) {
    for (const v of row.reasoning_supported_efforts) consume(v)
  }
  if (Array.isArray(row.reasoning_options)) {
    for (const option of row.reasoning_options) {
      if (!option || typeof option !== 'object') continue
      if (option.type === 'effort' && Array.isArray(option.values)) {
        for (const v of option.values) consume(v)
      } else if (option.type === 'toggle') {
        supportsOff = true
      }
    }
  }
  if (Array.isArray(row.supported_reasoning_levels)) {
    for (const entry of row.supported_reasoning_levels) {
      consume(typeof entry === 'string' ? entry : entry?.effort)
    }
  }
  // Some OpenAI-shaped listings put supported_parameters: ["reasoning", ...] without levels;
  // that flag alone is deliberately NOT converted into guessed effort levels.

  const result = {}
  for (const level of EFFORT_LEVELS) {
    if (levels.has(level)) result[level] = level
  }
  if (Object.keys(result).length === 0) return undefined

  if (row.can_disable_thinking !== false && supportsOff) result.off = null
  return result
}

export function isMediaGenerationRow(row) {
  if (!row || typeof row !== 'object') return false
  if (row.image_generation === true || row.video_generation === true) return true
  const output = row.modalities?.output
  if (Array.isArray(output) && output.length > 0 && !output.includes('text')) {
    return output.some(m => m === 'image' || m === 'video')
  }
  return false
}

/**
 * Parse OpenAI `{data: []}` or `{models: {...}}` listing into deduped rows and a lookup map.
 * In the `models` map form the object key is the request alias, matching DSH discovery.
 */
export function parseListing(body) {
  const rows = []
  const byId = new Map()
  const push = (id, raw, key) => {
    if (typeof id !== 'string' || id.length === 0) return
    if (byId.has(id)) return
    const row = raw && typeof raw === 'object' ? { ...raw, id } : { id }
    if (key !== undefined) row.__aliasKey = key
    byId.set(id, row)
    rows.push(row)
  }
  if (Array.isArray(body?.data)) {
    for (const raw of body.data) {
      if (!raw || typeof raw !== 'object') continue
      push(typeof raw.id === 'string' ? raw.id : undefined, raw)
    }
    return { rows, byId }
  }
  if (body?.models && typeof body.models === 'object' && !Array.isArray(body.models)) {
    for (const [key, raw] of Object.entries(body.models)) {
      if (!raw || typeof raw !== 'object') continue
      push(key, raw, key)
    }
  }
  return { rows, byId }
}

/**
 * Endpoint-declared capabilities for one model row, resolving `paid_variant_of`
 * inheritance when a variant entry omits capability fields.
 */
export function endpointCapabilities(row, byId, depth = 0, seen = new Set()) {
  if (!row || typeof row !== 'object') return { input: undefined, reasoning: undefined }
  if (seen.has(row.id) || depth > 4) return { input: undefined, reasoning: undefined }
  seen.add(row.id)

  let input = inputFromRow(row)
  let reasoning = isMediaGenerationRow(row) ? undefined : effortsFromRow(row)

  if ((input === undefined || reasoning === undefined) && typeof row.paid_variant_of === 'string') {
    const base = byId.get(row.paid_variant_of) ?? byId.get(row.paid_variant_of.replace(/^(cn|global):/, ''))
    if (base) {
      const parent = endpointCapabilities(base, byId, depth + 1, seen)
      if (input === undefined) input = parent.input
      if (reasoning === undefined) reasoning = parent.reasoning
    }
  }
  return { input, reasoning }
}

/**
 * Model ID candidates for public catalog matching. Unlike naive `split(':')[0]`,
 * this strips WorkBuddy-style `cn:`/`global:` realm prefixes properly and never
 * truncates `cn:deepseek-v4.1-flash` down to `"cn"`.
 */
export function modelIdCandidates(modelId) {
  if (typeof modelId !== 'string') return []
  const trimmed = modelId.trim()
  if (!trimmed) return []
  const candidates = []
  const add = (v) => {
    if (v && !candidates.includes(v)) candidates.push(v)
  }
  add(trimmed)
  const realmStripped = trimmed.replace(/^(cn|global):/i, '')
  add(realmStripped)
  // Vendor namespace form: openai/gpt-... or deepseek/deepseek-...
  const afterSlash = realmStripped.slice(realmStripped.lastIndexOf('/') + 1)
  add(afterSlash)
  // Strip trailing :variant (like :free) from non-realm-prefixed bases so "cn:foo" never becomes "cn"
  for (const base of [realmStripped, afterSlash]) {
    const colon = base.lastIndexOf(':')
    if (colon > 0) add(base.slice(0, colon))
  }
  // Lowercase fallbacks at the end (preserve exact-case priority first)
  const lower = []
  for (const c of candidates) {
    const l = c.toLowerCase()
    if (!lower.includes(l)) lower.push(l)
  }
  return [...candidates, ...lower.filter(l => !candidates.includes(l))]
}

export function endpointKey(url) {
  if (typeof url !== 'string' || !url.trim()) return null
  let parsed
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`)
  } catch {
    return null
  }
  const segments = parsed.pathname.split('/').filter(Boolean).map(s => s.toLowerCase())
  for (;;) {
    const last = segments[segments.length - 1]
    const prev = segments[segments.length - 2]
    if (last === 'completions' && prev === 'chat') { segments.pop(); segments.pop(); continue }
    if (last === 'responses' || last === 'messages' || /^v\d+(?:(?:alpha|beta)\d*)?$/.test(last)) {
      segments.pop()
      continue
    }
    break
  }
  return [parsed.hostname.toLowerCase(), ...segments].join('/')
}

export function indexModelsDev(data) {
  if (!data || typeof data !== 'object') return null
  const providers = []
  const vendors = new Set()
  const byCandidate = new Map()

  for (const [providerId, provider] of Object.entries(data)) {
    if (!provider || typeof provider !== 'object' || !provider.models || typeof provider.models !== 'object') continue
    const models = new Map()
    for (const [key, model] of Object.entries(provider.models)) {
      if (!model || typeof model !== 'object') continue
      models.set(key, model)
      if (typeof model.canonical_model_id === 'string' && model.canonical_model_id.includes('/')) {
        vendors.add(model.canonical_model_id.slice(0, model.canonical_model_id.indexOf('/')))
      }
      // Index by raw key and candidate normalizations for vendor fallback
      const indexKeys = new Set([key.toLowerCase()])
      for (const k of modelIdCandidates(key)) indexKeys.add(k.toLowerCase())
      for (const k of indexKeys) {
        const list = byCandidate.get(k) ?? []
        list.push({ providerId, modelKey: key, model })
        byCandidate.set(k, list)
      }
    }
    const entry = {
      id: providerId,
      endpoint: typeof provider.api === 'string' ? endpointKey(provider.api) : null,
      models,
      hasEndpoint: typeof provider.api === 'string' && provider.api.length > 0,
    }
    providers.push(entry)
  }
  return { providers, vendors, byCandidate }
}

function findInProviderModels(models, modelId) {
  const candidates = modelIdCandidates(modelId)
  for (const c of candidates) {
    if (models.has(c)) return models.get(c)
  }
  const lowerTargets = new Set(candidates.map(c => c.toLowerCase()))
  for (const [k, v] of models) {
    if (lowerTargets.has(k.toLowerCase())) return v
  }
  return undefined
}

function metadataFromModelsDevModel(model) {
  if (!model || typeof model !== 'object') return { input: undefined, reasoning: undefined }
  const input = normalizeModalities(model.modalities?.input)
  const reasoning = effortsFromRow({ reasoning_options: model.reasoning_options })
  return { input, reasoning }
}

/**
 * Find public catalog metadata for a model:
 * 1. Same-endpoint provider match (matched by normalized baseURL).
 * 2. Unambiguous canonical/vendor fallback (abstains when multiple vendors disagree).
 */
export function resolveModelsDevCapability(index, modelId, baseURL) {
  if (!index) return { input: undefined, reasoning: undefined }
  const targetEndpoint = endpointKey(baseURL)

  if (targetEndpoint) {
    for (const provider of index.providers) {
      if (provider.endpoint !== targetEndpoint) continue
      const model = findInProviderModels(provider.models, modelId)
      if (model) {
        const found = metadataFromModelsDevModel(model)
        if (found.input || found.reasoning) return found
      }
    }
  }

  for (const candidate of modelIdCandidates(modelId)) {
    const list = index.byCandidate.get(candidate.toLowerCase()) ?? []
    const pointed = new Map()
    const owned = new Map()
    for (const { providerId, model } of list) {
      const canonical = model.canonical_model_id
      if (typeof canonical === 'string' && canonical.includes('/')) {
        const vendorId = canonical.slice(0, canonical.indexOf('/'))
        const vendorKey = canonical.slice(vendorId.length + 1)
        const vendorProvider = index.providers.find(p => p.id === vendorId)
        const vendorModel = vendorProvider?.models.get(vendorKey)
        if (vendorModel) {
          pointed.set(`${vendorId}/${vendorKey}`, vendorModel)
          continue
        }
        if (providerId !== vendorId) continue
      }
      const providerHasEndpoint = index.providers.find(p => p.id === providerId)?.hasEndpoint === true
      if (index.vendors.has(providerId) || providerHasEndpoint) {
        owned.set(`${providerId}/${model.id ?? candidate}`, model)
      }
    }
    const pool = pointed.size > 0 ? pointed : owned
    if (pool.size === 1) {
      const found = metadataFromModelsDevModel(pool.values().next().value)
      if (found.input || found.reasoning) return found
    }
  }
  return { input: undefined, reasoning: undefined }
}

/**
 * Decide which fields to fill on one configured model.
 * - Default (`overwrite: false`) never touches existing non-empty `input`, or an already
 *   declared `reasoningEfforts` (including explicit `false`).
 * - Never writes empty reasoning maps or maps with only `off`.
 */
export function planModelFields(currentModel, endpointCap, modelsDevCap, options = {}) {
  const overwrite = options.overwrite === true
  const fillTextOnlyInput = options.fillTextOnlyInput === true
  const useModelsDev = options.useModelsDev !== false

  const patch = {}
  const hasExplicitInput = Array.isArray(currentModel?.input) && currentModel.input.length > 0
  const hasExplicitEfforts = currentModel?.reasoningEfforts !== undefined

  if (overwrite || !hasExplicitInput) {
    let desiredInput = endpointCap?.input
    if (!fillTextOnlyInput && desiredInput && desiredInput.length === 1 && desiredInput[0] === 'text') {
      desiredInput = undefined
    }
    if (!desiredInput && useModelsDev) {
      const fallback = modelsDevCap?.input
      if (fallback && (fillTextOnlyInput || fallback.includes('image'))) desiredInput = fallback
    }
    if (desiredInput && desiredInput.length > 0) {
      const normalized = normalizeModalities(desiredInput)
      if (normalized && JSON.stringify(normalized) !== JSON.stringify(currentModel?.input ?? [])) {
        patch.input = normalized
      }
    }
  }

  if (overwrite || !hasExplicitEfforts) {
    let desiredEfforts = endpointCap?.reasoning
    if (!desiredEfforts && useModelsDev) desiredEfforts = modelsDevCap?.reasoning
    if (desiredEfforts) {
      const nonOff = EFFORT_LEVELS.some(level => typeof desiredEfforts[level] === 'string' && desiredEfforts[level].length > 0)
      if (nonOff) {
        const cleaned = {}
        for (const level of EFFORT_LEVELS) {
          if (typeof desiredEfforts[level] === 'string' && desiredEfforts[level].length > 0) cleaned[level] = desiredEfforts[level]
        }
        if (desiredEfforts.off === null || typeof desiredEfforts.off === 'string') cleaned.off = desiredEfforts.off
        if (JSON.stringify(cleaned) !== JSON.stringify(currentModel?.reasoningEfforts)) {
          patch.reasoningEfforts = cleaned
        }
      }
    }
  }

  return patch
}
