/** Sails AI — configure adapters in config/ai.js, select explicitly by alias. */
const { createRequire } = require('node:module')
const path = require('node:path')
const { validateAdapter, validateConfig, capabilities, features, error, check, own } = require('./adapter')
const { normalizeInput, normalizeReply, normalizeDelta, metadata, responseCheck, control, normalizeError, normalizeReceipt } = require('./contract')

module.exports = function sailsAiHook(sails) {
  const adapters = new Map()
  const loading = new Map()
  let closing = false
  const active = new Set()
  function requestControl(signal, timeoutMs) {
    check(!closing, 'sails-ai: Hook is closing.', 'E_PROVIDER_UNAVAILABLE')
    const ctl = control(signal, timeoutMs)
    if (!ctl.signal.aborted) {
      active.add(ctl)
      ctl.signal.addEventListener('abort', () => active.delete(ctl), { once:true })
    }
    return ctl
  }
  function releaseControl(ctl) { active.delete(ctl); ctl.close() }

  async function loadProvider(name) {
    check(!closing, 'sails-ai: Hook is closing.', 'E_PROVIDER_UNAVAILABLE')
    const providers = sails.config.ai.providers
    check(typeof name === 'string' && own(providers, name), 'sails-ai: Provider is not configured.', 'E_INVALID_CONFIG')
    if (adapters.has(name)) return adapters.get(name)
    if (loading.has(name)) return loading.get(name)
    const attempt = Promise.resolve().then(async () => {
      const config = providers[name]
      let adapter
      try {
        const appRequire = createRequire(path.join(sails.config.appPath, 'package.json'))
        const AdapterImpl = appRequire(config.adapter)
        const adapterConfig = { ...config, log: sails.log }
        check(typeof AdapterImpl === 'function', 'sails-ai: Adapter must export a constructor.', 'E_INVALID_CONFIG')
        adapter = new AdapterImpl(adapterConfig)
        validateAdapter(adapter, name)
        await adapter.initialize(adapterConfig)
        check(!closing, 'sails-ai: Hook is closing.', 'E_PROVIDER_UNAVAILABLE')
        const api = buildApi(adapter, name, config)
        adapters.set(name, { adapter, api })
        sails.log.info(`sails-ai: Loaded provider '${name}'`)
        return adapters.get(name)
      } catch (err) {
        // Always release partially initialized resources. Keep the primary failure.
        if (typeof adapter?.teardown === 'function') {
          try { await adapter.teardown() } catch { sails.log.warn('sails-ai: Adapter cleanup failed.') }
        }
        if (err?.code === 'E_INVALID_CONFIG' || err?.code === 'E_PROVIDER_UNAVAILABLE') throw err
        throw error('E_INVALID_CONFIG', 'sails-ai: Provider failed to initialize.')
      } finally { loading.delete(name) }
    })
    loading.set(name, attempt)
    return attempt
  }

  function buildApi(adapter, provider, config) {
    const supported = capabilities(adapter)
    const featureConfig = {model:config.model, modelFeatures:Object.freeze(Object.fromEntries(
      Object.entries(config.modelFeatures || {}).map(([model,list])=>[model,Object.freeze([...list])])
    ))}
    const modelFeatures = model => features(adapter, featureConfig, model)
    function requireCapability(operation) {
      check(supported[operation], `sails-ai: Provider '${provider}' does not support ${operation}.`, 'E_CAPABILITY_UNSUPPORTED')
    }
    function prepare(input, streaming) {
      const normalized = normalizeInput(input)
      const request = normalized.request
      if (request.tools !== undefined && config.modelFeatures !== undefined) {
        check(modelFeatures(request.model).tools, 'sails-ai: Tools are not enabled for this adapter/model.', 'E_CAPABILITY_UNSUPPORTED')
      }
      if (normalized.validate) {
        check(!streaming, 'sails-ai: Validated structured output requires chat().', 'E_CAPABILITY_UNSUPPORTED')
        check(!own(request, 'response_format') && !own(request, 'format'), 'sails-ai: Structured output conflicts with provider options.')
        check(modelFeatures(request.model).structuredOutput, 'sails-ai: Structured output is not enabled for this adapter/model.', 'E_CAPABILITY_UNSUPPORTED')
      }
      return normalized
    }
    async function speech(operation, input, options) {
      requireCapability(operation)
      const previous = operation === 'getJob' ? input : undefined
      const callerSignal = previous ? options?.signal : input?.signal
      check(callerSignal === undefined || callerSignal instanceof AbortSignal, 'sails-ai: Invalid AbortSignal.')
      // Speech providers own timeout and ambiguous-submission handling; only propagate cancellation.
      const ctl = requestControl(callerSignal, null)
      try {
        const result = previous ? await adapter[operation](input, { ...options, signal: ctl.signal }) : await adapter[operation]({ ...input, signal: ctl.signal })
        try {
          const receipt = normalizeReceipt(result, provider, previous?.operation || operation, previous, adapter.identity)
          if (!previous) responseCheck(receipt.idempotencyKey === input?.idempotencyKey)
          return receipt
        } catch (err) {
          if (previous) throw err
          // A malformed accepted submission may already have incurred cost.
          const trustedIdentity = typeof adapter.identity === 'string' ? adapter.identity : null
          const acceptedId = trustedIdentity && result?.adapter === trustedIdentity &&
            result.operation === operation && result.idempotencyKey === input?.idempotencyKey &&
            typeof result.id === 'string' && result.id.length > 0 ? result.id : null
          throw error('E_SUBMISSION_UNKNOWN', 'sails-ai: Invalid submission receipt; outcome unknown.', {
            outcomeUnknown:true,
            receipt:{adapter:trustedIdentity, provider, operation, id:acceptedId, idempotencyKey:input?.idempotencyKey ?? null,
              status:'unknown', usage:{creditsReserved:null,creditsCharged:null}}
          })
        }
      } catch (err) {
        if (err?.receipt) err.receipt = { ...err.receipt, provider }
        throw normalizeError(err)
      } finally { releaseControl(ctl) }
    }
    return Object.freeze({
      provider,
      adapter: config.adapter,
      capabilities: supported,
      features: modelFeatures,
      chat(input) {
        requireCapability('chat')
        const { request, validate, signal, timeoutMs } = prepare(input, false)
        const ctl = requestControl(signal, timeoutMs ?? config.timeoutMs)
        return ctl.race(() => adapter.chat({ ...request, signal: ctl.signal }))
          .then(result => normalizeReply(result, provider, validate))
          .catch(err => { throw normalizeError(err, ctl) })
          .finally(() => releaseControl(ctl))
      },
      stream(input) {
        requireCapability('stream')
        const { request, signal, timeoutMs } = prepare(input, true)
        return (async function* () {
          const ctl = requestControl(signal, timeoutMs ?? config.timeoutMs)
          let iterator, terminal = null, complete = false
          try {
            const iterable = await ctl.race(() => adapter.stream({ ...request, signal: ctl.signal }))
            responseCheck(iterable && typeof iterable[Symbol.asyncIterator] === 'function')
            iterator = iterable[Symbol.asyncIterator]()
            while (true) {
              const { done, value } = await ctl.race(() => iterator.next())
              if (done) {
                responseCheck(terminal)
                complete = true
                yield terminal
                return
              }
              responseCheck(!terminal && value && typeof value.text === 'string' && typeof value.done === 'boolean')
              if (value.done) {
                terminal = { ...value, ...metadata(value, provider) }
              } else {
                yield { ...value, ...(value.toolCallDeltas && { toolCallDeltas: normalizeDelta(value.toolCallDeltas) }) }
              }
            }
          } catch (err) { throw normalizeError(err, ctl) }
          finally {
            releaseControl(ctl)
            // Abort cooperative adapters even if consumer breaks; do not wait for hung custom code.
            if (iterator && !complete && typeof iterator.return === 'function') Promise.resolve().then(() => iterator.return()).catch(() => {})
          }
        })()
      },
      transcribe: input => speech('transcribe', input),
      synthesize: input => speech('synthesize', input),
      getJob(receipt, options) {
        requireCapability('getJob')
        check(receipt && receipt.provider === provider &&
          ['transcribe','synthesize'].includes(receipt.operation) && supported[receipt.operation] &&
          typeof receipt.adapter === 'string' && (!adapter.identity || receipt.adapter === adapter.identity) &&
          typeof receipt.id === 'string' && receipt.id.length && typeof receipt.idempotencyKey === 'string' && receipt.idempotencyKey.length,
          'sails-ai: Invalid or different-provider job receipt.')
        return speech('getJob', receipt, options)
      }
    })
  }

  return {
    defaults: { ai: { provider: 'local', providers: {} } },
    configure() { validateConfig(sails.config.ai) },
    initialize(cb) {
      if (!Object.keys(sails.config.ai.providers).length) {
        sails.log.verbose('sails-ai: No providers configured, skipping')
        const notConfigured = () => { throw error('E_INVALID_CONFIG', 'sails-ai: No providers configured') }
        sails.ai = { capabilities: capabilities({}), chat: notConfigured, stream: notConfigured, transcribe: notConfigured, synthesize: notConfigured, getJob: notConfigured, use: notConfigured }
        return cb()
      }
      // No ORM dependency: lift works with or without Waterline.
      loadProvider(sails.config.ai.provider).then(({ api }) => {
        sails.ai = { ...api, use: async name => (await loadProvider(name)).api }
        cb()
      }, cb)
    },
    teardown(cb) {
      closing = true
      for (const ctl of active) ctl.close()
      Promise.allSettled([...loading.values()]).then(async () => {
        const settled = await Promise.allSettled([...adapters.values()].map(({ adapter }) =>
          Promise.resolve().then(() => adapter.teardown?.())))
        adapters.clear()
        if (settled.some(entry => entry.status === 'rejected')) throw error('E_PROVIDER_ERROR', 'sails-ai: Adapter teardown failed.')
      }).then(() => cb(), cb)
    }
  }
}
