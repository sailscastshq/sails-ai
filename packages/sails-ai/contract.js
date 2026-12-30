const Ajv = require('ajv')
const { error, check } = require('./adapter')
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validString = value => typeof value === 'string' && value.length > 0

/** Neutral shape is separate from raw legacy provider options. */
function normalizeInput(input) {
  if (typeof input === 'string') input = { prompt: input }
  check(isObject(input), 'sails.ai: Provide a string, { prompt }, or { messages }.')
  const { prompt, system, messages, model, signal, timeoutMs, responseFormat, providerOptions, ...legacy } = input
  check(model === undefined || validString(model), 'sails-ai: Invalid model.')
  check(system === undefined || typeof system === 'string', 'sails-ai: Invalid system prompt.')
  check(signal === undefined || signal instanceof AbortSignal, 'sails-ai: Invalid AbortSignal.')
  check(timeoutMs === undefined || (Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000),
    'sails-ai: timeoutMs must be 1–120000.')
  check(providerOptions === undefined || isObject(providerOptions), 'sails-ai: Invalid providerOptions.')
  const reserved = new Set(['prompt','system','messages','model','stream','signal','timeoutMs','responseFormat','providerOptions','__proto__','constructor','prototype'])
  for (const key of Object.keys(providerOptions || {})) check(!reserved.has(key), 'sails-ai: providerOptions cannot override core fields.')
  for (const key of Object.keys(legacy)) check(!reserved.has(key), 'sails-ai: Options cannot override core fields.')
  let normalizedMessages
  if (messages !== undefined) {
    check(Array.isArray(messages) && messages.length > 0 && messages.every(m => isObject(m) && validString(m.role)),
      'sails-ai: Invalid messages.')
    normalizedMessages = [...messages]
  } else {
    check(typeof prompt === 'string' && prompt.length > 0, 'sails-ai: A prompt or messages is required.')
    normalizedMessages = [{ role: 'user', content: prompt }]
  }
  if (system !== undefined) normalizedMessages.unshift({ role: 'system', content: system })
  let validate
  if (responseFormat !== undefined) {
    check(isObject(responseFormat) && responseFormat.type === 'json_schema' && isObject(responseFormat.schema),
      'sails-ai: responseFormat requires { type: "json_schema", schema }.')
    check(responseFormat.name === undefined || (typeof responseFormat.name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(responseFormat.name)), 'sails-ai: Invalid structured output name.')
    try { validate = new Ajv({ strict: true, allErrors: false, addUsedSchema: false }).compile(responseFormat.schema) } catch { throw error('E_INVALID_INPUT', 'sails-ai: Invalid or unsupported JSON Schema (draft-07).') }
  }
  return { request: { ...legacy, ...providerOptions, messages: normalizedMessages, model, ...(responseFormat && { responseFormat }) }, validate, signal, timeoutMs }
}
function responseCheck(condition) { check(condition, 'sails-ai: Invalid provider response.', 'E_PROVIDER_RESPONSE') }

function usage(value) {
  if (value == null) return null
  responseCheck(isObject(value))
  const result = {}
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    const count = value[key]
    responseCheck(count == null || (Number.isSafeInteger(count) && count >= 0))
    result[key] = count ?? null
  }
  return result
}
function toolCalls(value) {
  if (value == null) return null
  responseCheck(Array.isArray(value))
  return value.map(call => {
    responseCheck(isObject(call) && validString(call.name) && (call.id == null || validString(call.id)))
    let args = call.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { throw error('E_PROVIDER_RESPONSE', 'sails-ai: Invalid tool call arguments.') }
    }
    responseCheck(isObject(args))
    return { id: call.id ?? null, type: 'function', name: call.name, arguments: args }
  })
}
function metadata(value, provider) {
  responseCheck(value.actualModel == null || validString(value.actualModel))
  responseCheck(value.finishReason == null || validString(value.finishReason))
  return {
    provider,
    actualModel: value.actualModel ?? null,
    finishReason: value.finishReason ?? null,
    toolCalls: toolCalls(value.toolCalls),
    usage: usage(value.usage)
  }
}
function normalizeReply(value, provider, validate) {
  responseCheck(isObject(value) && value.role === 'assistant' && typeof value.content === 'string')
  responseCheck(value.model == null || validString(value.model))
  const reply = { ...value, ...metadata(value, provider), structuredOutput: null }
  if (validate) {
    if (reply.finishReason && reply.finishReason !== 'stop') throw error('E_PROVIDER_RESPONSE', 'sails-ai: Structured response did not finish normally.')
    let parsed
    try { parsed = JSON.parse(reply.content) } catch { throw error('E_PROVIDER_RESPONSE', 'sails-ai: Structured output was not valid JSON.') }
    if (!validate(parsed)) throw error('E_PROVIDER_RESPONSE', 'sails-ai: Structured output did not match its schema.')
    reply.structuredOutput = parsed
  }
  return reply
}
function normalizeDelta(value) {
  responseCheck(Array.isArray(value))
  return value.map(delta => {
    responseCheck(isObject(delta) && Number.isSafeInteger(delta.index) && delta.index >= 0 &&
      ['id','name','arguments'].every(key=>delta[key] == null || typeof delta[key] === 'string'))
    return { index: delta.index, id: delta.id ?? null, name: delta.name ?? null, arguments: delta.arguments ?? null }
  })
}

/** Bound the caller and pass the same signal to cooperative adapters. */
function control(signal, timeoutMs = 60000) {
  const controller = new AbortController()
  let timedOut = false
  let timer = null
  const cancel = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    controller.abort()
  }
  if (signal?.aborted) cancel()
  else {
    signal?.addEventListener('abort', cancel, { once: true })
    if (timeoutMs !== null) timer = setTimeout(() => { timedOut = true; cancel() }, timeoutMs)
  }
  const aborted = () => error(timedOut ? 'E_TIMEOUT' : 'E_ABORTED', timedOut ? 'sails-ai: Request timed out.' : 'sails-ai: Request cancelled.')
  function race(run) {
    if (controller.signal.aborted) return Promise.reject(aborted())
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(aborted())
      controller.signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw aborted()
        return run()
      }).then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', onAbort))
    })
  }
  return { signal: controller.signal, race, aborted, close: cancel }
}
const safeCodes = new Set(['E_INVALID_INPUT','E_INVALID_CONFIG','E_CAPABILITY_UNSUPPORTED','E_AUTH_FAILED','E_RATE_LIMITED','E_QUOTA_EXCEEDED','E_MODEL_NOT_FOUND','E_PROVIDER_UNAVAILABLE','E_PROVIDER_BUSY','E_PROVIDER_RESPONSE','E_PROVIDER_ERROR','E_TIMEOUT','E_ABORTED','E_SUBMISSION_UNKNOWN','E_JOB_NOT_FOUND','E_JOB_FAILED'])
function normalizeError(err, ctl) {
  if (ctl?.signal.aborted) return ctl.aborted()
  if (safeCodes.has(err?.code)) return err
  return error('E_PROVIDER_ERROR', 'sails-ai: Provider request failed.')
}

function normalizeReceipt(value, provider, operation, previous, identity) {
  responseCheck(isObject(value) && validString(value.adapter) &&
    (!identity || value.adapter === identity) && value.operation === operation &&
    validString(value.id) && validString(value.idempotencyKey) &&
    ['queued','processing','completed','failed'].includes(value.status))
  if (previous) responseCheck(value.adapter === previous.adapter && value.id === previous.id &&
    value.idempotencyKey === previous.idempotencyKey && value.operation === previous.operation)
  if (value.status === 'completed' && operation === 'transcribe') responseCheck(isObject(value.result) && typeof value.result.text === 'string')
  return { ...value, provider }
}
module.exports = { normalizeInput, normalizeReply, normalizeDelta, metadata, responseCheck, control, normalizeError, normalizeReceipt }
