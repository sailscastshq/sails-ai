/** Local Ollama adapter. Strict NDJSON streaming, no implicit retries. */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra })
const responseError = () => fail('E_PROVIDER_RESPONSE', 'Invalid or incomplete Ollama response.')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function calls(value) {
  if (value == null) return null
  if (!Array.isArray(value)) throw responseError()
  return value.map(call => {
    const { name, arguments: args } = call.function || {}
    if (typeof name !== 'string' || !name || !object(args) || (call.id != null && typeof call.id !== 'string')) throw responseError()
    return { id: call.id ?? null, type: 'function', name, arguments: args }
  })
}
function usage(value) {
  const inputTokens = value.prompt_eval_count ?? null
  const outputTokens = value.eval_count ?? null
  if ([inputTokens, outputTokens].some(n => n !== null && (!Number.isSafeInteger(n) || n < 0))) throw responseError()
  return inputTokens === null && outputTokens === null ? null : { inputTokens, outputTokens, totalTokens: inputTokens !== null && outputTokens !== null && Number.isSafeInteger(inputTokens + outputTokens) ? inputTokens + outputTokens : null }
}
class LocalAdapter {
  async initialize(config) {
    this.baseUrl = (config.baseUrl || 'http://localhost:11434').replace(/\/$/, '')
    this.defaultModel = config.model || 'qwen2.5:1.5b'
    this.defaultOptions = config.options || {}
    this.topLevelKeys = config.topLevelKeys || ['think', 'format', 'keep_alive', 'tools']
    if (!Array.isArray(this.topLevelKeys) || this.topLevelKeys.some(key => ['model','messages','stream','signal','timeoutMs','responseFormat','options'].includes(key))) throw fail('E_INVALID_CONFIG', 'Invalid local adapter topLevelKeys.')
    this.features = Object.freeze({ tools: true, structuredOutput: true })
    this.fetch = config.fetch || globalThis.fetch
    this.timeoutMs = config.timeoutMs ?? 60000
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120000) throw fail('E_INVALID_CONFIG', 'Invalid timeoutMs.')
    // Avoid an outbound probe during lift (local providers may start later).
    config.log?.info('@sails-ai/local: Configured Ollama client')
  }
  _control(signal, timeoutMs = this.timeoutMs) {
    const controller = new AbortController()
    let timeout = false
    const cancel = () => controller.abort()
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once:true })
    const timer = setTimeout(() => { timeout = true; cancel() }, timeoutMs)
    return {
      signal: controller.signal,
      error: err => controller.signal.aborted ? fail(timeout ? 'E_TIMEOUT' : 'E_ABORTED', timeout ? 'Ollama request timed out.' : 'Request cancelled.') :
        (/^E_(INVALID_INPUT|PROVIDER_RESPONSE|MODEL_NOT_FOUND|AUTH_FAILED|QUOTA_EXCEEDED|RATE_LIMITED|PROVIDER_ERROR|PROVIDER_UNAVAILABLE)$/.test(err?.code) ? err : fail('E_PROVIDER_UNAVAILABLE', 'Ollama request failed.')),
      close: () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); cancel() }
    }
  }
  async _request({ messages, model, signal, timeoutMs, responseFormat, ...options }, stream, ctl) {
    const modelId = model || this.defaultModel
    if (ctl.signal.aborted) throw fail('E_ABORTED', 'Request cancelled.')
    const body = { model: modelId, messages, stream }
    const ollamaOptions = Object.create(null)
    for (const [key, value] of Object.entries({ ...this.defaultOptions, ...options })) {
      if (['model','messages','stream','signal','timeoutMs','responseFormat','__proto__','prototype','constructor'].includes(key)) throw fail('E_INVALID_INPUT', 'Provider options cannot override core fields.')
      if (this.topLevelKeys.includes(key)) body[key] = value
      else ollamaOptions[key] = value
    }
    if (responseFormat) {
      if (stream || body.format !== undefined || ollamaOptions.format !== undefined) throw fail('E_INVALID_INPUT', 'Conflicting or streamed structured output.')
      body.format = responseFormat.schema
    }
    if (Object.keys(ollamaOptions).length) body.options = ollamaOptions
    const res = await this.fetch(`${this.baseUrl}/api/chat`, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body), signal:ctl.signal, redirect:'error' })
    if (!res.ok) {
      const status = res.status
      const code = status === 404 ? 'E_MODEL_NOT_FOUND' : [401,403].includes(status) ? 'E_AUTH_FAILED' : status === 429 ? 'E_RATE_LIMITED' : status === 402 ? 'E_QUOTA_EXCEEDED' : 'E_PROVIDER_ERROR'
      throw fail(code, 'Ollama request failed.', { status, ...(status === 429 && { retryAfter: res.headers.get('retry-after') }) })
    }
    return { res, modelId }
  }
  async chat(input) {
    const ctl = this._control(input.signal, input.timeoutMs)
    try {
      const { res, modelId } = await this._request(input, false, ctl)
      let data
      try { data = await res.json() } catch { throw responseError() }
      if (!object(data) || !object(data.message) || data.error || data.done === false || typeof data.message.content !== 'string') throw responseError()
      return { role: 'assistant', content: data.message.content, model: data.model ?? modelId, actualModel: data.model ?? null,
        finishReason: data.done_reason ?? null, toolCalls: calls(data.message.tool_calls), usage: usage(data),
        ...(typeof data.message.thinking === 'string' && {reasoning:data.message.thinking}) }
    } catch (err) { throw ctl.error(err) }
    finally { ctl.close() }
  }
  async *stream(input) {
    const ctl = this._control(input.signal, input.timeoutMs)
    let reader
    try {
      const { res, modelId } = await this._request(input, true, ctl)
      reader = res.body?.getReader()
      if (!reader) throw responseError()
      const decoder = new TextDecoder('utf-8', { fatal:true })
      let buffer = '', terminal = null, actualModel = null
      const accumulated = []
      function parse(line) {
        let chunk
        try { chunk = JSON.parse(line) } catch { throw responseError() }
        if (!object(chunk) || chunk.error || typeof chunk.done !== 'boolean' || terminal) throw responseError()
        if (chunk.model != null) {
          if (typeof chunk.model !== 'string' || (actualModel && actualModel !== chunk.model)) throw responseError()
          actualModel = chunk.model
        }
        const text = chunk.message?.content ?? ''
        if (typeof text !== 'string') throw responseError()
        const incoming = calls(chunk.message?.tool_calls) || []
        const deltas = incoming.map(call => {
          const index = accumulated.length
          accumulated.push(call)
          return { index, id:call.id, name:call.name, arguments:JSON.stringify(call.arguments) }
        })
        if (chunk.done) terminal = { text:'', done:true, model:actualModel ?? modelId, actualModel, finishReason:chunk.done_reason ?? null, toolCalls:accumulated.length ? accumulated : null, usage:usage(chunk) }
        const reasoning = typeof chunk.message?.thinking === 'string' ? chunk.message.thinking : null
        return text || deltas.length || reasoning ? { text, done:false, ...(deltas.length && { toolCallDeltas:deltas }), ...(reasoning && {reasoning}) } : null
      }
      while (true) {
        const part = await reader.read()
        try { buffer += part.done ? decoder.decode() : decoder.decode(part.value, { stream:true }) } catch { throw responseError() }
        const lines = buffer.split('\n'); buffer = lines.pop()
        if (buffer.length > 2 * 1024 * 1024) throw responseError()
        for (const line of lines) {
          if (line.length > 2 * 1024 * 1024) throw responseError()
          if (!line.trim()) continue
          const event = parse(line)
          if (event) yield event
        }
        if (part.done) break
      }
      if (buffer.trim()) {
        const event = parse(buffer)
        if (event) yield event
      }
      if (!terminal) throw responseError()
      yield terminal
    } catch (err) { throw ctl.error(err) }
    finally { ctl.close(); if (reader) { await reader.cancel().catch(()=>{}); reader.releaseLock() } }
  }
}
module.exports = LocalAdapter
