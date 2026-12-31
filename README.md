# sails-ai

AI integration hook for Sails.js — chat, streaming, structured output and capability-aware speech through explicitly configured adapters.

Configure AI providers in `config/ai.js` and use the same Sails-native API. Adapters support different operations; OpenAI-compatible endpoints and Ollama models do not all have the same features. Select a provider explicitly; there is no implicit fallback.

## Installation

```sh
npm install sails-ai @sails-ai/openai
```

For local development with [Ollama](https://ollama.com):

```sh
npm install sails-ai @sails-ai/local
```

## Quick start

Create `config/ai.js`:

```js
module.exports.ai = {
  provider: 'openai',
  providers: {
    openai: {
      adapter: '@sails-ai/openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: 'gpt-4'
    }
  }
}
```

Use it anywhere in your Sails app:

```js
const reply = await sails.ai.chat('What is the capital of France?')
// => { role: 'assistant', content: 'The capital of France is Paris.', model: 'gpt-4' }
```

## Configuration

### Single provider

```js
// config/ai.js
module.exports.ai = {
  provider: 'openai',
  providers: {
    openai: {
      adapter: '@sails-ai/openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: 'gpt-4'
    }
  }
}
```

### Multiple providers

```js
// config/ai.js
module.exports.ai = {
  provider: 'openai', // default provider
  providers: {
    openai: {
      adapter: '@sails-ai/openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: 'gpt-4'
    },
    together: {
      adapter: '@sails-ai/openai',
      apiKey: process.env.TOGETHER_API_KEY,
      baseURL: 'https://api.together.xyz/v1',
      model: 'meta-llama/Llama-3-70b-chat-hf'
    },
    local: {
      adapter: '@sails-ai/local',
      baseUrl: 'http://localhost:11434',
      model: 'qwen2.5:1.5b'
    }
  }
}
```

### Environment-based switching

```js
// config/ai.js
module.exports.ai = {
  provider: process.env.AI_PROVIDER || 'local',
  providers: {
    local: {
      adapter: '@sails-ai/local',
      baseUrl: process.env.OLLAMA_URL || 'http://localhost:11434'
    },
    openai: {
      adapter: '@sails-ai/openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: 'gpt-4'
    }
  }
}
```

## Usage

### Chat

```js
// String shorthand
const reply = await sails.ai.chat('Hello')

// Prompt with system message and model override
const reply = await sails.ai.chat({
  prompt: 'Explain recursion',
  system: 'You are a helpful programming tutor.',
  model: 'gpt-4',
  temperature: 0.7
})

// Full conversation
const reply = await sails.ai.chat({
  messages: [
    { role: 'user', content: 'What is Node.js?' },
    { role: 'assistant', content: 'Node.js is a JavaScript runtime...' },
    { role: 'user', content: 'How does its event loop work?' }
  ],
  system: 'You are a backend engineering expert.',
  model: 'gpt-4'
})
```

A chat reply preserves `role`, `content` and `model`, and adds normalized metadata:

```js
{
  role: 'assistant',
  content: '...',
  model: 'gpt-4', // reported model when available, otherwise requested model
  provider: 'openai', // your provider alias
  actualModel: null, // null if the provider did not report an identity
  finishReason: 'stop', // null if not reported
  toolCalls: null, // validated [{ id, type: 'function', name, arguments: {} }]
  usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  structuredOutput: null
}
```

### Streaming

```js
for await (const chunk of sails.ai.stream('Tell me a story')) {
  if (chunk.text) {
    // Render chunk.text in your app; do not log private model content.
  }
  if (chunk.done) {
    sails.log.debug('AI stream finished')
  }
}
```

The original `text` / `done` fields remain. Tool-call fragments, when present, are `toolCallDeltas: [{index,id,name,arguments}]` (strings or null). The terminal event contains normalized metadata, aggregated tool calls and usage when reported. A malformed, truncated or failed stream throws instead of yielding terminal success. Wrap the entire loop in error handling; cancel it when the consumer disconnects. A tool request is data, never an automatic action.

### Switching providers

```js
// Uses the default provider
const reply = await sails.ai.chat('Hello')

// Use a specific provider
const together = await sails.ai.use('together')
const togetherReply = await together.chat('Hello')

// Stream from a specific provider
const local = await sails.ai.use('local')
for await (const chunk of local.stream('Hello')) {
  // Render chunk.text in your app.
}
```

### Validated structured output

Configure a model you have actually evaluated for this capability:

```js
// config/ai.js
module.exports.ai = {
  provider: 'cloud',
  providers: {
    cloud: {
      adapter: '@sails-ai/openai',
      apiKey: process.env.OPENAI_API_KEY,
      model: process.env.AI_MODEL,
      modelFeatures: {
        [process.env.AI_MODEL]: ['structuredOutput', 'tools']
      }
    }
  }
}
```

```js
const ai = await sails.ai.use('cloud')
if (!ai.features().structuredOutput) throw new Error('Model is not configured for structured output')

const controller = new AbortController()
const reply = await ai.chat({
  prompt: 'Return the amount from this example: 1500.',
  responseFormat: {
    type: 'json_schema',
    schema: {
      type: 'object',
      properties: { amount: { type: 'integer' } },
      required: ['amount'],
      additionalProperties: false
    }
  },
  signal: controller.signal, // caller-owned AbortController, optional
  timeoutMs: 10000
})
// reply.structuredOutput is { amount: 1500 } only if valid.
```

The hook validates app-owned, trusted draft-07 JSON schemas and parses/validates responses locally. Unsupported schema keywords/features or malformed, noncompleted, or mismatching output fail rather than degrade to text. OpenAI-compatible adapters map the schema to a strict JSON response format; Ollama maps it to its native format. A provider may support only a subset of JSON Schema. Validated structured output is non-streaming in this increment. The schema is not an authorization check or permission to save, send or charge: applications must still validate business rules and use review/approval where appropriate.

`ai.capabilities` is a frozen dictionary of implemented operations (chat, stream, transcribe, synthesize, getJob). `ai.features(model)` is a frozen descriptor of declared model-level features, true only when both the adapter and that model's configuration opt in. It is not remote model discovery. The legacy provider-native flat `tools` option remains supported; if you configure `modelFeatures`, tools require explicit model opt-in. `providerOptions` is an escape hatch for provider-specific request options (legacy flat options still work), but cannot override core model, messages, stream, signal, timeout, or response format.

## Adapters

### @sails-ai/openai

Works with OpenAI chat completions-compatible endpoints. Specific models and endpoints may not support structured output, tool calls or usage reporting.

```sh
npm install @sails-ai/openai
```

| Option | Description |
|--------|-------------|
| `adapter` | Must be `'@sails-ai/openai'` |
| `apiKey` | API key for the provider |
| `baseURL` | API base URL (optional — defaults to OpenAI) |
| `model` | Default model (optional) |
| `timeoutMs` | Request deadline, 1–120000 ms (default 60000) |
| `modelFeatures` | Explicit per-model features for structured output/tools |

**Compatible providers:**

| Provider | `baseURL` |
|----------|-----------|
| OpenAI | _(default)_ |
| Together AI | `https://api.together.xyz/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Fireworks | `https://api.fireworks.ai/inference/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Mistral | `https://api.mistral.ai/v1` |

### @sails-ai/local

Runs models locally via [Ollama](https://ollama.com).

```sh
npm install @sails-ai/local
```

| Option | Description |
|--------|-------------|
| `adapter` | Must be `'@sails-ai/local'` |
| `baseUrl` | Ollama URL (default: `http://localhost:11434`) |
| `model` | Default model (default: `qwen2.5:1.5b`) |

**Getting started with Ollama:**

```sh
brew install ollama    # macOS
ollama serve           # Start the server
ollama pull qwen2.5:1.5b  # Pull a model
```

## Error handling and reliability

All built-in adapters expose normalized error codes. Handle errors from the entire streaming loop as well as chat:

| Code | Meaning |
|---|---|
| E_INVALID_INPUT / E_INVALID_CONFIG | Invalid request or provider configuration |
| E_CAPABILITY_UNSUPPORTED | Operation or configured feature is not supported |
| E_PROVIDER_UNAVAILABLE / E_AUTH_FAILED | Connection or authentication failure |
| E_PROVIDER_BUSY | Bounded local worker rejected new work without queuing it |
| E_MODEL_NOT_FOUND / E_JOB_NOT_FOUND | Requested model or job unavailable |
| E_RATE_LIMITED / E_QUOTA_EXCEEDED | Rate limit or quota exhausted; inspect retryAfter if returned |
| E_TIMEOUT / E_ABORTED | Deadline elapsed or caller cancelled |
| E_PROVIDER_RESPONSE | Invalid, malformed, mismatching or truncated response |
| E_PROVIDER_ERROR | Other provider failure |
| E_SUBMISSION_UNKNOWN | Speech submission outcome ambiguous; preserve receipt and key |

Chat and streaming use an explicit deadline (default 60 seconds, maximum 120) and propagate AbortSignal separately from the wire payload. The hook bounds the caller even if a custom adapter does not cooperate; custom adapters must honor cancellation and release their own underlying resources. Cancelled or timed-out paid calls may still incur upstream cost. No automatic provider fallback or retry is performed. The OpenAI adapter's previous maxRetries setting is deprecated and ignored: use an explicit application-owned retry policy only when a retry is safe, honoring Retry-After and quota. Missing usage is null, not a fake zero. OpenAI authentication errors now use E_AUTH_FAILED rather than E_PROVIDER_UNAVAILABLE; callers handling the older code should handle both during migration. Costs and approvals belong to the application, not the hook.

Provider aliases load once per concurrent use; on explicit later use a failed initialization may be retried. Teardown closes initialized providers and cancels active calls. Custom adapter initialization/teardown must complete on a bounded schedule; the hook does not forcibly terminate noncooperative custom lifecycle code. No ORM is required. The local adapter does not probe Ollama at lift; a connection failure is reported on a request instead. Applications own chat concurrency limits and should bound input size and client request rate. Default provider initialization still occurs at lift, while other configured providers load lazily.

## Writing a custom adapter

Create a class that implements `initialize()` and `chat()`. Streaming and teardown are optional.

```js
class MyAdapter {
  async initialize(config) {
    // Setup — once per provider, on lift or first use.
    // Use config.log supplied by Sails, and never log private inputs/output.
  }

  async chat({ messages, model, signal }) {
    // Send messages, return { role: 'assistant', content: '...', model }
  }

  async *stream({ messages, model, signal }) {
    // Yield { text: '...', done: false } chunks
    // Yield { text: '', done: true, model, finishReason } only after verified completion
  }

  async teardown() {
    // Cleanup — called on Sails lower (optional)
  }
}

module.exports = MyAdapter
```

Publish it as an npm package and reference it in `config/ai.js`:

```js
providers: {
  custom: {
    adapter: 'my-sails-ai-adapter',
    // ... your config
  }
}
```

## API reference

### `sails.ai.chat(input)`

Send a message and get a response.

- **input** — `string`, `{ prompt, system?, model?, ...options }`, or `{ messages, system?, model?, ...options }`
- **returns** — Promise of normalized chat reply with role/content/model plus provider, actualModel, finishReason, toolCalls, usage and structuredOutput (unavailable metadata is null).

### `sails.ai.stream(input)`

Stream a response token by token.

- **input** — same as `chat()`
- **returns** — `AsyncGenerator<{ text: string, done: boolean, model?: string }>`

### `sails.ai.use(providerName)`

Get the API for a specific provider.

- **returns** — Promise of a frozen provider handle with provider alias, adapter module, capabilities, features(model), chat, stream, transcribe, synthesize and getJob.

## Packages

| Package | Description |
|---------|-------------|
| `sails-ai` | Core hook — input normalization, adapter lifecycle, `sails.ai` API |
| `@sails-ai/openai` | OpenAI-compatible adapter (OpenAI, Together, Groq, Fireworks, etc.) |
| `@sails-ai/local` | Local adapter for Ollama |
| `@sails-ai/yarngpt` | Hosted asynchronous ASR/TTS |
| `@sails-ai/tinyasr` | Offline English ASR with a separately provisioned native runtime/model |

## Requirements

- Node.js >= 18
- Sails.js >= 1.0

## License

MIT - [The Sailscasts Company](https://github.com/sailscastshq)


## Asynchronous speech

Core supports capability-aware `transcribe`, `synthesize` and `getJob` alongside existing chat/stream. See [the YarnGPT adapter](packages/yarngpt/README.md) for configuration, durable receipts, caller-owned polling, credit settlement and recovery. `await sails.ai.use(name)` returns the provider API; inspect `api.capabilities` before selecting an operation. Speech-only adapters require initialize, a submission operation and getJob; provide a stable adapter identity on the instance for core-side receipt isolation. Existing chat adapters retain their minimum duck-typed contract, including a truthful terminal stream event. No speech method implies language quality, commercial clearance or training permission.


## Local speech with TinyASR

The same speech API works with a configured offline provider. Install compatible packages:

```sh
npm install sails-ai@0.0.4 @sails-ai/tinyasr@0.0.1
```

After explicitly provisioning the pinned native worker and model (see [TinyASR adapter instructions](packages/tinyasr/README.md)), use:

```js
const voice = await sails.ai.use('local-voice')
const receipt = await voice.transcribe({
  audio, // authorized bytes normalized to mono 16 kHz PCM WAV
  mimeType: 'audio/wav',
  sourceLanguage: 'en',
  idempotencyKey: requestId
})
if (receipt.status === 'completed') {
  // Return receipt.result.text to the caller's private review interface.
  sails.log.verbose('Local transcription finished')
}
```

The completed receipt is local, not a cloud job. The adapter performs no hidden downloads, retries, fallback or recording retention. Its `getJob(receipt)` validates completed receipts without re-running inference. The application owns permissions, retention, deduplication, admission control and business approval. English only in this adapter version; independently evaluate target accents and microphone conditions.
