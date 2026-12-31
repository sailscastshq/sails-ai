---
name: adapters
description: Building custom sails-ai adapters for any AI provider
metadata:
  tags: adapter, custom, provider, extend, interface
---

# Building Adapters

Each adapter is a separate npm package. The hook uses duck typing, not a base class or instanceof checks.

## Adapter interface

```js
class MyAdapter {
  async initialize(config) { }        // Required — setup, validate credentials
  async chat({ messages, model }) { } // Chat capability — return { role, content, model }
  async *stream({ messages, model }) { } // Optional — yield { text, done }
  async teardown() { }                // Optional — cleanup on sails.lower()
}

module.exports = MyAdapter
```

## Package setup

```json
{
  "name": "@sails-ai/my-provider",
  "version": "0.0.1",
  "main": "index.js",
  "peerDependencies": {
    "sails-ai": ">=0.0.1"
  }
}
```

Declare the compatible core version when publishing. No inheritance or instanceof identity is required. Speech-only adapters may implement transcribe/synthesize plus getJob instead of chat; unsupported methods fail with E_CAPABILITY_UNSUPPORTED. See packages/yarngpt/README.md for durable asynchronous receipts.

## Implement the shared contract

Use `config.log` (supplied by Sails), propagate the request AbortSignal to the transport, and normalize errors without credentials, private prompts or raw provider responses. A chat result retains `role/content/model` and can add actualModel, finishReason, toolCalls (id, type: function, name, validated arguments object), usage (inputTokens/outputTokens/totalTokens), and reasoning/refusal if reported.

Do not invent a successful terminal event from transport EOF. Check the provider protocol's explicit completion marker, parse malformed responses as E_PROVIDER_RESPONSE and throw on truncated streams. Do not automatically retry paid requests. Tool calls must be returned as data, not executed. Implemented model-level features are declared on the adapter as `this.features = {tools:true, structuredOutput:true}` only when the adapter can translate those requests; application configuration must explicitly opt in each evaluated model. The core validates structured JSON against the configured schema.

## Error codes

Throw errors with a `code` property:

| Code | When |
|------|------|
| `E_PROVIDER_UNAVAILABLE` | Can't connect (network, server down) |
| `E_MODEL_NOT_FOUND` | Model doesn't exist on the provider |
| `E_PROVIDER_ERROR` | Provider returned an error |
| `E_AUTH_FAILED` | Invalid credentials |

```js
const error = new Error('Could not connect')
error.code = 'E_PROVIDER_UNAVAILABLE'
throw error
```

## Usage in config/ai.js

```js
module.exports.ai = {
  provider: 'my-provider',
  providers: {
    'my-provider': {
      adapter: '@sails-ai/my-provider',
      apiKey: process.env.MY_API_KEY
    }
  }
}
```

The config object is passed to `initialize()` — add any provider-specific options you need.
