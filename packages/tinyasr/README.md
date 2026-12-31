# @sails-ai/tinyasr

Offline English speech recognition adapter for Sails AI. Runs a pinned TinyASR native process per bounded recording. No hosted ASR requests, implicit downloads, fallback, retries, recording retention, or automatic translation. This is an early adapter; prepare the application-owned native worker and model explicitly before enabling it.

## Install and provision

Install `sails-ai@0.0.4` (or a compatible core) and `@sails-ai/tinyasr@0.0.1` after the coordinated release:

```sh
npm install sails-ai@0.0.4 @sails-ai/tinyasr@0.0.1
```

Runtime: [TinyASR c2e03f26442ab2e4b9e14c3919a85eede2f86d84](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84), ABI 10, Apache-2.0. Use an explicitly provisioned Git checkout of that exact commit, a Rust 2024-capable toolchain and C compiler. The runtime has no Rust dependencies. To avoid cloning model blobs, create a blobless sparse checkout containing `src/`, `include/`, `Cargo.toml` and the license. Retain the upstream license and model license in your deployment's notices.

Build the bundled worker with the operator's pinned source checkout (macOS/Linux):

```sh
sh node_modules/@sails-ai/tinyasr/native/build.sh /absolute/vendor/tinyasr /absolute/bin/tinyasr-worker
```

The script verifies the source commit and rejects tracked runtime-source changes. It builds only offline, does not download, and checks the executable's ABI. Keep the executable and model paths deployment-owned, read-only to the app, never user-controlled.

Models: [TelegramMessenger/TinyASR revision 0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239](https://huggingface.co/TelegramMessenger/TinyASR/tree/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models), Apache-2.0. Download exactly the two compressed packs below at that revision during explicit provisioning; verify SHA-256 before decompressing with gzip. No model is included in npm. The adapter also checks the decompressed hashes during initialization.

| File | Compressed SHA-256 | Decompressed SHA-256 |
|---|---|---|
| en-ru-uk.tzf.gz | 5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53 | 78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69 |
| silero_vad.onnx.gz | 4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13 | f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31 |

An operator deliberately providing alternative compatible local files must also provide explicit `modelSha256` / `vadSha256` pins. Do not accept these paths or hashes from an end user. The worker will probe model load plus the configured language at startup.

## Configure

```js
// config/ai.js
module.exports.ai = {
  provider: 'local-voice',
  providers: {
    'local-voice': {
      adapter: '@sails-ai/tinyasr',
      workerPath: '/absolute/bin/tinyasr-worker',
      modelPath: '/absolute/models/en-ru-uk.tzf',
      vadPath: '/absolute/models/silero_vad.onnx',
      language: 'en',
      threads: 2,
      timeoutMs: 30000,
      maxSeconds: 60,
      maxConcurrent: 1
    }
  }
}
```

Keep your existing chat provider as the default if you need chat. The speech provider loads lazily through `use()`.

```js
const voice = await sails.ai.use('local-voice')
const receipt = await voice.transcribe({
  audio: audioBytes, // Uint8Array/Buffer pre-normalized to mono 16 kHz 16-bit PCM WAV
  mimeType: 'audio/wav',
  sourceLanguage: 'en',
  idempotencyKey: requestId,
  signal // optional AbortSignal
})
if (receipt.status === 'completed') {
  // Treat receipt.result.text as private, user-reviewable text. Do not log it.
  // The application can display it or save the receipt using its own storage.
  sails.log.verbose('Local transcription finished')
}
```

The only supported language in this adapter version is English. It maps the request to the native recognizer's exact language code. `language: 'en'` is an accepted alias for issue #5's original API; conflicting aliases, unsupported languages, and translation requests fail. The underlying model pack also has other languages, but this adapter does not advertise them. No claim of Nigerian English accuracy or support for Hausa, Yoruba, Igbo or Nigerian Pidgin. Validate your own representative recordings before making language/accuracy claims.

Normalize authorized input outside this adapter (e.g. client-side capture to mono 16 kHz signed PCM WAV, or an isolated bounded media service). Reject malformed RIFF lengths, unsupported encoding, channels/sample rate, multiple data chunks, oversized metadata, or excessive sample counts. No automatic media decoder, arbitrary URI, embedded execution, or external file fetching. Audio is passed in-memory through stdin; only the private transcript/word timestamps are returned. Neither the adapter nor its native worker writes recordings or logs their contents.

The receipt is immediately terminal on success:
- `status: 'completed'`, `result.text` and `result.words` (text, start/end seconds, optional punctuation join). Silence returns empty text and words.
- `usage.creditsReserved` and `creditsCharged` are null (not applicable), `audioSeconds` and `processingMs` are measured. Processing includes native spawn, model load, and inference. Local compute still has a cost.
- `id` is generated once per actual successful execution, not a synthetic cloud job. The hook binds its provider alias. Persist the complete receipt as private application data when needed.
- `await voice.getJob(receipt)` validates a previously completed local receipt without spawning a process or making any network request. The caller owns storage, access control, idempotency key/payload binding and deduplication. There is no distributed cache or exactly-once guarantee. Lookup cannot recover lost output or unknown/pending receipts. Do not trust a receipt directly supplied by an untrusted user.

`voice.capabilities` exposes only transcribe/getJob. No chat/stream/synthesis. Default worker limits: 60 seconds audio (config 1–120), 2 threads (1–4), 30-second per-worker deadline (1–120,000 ms), 1 concurrent inference (1–2), no hidden queue, 1 MiB output cap, 64 KiB WAV metadata cap. Concurrency is per adapter instance in one process; apply overall admission control across clustered workers. The child process is killed on cancellation, timeout, shutdown or excessive output. Errors are bounded and sanitized: E_INVALID_INPUT, E_CONFIG_INVALID, E_PROVIDER_BUSY, E_TIMEOUT, E_ABORTED, E_PROVIDER_UNAVAILABLE and E_PROVIDER_RESPONSE. Busy means no work was queued. No automatic retry.

`npm test` runs fixture-worker contract and hook-entry tests. Fixtures are synthetic; they exercise actual process isolation, bytes on stdin, cancellation, timeout, failures, and receipt handling, not speech accuracy. The actual native Linux worker was also built and verified separately, as described below.

## Native smoke verification (December 2026)

The pinned native worker was built from the sparse upstream checkout with Rust 1.101.0 (offline Cargo build) and the exact verified English/VAD models. Tested on Linux x86-64, AMD EPYC 9V74, with two worker threads, through the pre-release hardened Sails AI hook/provider API and persisted receipt lookup. The native build has not yet been executed on macOS or other target platforms.

| Input | Audio seconds | Processing time including native launch/model load | Normalized word edits / reference words |
|---|---:|---:|---:|
| Synthetic English invoice phrase (Flite-generated) | 3.82 | 427 ms | 3/12 |
| AfroMathVoices AMV-000001 | 4.86 | 409 ms | 3/8 |
| AfroMathVoices AMV-000011 | 6.18 | 447 ms | 3/8 |
| AfroMathVoices AMV-000009 | 6.30 | 368 ms | 1/7 |
| AfroMathVoices AMV-000019 | 4.08 | 256 ms | 3/7 |
| Synthetic silence | 2.00 | 176 ms | 0/0 (empty output) |

All five speech examples returned nonempty text and word timestamps; silence returned empty text/words. The hook preserved provider aliases and JSON-roundtripped completed receipts without another worker. Native cancellation and subsequent recovery passed. A separate invocation of the worker on AMV-000009 measured 74,100 KiB peak RSS (~72.4 MiB) using Linux child resource accounting, and completed in 545 ms. These are single-run smoke measurements, not production performance bounds.

The four math clips are from Tosin Amuda and Chanice Wanjiku Irungu, *AfroMathVoices: African-Accented English Mathematical Speech*, version 0.1.0, [CC BY 4.0 dataset at revision 72489732ae58076b5f419b5f6b796c27a732be8f](https://huggingface.co/datasets/latentic/afromathvoices/tree/72489732ae58076b5f419b5f6b796c27a732be8f). They cover two matched prompts by both consenting speakers (one Nigerian English and one Kenyan English speaker). Source prompts: Korzh et al., *Speech-to-LaTeX: New Models and Datasets for Converting Spoken Equations and Sentences*, [arXiv:2508.03542](https://arxiv.org/abs/2508.03542), CC BY 4.0. The test converted the public Opus clips to mono 16 kHz PCM WAV using FFmpeg and removed all temporary speech audio afterward. No recordings are included in the package.

The edit metric lowercases and strips punctuation, compares words by Levenshtein distance, and does not normalize number spellings or mathematical notation. It is not a standardized ASR benchmark and may count formatting differences. The observed edits (10/30 across four math samples and 3/12 for one synthetic invoice sentence) underscore that a single pass is not reliable enough for automatic invoice creation. Do not infer population accuracy or commercial readiness from these few samples; require explicit transcript/editor review and a broader application-specific, consented evaluation.
