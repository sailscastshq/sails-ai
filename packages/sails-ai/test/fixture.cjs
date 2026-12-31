class Adapter {
  constructor(config) {
    if (config.transcribe) {
      this.identity='speech-fixture'
      this.transcribe=config.transcribe
      this.getJob=config.getJob || (async receipt=>receipt)
    }
  }
  async initialize(config) {
    this.config = config
    this.features = { structuredOutput:true, tools:true }
    Adapter.initialized = (Adapter.initialized || 0) + 1
    if (config.initialize) await config.initialize()
  }
  async chat(input) {
    Adapter.lastInput = input
    if (this.config.chat) return this.config.chat(input)
    return { role:'assistant', content:input.messages.at(-1).content, model:input.model || 'm' }
  }
  async *stream(input) {
    if (this.config.stream) { yield* this.config.stream(input); return }
    yield { text:input.messages.at(-1).content, done:true }
  }
  async teardown() { Adapter.closed = (Adapter.closed || 0) + 1 }
}
module.exports = Adapter
