import { createEngine, mergeCapabilityPatches, statusOfProviders } from './lib/engine.js'

export const name = '@fly206/model-capability-autofill'
export const inject = ['tools']

function textResult(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

export function apply(ctx, rawConfig = {}) {
  const config = {
    autoEnrich: rawConfig.autoEnrich !== false,
    initialDelayMs: positiveInt(rawConfig.initialDelayMs, 8000),
    scanIntervalMs: positiveInt(rawConfig.scanIntervalMs, 180000),
    debounceMs: positiveInt(rawConfig.debounceMs, 4000),
    retryCooldownMs: positiveInt(rawConfig.retryCooldownMs, 600000),
    requestTimeoutMs: positiveInt(rawConfig.requestTimeoutMs, 10000),
    catalogCacheMs: positiveInt(rawConfig.catalogCacheMs, 60000),
    modelsDevFallback: rawConfig.modelsDevFallback === true,
    modelsDevTimeoutMs: positiveInt(rawConfig.modelsDevTimeoutMs, 45000),
    fillTextOnlyInput: rawConfig.fillTextOnlyInput === true,
    includeProviders: Array.isArray(rawConfig.includeProviders) ? rawConfig.includeProviders.filter(v => typeof v === 'string') : [],
    excludeProviders: Array.isArray(rawConfig.excludeProviders) ? rawConfig.excludeProviders.filter(v => typeof v === 'string') : [],
  }

  const log = {
    info: (...args) => (ctx.logger?.info ? ctx.logger.info(...args) : console.info(...args)),
    warn: (...args) => (ctx.logger?.warn ? ctx.logger.warn(...args) : console.warn(...args)),
  }

  async function resolveApiKey(profile) {
    const ref = profile?.apiKeyEnv
    if (typeof ref !== 'string' || ref.length === 0) return undefined
    const credentials = ctx.get('credentials')
    if (credentials && typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(ref)
      if (resolved?.value) return resolved.value
    }
    return process.env[ref]
  }

  const engine = createEngine({ resolveApiKey, log })
  let lastRun = null
  let queue = Promise.resolve()

  function findPiAiEntry(editor) {
    const entries = typeof editor.entries === 'function' ? editor.entries() : []
    return entries.find(e => e?.options?.id === 'llm-pi-ai')
      ?? editor.configuration?.().find(r => r?.entry?.options?.id === 'llm-pi-ai')?.entry
  }

  function providersOfConfig(cfg) {
    return cfg?.providers && typeof cfg.providers === 'object' && !Array.isArray(cfg.providers) ? cfg.providers : {}
  }

  function enqueue(task) {
    const next = queue.then(task, task)
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  function runScan({ mode, providerIds, overwrite = false, useModelsDev, signal }) {
    return enqueue(async () => {
      const editor = ctx.get('configEditor')
      if (!editor || typeof editor.edit !== 'function') {
        return { ok: false, error: 'configEditor service unavailable in this profile' }
      }
      const entry = findPiAiEntry(editor)
      if (!entry) return { ok: false, error: 'llm-pi-ai loader entry not found in this profile' }
      if (mode === 'apply' && entry.fiber === undefined) return { ok: false, error: 'llm-pi-ai entry is not active' }

      const currentProviders = providersOfConfig(entry.options.config)
      const useMd = useModelsDev !== undefined ? Boolean(useModelsDev) : config.modelsDevFallback
      const { plans, summary } = await engine.planProviders(currentProviders, {
        overwrite,
        useModelsDev: useMd,
        providerIds,
        respectCooldown: mode === 'auto',
        forceRefresh: mode !== 'auto',
        fillTextOnlyInput: config.fillTextOnlyInput,
        includeProviders: config.includeProviders,
        excludeProviders: config.excludeProviders,
        retryCooldownMs: config.retryCooldownMs,
        requestTimeoutMs: config.requestTimeoutMs,
        modelsDevTimeoutMs: config.modelsDevTimeoutMs,
        catalogCacheMs: config.catalogCacheMs,
        previewLimit: mode === 'preview' ? 50 : 5,
        signal,
      })

      const mergeOpts = { overwrite, fillTextOnlyInput: config.fillTextOnlyInput, useModelsDev: useMd }

      if (mode === 'preview') {
        const { changes } = mergeCapabilityPatches(currentProviders, plans, mergeOpts)
        const result = {
          ok: true,
          mode: 'preview',
          totalPlannedChanges: changes.length,
          summary,
        }
        lastRun = { at: new Date().toISOString(), mode, summary }
        return result
      }

      if (mode === 'apply') {
        const precheck = mergeCapabilityPatches(currentProviders, plans, mergeOpts)
        if (precheck.changes.length === 0) {
          const result = { ok: true, mode: 'apply', changedCount: 0, changes: [], summary, hotReloaded: false }
          lastRun = { at: new Date().toISOString(), mode, summary, changedCount: 0 }
          if (summary.some(s => s.proposedCount > 0 || s.error)) {
            log.info(`[model-capability-autofill] apply pass: 0 changes (${summary.length} providers checked)`)
          }
          return result
        }

        let appliedChanges = []
        await editor.edit(entry, (current) => {
          const currentProvidersNow = providersOfConfig(current)
          const { next, changes } = mergeCapabilityPatches(currentProvidersNow, plans, mergeOpts)
          appliedChanges = changes
          if (changes.length === 0) return current
          return { ...current, providers: next }
        })

        const result = {
          ok: true,
          mode: 'apply',
          changedCount: appliedChanges.length,
          providersChanged: [...new Set(appliedChanges.map(c => c.provider))],
          sampleChanges: appliedChanges.slice(0, 12),
          changesOmitted: Math.max(0, appliedChanges.length - 12),
          hotReloaded: appliedChanges.length > 0,
        }
        lastRun = { at: new Date().toISOString(), mode, ...result, sampleChanges: undefined }
        if (appliedChanges.length > 0) {
          log.info(`[model-capability-autofill] filled capabilities on ${appliedChanges.length} model(s) across ${new Set(appliedChanges.map(c => c.provider)).size} provider(s)`)
        }
        return result
      }

      // status
      return {
        ok: true,
        mode: 'status',
        autoEnrich: config.autoEnrich,
        modelsDevFallback: config.modelsDevFallback,
        lastRun,
        providers: statusOfProviders(currentProviders),
      }
    })
  }

  const tool = {
    name: 'model_capability_sync',
    description:
      'Inspect, preview, or apply image-input (`input`) and exact reasoning-level (`reasoningEfforts`) '
      + 'completion for DSH pi-ai providers from each endpoint\'s own /models metadata (WorkBuddy, OpenRouter, '
      + 'gateway extensions such as reasoning_options/modalities, plus optional models.dev fallback). '
      + 'By default only fills missing fields and never overwrites user-declared values. Writes through DSH\'s '
      + 'official configEditor so changes validate and hot-reload without restart. Use after "Fetch available models" '
      + 'or whenever newly imported models lack image/reasoning support.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'preview', 'apply'],
          description:
            'status: local capability counts without network calls. '
            + 'preview: probe /models and report what would be filled without writing config. '
            + 'apply: fill and persist missing capabilities via configEditor.',
        },
        provider: {
          type: 'string',
          description: 'Optional single provider id (e.g. cc-switch-wb2api). Omit to cover all eligible providers.',
        },
        overwrite: {
          type: 'boolean',
          description: 'When true, also refresh already-declared input/reasoningEfforts from endpoint metadata. Default false (fill missing only).',
        },
        useModelsDev: {
          type: 'boolean',
          description: 'Override whether models.dev public catalog is used as fallback for models the endpoint itself does not describe.',
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textResult(value),
    },
    async execute(args, exec) {
      const action = args?.action
      if (action !== 'status' && action !== 'preview' && action !== 'apply') {
        return JSON.stringify({ ok: false, error: 'action must be status, preview, or apply' })
      }
      try {
        const providerIds = typeof args?.provider === 'string' && args.provider.trim() ? [args.provider.trim()] : undefined
        const result = await runScan({
          mode: action,
          providerIds,
          overwrite: args?.overwrite === true,
          useModelsDev: args?.useModelsDev,
          signal: exec?.signal,
        })
        return JSON.stringify(result, null, 2)
      } catch (error) {
        return JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)
      }
    },
  }

  ctx.effect(() => ctx.tools.register(tool))

  if (config.autoEnrich) {
    ctx.effect(() => {
      let stopped = false
      let debounceTimer
      const timers = new Set()
      const controller = new AbortController()

      const schedule = (delayMs) => {
        if (stopped) return
        clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          if (stopped) return
          void runScan({ mode: 'auto', overwrite: false, signal: controller.signal }).catch(error => {
            log.warn(`[model-capability-autofill] background scan failed: ${error?.message ?? error}`)
          })
        }, delayMs)
        if (typeof debounceTimer.unref === 'function') debounceTimer.unref()
      }

      const offVolatile = ctx.on('loader/volatile-update', () => {
        schedule(config.debounceMs)
      })

      const t1 = setTimeout(() => {
        if (!stopped) schedule(0)
      }, config.initialDelayMs)
      if (typeof t1.unref === 'function') t1.unref()
      timers.add(t1)

      const t2 = setInterval(() => {
        if (!stopped) schedule(0)
      }, config.scanIntervalMs)
      if (typeof t2.unref === 'function') t2.unref()
      timers.add(t2)

      return () => {
        stopped = true
        clearTimeout(debounceTimer)
        for (const t of timers) { clearTimeout(t); clearInterval(t) }
        controller.abort()
        if (typeof offVolatile === 'function') offVolatile()
      }
    })
  }
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}
