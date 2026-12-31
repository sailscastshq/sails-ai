/** OpenAI chat completions adapter. No automatic retries or model fallback. */
const OpenAI = require('openai')
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })
const responseError = () => fail('E_PROVIDER_RESPONSE', 'Invalid or incomplete OpenAI-compatible response.')
const validObject = value => value && typeof value === 'object' && !Array.isArray(value)
const count = n => n == null ? null : Number.isSafeInteger(n) && n >= 0 ? n : (() => { throw responseError() })()
function usage(value) {
  if (value == null) return null
  if (!validObject(value)) throw responseError()
  return { inputTokens: count(value.prompt_tokens), outputTokens: count(value.completion_tokens), totalTokens: count(value.total_tokens) }
}
function calls(value) {
  if (value == null) return null
  if (!Array.isArray(value)) throw responseError()
  return value.map(call => {
    if (call.type && call.type !== 'function') throw responseError()
    const { name, arguments: raw } = call.function || {}
    if (typeof name !== 'string' || !name || (call.id != null && typeof call.id !== 'string')) throw responseError()
    let args
    try { args = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { throw responseError() }
    if (!validObject(args)) throw responseError()
    return { id: call.id ?? null, type: 'function', name, arguments: args }
  })
}
class OpenAIAdapter {
  async initialize(config) {
    this.defaultModel = config.model || null
    this.features = Object.freeze({ tools: true, structuredOutput: true })
    this.client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL || undefined,
      maxRetries: 0, timeout: config.timeoutMs ?? 60000 })
    if (config.maxRetries > 0) config.log?.warn('@sails-ai/openai: maxRetries is deprecated; no request is retried automatically.')
    config.log?.info('@sails-ai/openai: Configured OpenAI-compatible client')
  }
  _request({ messages, model, signal, timeoutMs, responseFormat, ...options }, stream) {
    const modelId = model || this.defaultModel
    if (!modelId) throw fail('E_INVALID_INPUT', 'No model specified.')
    if (options.n !== undefined && options.n !== 1) throw fail('E_INVALID_INPUT', 'Only one completion per request is supported.')
    if (signal?.aborted) throw fail('E_ABORTED', 'Request cancelled.')
    if (responseFormat) {
      if (stream || options.response_format !== undefined) throw fail('E_INVALID_INPUT', 'Conflicting or streamed structured output.')
      options.response_format = { type: 'json_schema', json_schema: { name: responseFormat.name || 'response', schema: responseFormat.schema, strict: true } }
    }
    return { modelId, signal, body: { ...options, model: modelId, messages, ...(stream ? { stream: true } : { stream: false }) }, requestOptions: { ...(signal && { signal }), ...(timeoutMs && { timeout: timeoutMs }) } }
  }
  async chat(input) {
    const request = this._request(input, false)
    try {
      const response = await this.client.chat.completions.create(request.body, request.requestOptions)
      if (!Array.isArray(response?.choices) || response.choices.length !== 1) throw responseError()
      const choice = response.choices[0]
      const message = choice?.message
      if (!validObject(message)) throw responseError()
      if (message.tool_calls != null && message.function_call != null) throw responseError()
      const toolCalls = calls(message.tool_calls ?? (message.function_call ? [{function:message.function_call}] : null))
      if (typeof message.content !== 'string' && !(message.content == null && (toolCalls?.length || typeof message.refusal === 'string'))) throw responseError()
      return {
        role: 'assistant', content: message.content ?? '', model: response.model ?? request.modelId,
        actualModel: response.model ?? null, finishReason: choice.finish_reason ?? null, toolCalls,
        usage: usage(response.usage), ...(typeof message.refusal === 'string' && { refusal: message.refusal }),
        ...(typeof message.reasoning_content === 'string' && {reasoning:message.reasoning_content})
      }
    } catch (err) { throw this._normalizeError(err, request.signal) }
  }
  async *stream(input) {
    const request = this._request(input, true)
    const accumulated = new Map()
    let actualModel = null, finishReason = null, finalUsage = null, seen = false
    let stream
    try {
      stream = await this.client.chat.completions.create(request.body, request.requestOptions)
      for await (const chunk of stream) {
        if (request.signal?.aborted) throw fail('E_ABORTED', 'Request cancelled.')
        if (!Array.isArray(chunk?.choices) || chunk.choices.length > 1) throw responseError()
        if (chunk.model != null) {
          if (typeof chunk.model !== 'string' || (actualModel && actualModel !== chunk.model)) throw responseError()
          actualModel = chunk.model
        }
        if (chunk.usage != null) finalUsage = usage(chunk.usage)
        if (!chunk.choices.length) { if (chunk.usage == null) throw responseError(); continue }
        if (finishReason) throw responseError()
        const choice = chunk.choices[0]
        if (!validObject(choice?.delta)) throw responseError()
        seen = true
        const text = choice.delta.content ?? ''
        if (typeof text !== 'string') throw responseError()
        const deltas = []
        if (choice.delta.tool_calls != null && choice.delta.function_call != null) throw responseError()
        const rawCalls = choice.delta.tool_calls ?? (choice.delta.function_call ? [{index:0,function:choice.delta.function_call}] : null)
        if (rawCalls != null) {
          if (!Array.isArray(rawCalls)) throw responseError()
          for (const call of rawCalls) {
            if (!Number.isSafeInteger(call.index) || call.index < 0 || (call.type && call.type !== 'function')) throw responseError()
            const existing = accumulated.get(call.index) || { id: '', type: 'function', function: { name: '', arguments: '' } }
            const delta = { index: call.index, id: call.id ?? null, name: call.function?.name ?? null, arguments: call.function?.arguments ?? null }
            if (['id','name','arguments'].some(key => delta[key] !== null && typeof delta[key] !== 'string')) throw responseError()
            existing.id += delta.id ?? ''
            existing.function.name += delta.name ?? ''
            existing.function.arguments += delta.arguments ?? ''
            accumulated.set(call.index, existing)
            deltas.push(delta)
          }
        }
        if (text || deltas.length) yield { text, done: false, ...(deltas.length && { toolCallDeltas: deltas }) }
        if (typeof choice.delta.reasoning_content === 'string') yield {text:'',done:false,reasoning:choice.delta.reasoning_content}
        if (choice.delta.refusal) yield { text: '', done: false, refusal: choice.delta.refusal }
        if (choice.finish_reason != null) {
          if (typeof choice.finish_reason !== 'string' || !choice.finish_reason) throw responseError()
          finishReason = choice.finish_reason
        }
      }
      if (!seen || !finishReason) throw responseError()
      const toolCalls = calls([...accumulated].sort(([a],[b])=>a-b).map(([,value])=>({...value,id:value.id || null})))
      if (['tool_calls','function_call'].includes(finishReason) && !toolCalls.length) throw responseError()
      yield { text: '', done: true, model: actualModel ?? request.modelId, actualModel, finishReason, toolCalls: toolCalls.length ? toolCalls : null, usage: finalUsage }
    } catch (err) { throw this._normalizeError(err, request.signal) }
    finally { stream?.controller?.abort() }
  }
  _normalizeError(err, signal) {
    if (signal?.aborted || err?.name === 'APIUserAbortError') return fail('E_ABORTED', 'Request cancelled.')
    if (typeof err?.code === 'string' && /^E_(INVALID_INPUT|PROVIDER_RESPONSE|ABORTED)$/.test(err.code)) return err
    if (err instanceof SyntaxError) return responseError()
    const status = Number.isInteger(err?.status) ? err.status : undefined
    const extra = { ...(status && { status }), ...(typeof err?.code === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(err.code) && { providerCode: err.code }) }
    if (status === 401 || status === 403 || err?.code === 'invalid_api_key') return fail('E_AUTH_FAILED', 'Provider authentication failed.', extra)
    if (status === 404) return fail('E_MODEL_NOT_FOUND', 'Requested model not found.', extra)
    if (status === 402 || err?.code === 'insufficient_quota') return fail('E_QUOTA_EXCEEDED', 'Provider quota exceeded.', extra)
    if (status === 429) return fail('E_RATE_LIMITED', 'Provider rate limit exceeded.', { ...extra, retryAfter: err.headers?.get?.('retry-after') ?? err.headers?.['retry-after'] ?? null })
    if (err?.name === 'APIConnectionTimeoutError' || err?.code === 'ETIMEDOUT') return fail('E_TIMEOUT', 'Provider request timed out.', extra)
    if (err?.name === 'APIConnectionError' || ['ECONNREFUSED','ENOTFOUND','ECONNRESET'].includes(err?.code)) return fail('E_PROVIDER_UNAVAILABLE', 'Provider connection failed.', extra)
    return fail('E_PROVIDER_ERROR', 'OpenAI-compatible provider request failed.', extra)
  }
}
module.exports = OpenAIAdapter
