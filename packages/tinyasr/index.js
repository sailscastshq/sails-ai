const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { TextDecoder } = require('node:util')

const RUNTIME = 'c2e03f26442ab2e4b9e14c3919a85eede2f86d84'
const VERSION_LINE = 'tinyasr-worker/1 abi=10 runtime=' + RUNTIME
const MODEL_SHA = '78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69'
const VAD_SHA = 'f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31'
const MAX_SECONDS = 120
const MAX_OUTPUT = 1024 * 1024
const MAX_METADATA = 64 * 1024

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}
function check(ok, message, code = 'E_INVALID_INPUT') {
  if (!ok) throw fail(code, message)
}
function integer(value, min, max, name) {
  check(Number.isInteger(value) && value >= min && value <= max,
    name + ' must be an integer between ' + min + ' and ' + max + '.', 'E_CONFIG_INVALID')
  return value
}
function jobKey(key) {
  check(typeof key === 'string' && /^[\x21-\x39\x3b-\x7e]{1,64}$/.test(key),
    'idempotencyKey must be 1–64 visible characters without a colon.')
}
function validateSignal(signal) {
  check(signal === undefined || (signal && typeof signal.aborted === 'boolean' &&
    typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function'),
    'signal must be an AbortSignal.')
}
function audioData(audio, mimeType, maxSeconds) {
  check(mimeType === 'audio/wav', 'TinyASR requires audio/wav.')
  check(audio instanceof Uint8Array && audio.byteLength >= 44 &&
    audio.byteLength <= maxSeconds * 32000 + MAX_METADATA, 'Invalid WAV size.')
  const bytes = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  check(bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE' &&
    bytes.readUInt32LE(4) === bytes.length - 8, 'Invalid RIFF/WAVE header.')
  let cursor = 12, count = 0, format = false, data = null
  while (cursor < bytes.length) {
    check(++count <= 32 && cursor + 8 <= bytes.length, 'Invalid WAV chunk header.')
    const type = bytes.toString('ascii', cursor, cursor + 4)
    const size = bytes.readUInt32LE(cursor + 4)
    const start = cursor + 8, end = start + size
    const next = end + (size & 1)
    check(next <= bytes.length, 'Truncated WAV chunk.')
    if (type === 'fmt ') {
      check(!format && !data && size >= 16, 'Invalid WAV format chunk.')
      check(bytes.readUInt16LE(start) === 1 &&
        bytes.readUInt16LE(start + 2) === 1 && bytes.readUInt32LE(start + 4) === 16000 &&
        bytes.readUInt32LE(start + 8) === 32000 && bytes.readUInt16LE(start + 12) === 2 &&
        bytes.readUInt16LE(start + 14) === 16, 'WAV must be mono 16 kHz signed 16-bit PCM.')
      format = true
    } else if (type === 'data') {
      check(format && !data && size > 0 && size % 2 === 0 && size <= maxSeconds * 32000,
        'Invalid WAV audio data or duration.')
      data = Buffer.from(bytes.subarray(start, end))
    }
    cursor = next
  }
  check(format && data && bytes.length - data.length <= MAX_METADATA, 'Invalid WAV or excessive metadata.')
  return data
}

async function verifyFile(file, expected, maxBytes, label) {
  check(typeof file === 'string' && path.isAbsolute(file), label + ' must be an absolute file path.', 'E_CONFIG_INVALID')
  check(typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected), label + ' SHA-256 must be explicit.', 'E_CONFIG_INVALID')
  try {
    const stats = await fs.promises.stat(file)
    check(stats.isFile() && stats.size > 0 && stats.size <= maxBytes, label + ' is missing or has invalid size.', 'E_CONFIG_INVALID')
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of fs.createReadStream(file)) {
      bytes += chunk.length
      check(bytes <= maxBytes, label + ' exceeds size limit.', 'E_CONFIG_INVALID')
      hash.update(chunk)
    }
    check(hash.digest('hex') === expected, label + ' SHA-256 does not match.', 'E_CONFIG_INVALID')
  } catch (error) {
    if (error.code === 'E_CONFIG_INVALID') throw error
    throw fail('E_CONFIG_INVALID', label + ' could not be read.')
  }
}

function parseWords(output, duration) {
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(output)
    const lines = decoded.split('\n').filter(line => line.trim())
    const words = []
    for (const line of lines) {
      const piece = JSON.parse(line)
      check(Array.isArray(piece), 'Invalid native response.')
      for (const word of piece) {
        check(word && typeof word.text === 'string' && word.text.length <= 2048 &&
          Number.isFinite(word.start) && Number.isFinite(word.end) &&
          word.start >= 0 && word.end >= word.start && word.end <= duration + 2 &&
          (word.join === undefined || typeof word.join === 'boolean'), 'Invalid native word.')
        words.push({ text: word.text, start: word.start, end: word.end, ...(word.join ? { join: true } : {}) })
        check(words.length <= 20000, 'Too many words.')
      }
    }
    // Empty stdout is valid for silence. Each piece is a JSON array; never infer words.
    const text = words.map((word, i) => (i && !word.join ? ' ' : '') + word.text).join('').trim()
    return { text, words }
  } catch {
    throw fail('E_PROVIDER_RESPONSE', 'TinyASR worker returned malformed output.')
  }
}

class TinyASRAdapter {
  constructor() {
    this.identity = 'tinyasr'
    this.processes = new Set()
    this.active = 0
    this.ready = false
    this.closing = false
  }
  async initialize(config) {
    check(!this.ready && !this.closing, 'TinyASR adapter is already initialized or closed.', 'E_CONFIG_INVALID')
    this.workerPath = config.workerPath
    this.modelPath = config.modelPath
    this.vadPath = config.vadPath
    this.language = config.language ?? 'en'
    check(this.language === 'en', 'TinyASR initial adapter supports the verified English model only.', 'E_CONFIG_INVALID')
    this.threads = integer(config.threads ?? 2, 1, 4, 'threads')
    this.timeoutMs = integer(config.timeoutMs ?? 30000, 1, 120000, 'timeoutMs')
    this.maxSeconds = integer(config.maxSeconds ?? 60, 1, MAX_SECONDS, 'maxSeconds')
    this.maxConcurrent = integer(config.maxConcurrent ?? 1, 1, 2, 'maxConcurrent')
    check(typeof this.workerPath === 'string' && path.isAbsolute(this.workerPath),
      'workerPath must be an absolute path to the native worker.', 'E_CONFIG_INVALID')
    try {
      const workerStat = await fs.promises.stat(this.workerPath)
      check(workerStat.isFile(), 'TinyASR worker must be a file.', 'E_CONFIG_INVALID')
      await fs.promises.access(this.workerPath, fs.constants.X_OK)
    } catch { throw fail('E_CONFIG_INVALID', 'TinyASR native worker is missing or not executable.') }
    await Promise.all([
      verifyFile(this.modelPath, config.modelSha256 ?? MODEL_SHA, 128 * 1024 * 1024, 'ASR model'),
      verifyFile(this.vadPath, config.vadSha256 ?? VAD_SHA, 16 * 1024 * 1024, 'VAD model')
    ])
    const version = await this.run(['--version'], Buffer.alloc(0))
    check(version.output.toString('utf8').trim() === VERSION_LINE, 'TinyASR worker runtime version mismatch.', 'E_CONFIG_INVALID')
    // Load real model and validate selected language before advertising availability.
    await this.run(['probe', ...this.nativeArgs()], Buffer.alloc(0))
    this.ready = true
  }
  nativeArgs() {
    return [this.modelPath, this.vadPath, this.language, String(this.threads)]
  }
  run(args, bytes, signal) {
    if (this.closing || signal?.aborted) return Promise.reject(fail('E_ABORTED', 'TinyASR operation cancelled.'))
    const started = performance.now()
    return new Promise((resolve, reject) => {
      let child
      try {
        // An operator-provisioned executable and verified local files only. No shell, inherited secrets or network request.
        child = spawn(this.workerPath, args, { stdio: ['pipe', 'pipe', 'ignore'], env: {}, windowsHide: true })
      } catch { reject(fail('E_PROVIDER_UNAVAILABLE', 'TinyASR worker failed to start.')); return }
      const entry = { child, stop: null, done: null }
      this.processes.add(entry)
      let chunks = [], size = 0, failure = null
      let finish
      entry.done = new Promise(r => { finish = r })
      const stop = (error) => {
        if (!failure) failure = error
        child.kill('SIGKILL')
      }
      entry.stop = stop
      const abort = () => stop(fail('E_ABORTED', 'TinyASR operation cancelled.'))
      const timer = setTimeout(() => stop(fail('E_TIMEOUT', 'TinyASR worker timed out.')), this.timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout.on('data', chunk => {
        if (failure) return
        size += chunk.length
        if (size > MAX_OUTPUT) stop(fail('E_PROVIDER_RESPONSE', 'TinyASR worker output limit exceeded.'))
        else chunks.push(chunk)
      })
      child.stdout.on('error', () => stop(fail('E_PROVIDER_UNAVAILABLE', 'TinyASR worker output failed.')))
      child.stdin.on('error', () => {}) // e.g. EPIPE after kill; close settles operation
      child.on('error', () => {
        if (!failure) failure = fail('E_PROVIDER_UNAVAILABLE', 'TinyASR worker failed to start.')
      })
      child.once('close', code => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        this.processes.delete(entry)
        finish()
        if (failure) reject(failure)
        else if (code !== 0) reject(fail('E_PROVIDER_UNAVAILABLE', 'TinyASR worker did not complete. Check local model and executable configuration.'))
        else resolve({ output: Buffer.concat(chunks, size), processingMs: Math.round(performance.now() - started) })
        chunks = []
      })
      if (signal?.aborted || this.closing) abort()
      else child.stdin.end(bytes)
    })
  }
  async transcribe(input = {}) {
    check(this.ready && !this.closing, 'TinyASR adapter is not initialized.', 'E_PROVIDER_UNAVAILABLE')
    check(input && typeof input === 'object', 'Transcription input must be an object.')
    const { audio, mimeType, filename, idempotencyKey, signal, sourceLanguage, language } = input
    jobKey(idempotencyKey)
    validateSignal(signal)
    check((sourceLanguage === undefined || sourceLanguage === this.language) &&
      (language === undefined || language === this.language), 'TinyASR adapter supports English (en) only.')
    check(!('targetLanguage' in input), 'Translation is not supported.')
    check(filename === undefined || (typeof filename === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(filename)), 'Invalid filename.')
    if (signal?.aborted) throw fail('E_ABORTED', 'TinyASR operation cancelled.')
    check(this.active < this.maxConcurrent, 'TinyASR local workers are busy. No work was queued.', 'E_PROVIDER_BUSY')
    const data = audioData(audio, mimeType, this.maxSeconds)
    const duration = data.length / 32000
    this.active++
    try {
      const { output, processingMs } = await this.run(['transcribe', ...this.nativeArgs()], data, signal)
      const result = parseWords(output, duration)
      return {
        adapter: 'tinyasr', provider: 'tinyasr', operation: 'transcribe', id: randomUUID(),
        idempotencyKey, status: 'completed',
        usage: { creditsReserved: null, creditsCharged: null, audioSeconds: duration, processingMs },
        result, error: null, warnings: []
      }
    } finally {
      data.fill(0)
      this.active--
    }
  }
  async getJob(receipt = {}, options = {}) {
    validateSignal(options.signal)
    if (options.signal?.aborted) throw fail('E_ABORTED', 'TinyASR job lookup cancelled.')
    check(receipt && receipt.adapter === 'tinyasr' && receipt.operation === 'transcribe' &&
      typeof receipt.provider === 'string' && receipt.provider.length > 0 &&
      receipt.status === 'completed' && typeof receipt.id === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(receipt.id),
      'Expected an application-persisted, completed TinyASR transcription receipt.')
    jobKey(receipt.idempotencyKey)
    const { usage, result } = receipt
    check(usage && usage.creditsReserved === null && usage.creditsCharged === null &&
      Number.isFinite(usage.audioSeconds) && usage.audioSeconds > 0 && usage.audioSeconds <= MAX_SECONDS &&
      Number.isFinite(usage.processingMs) && usage.processingMs >= 0 &&
      result && typeof result.text === 'string' && result.text.length <= MAX_OUTPUT &&
      Array.isArray(result.words) && result.words.length <= 20000 && receipt.error === null &&
      Array.isArray(receipt.warnings) && receipt.warnings.length === 0, 'Malformed completed TinyASR receipt.')
    // No server-side job exists. Validate application-owned content; never resubmit or spawn a worker.
    let wordBytes = 0
    const safeWords = result.words.map(word => {
      check(word && typeof word.text === 'string' && word.text.length <= 2048 &&
        Number.isFinite(word.start) && Number.isFinite(word.end) &&
        (word.join === undefined || typeof word.join === 'boolean'), 'Malformed completed TinyASR receipt.')
      wordBytes += Buffer.byteLength(word.text)
      check(wordBytes <= MAX_OUTPUT, 'Malformed completed TinyASR receipt.')
      return { text: word.text, start: word.start, end: word.end, ...(word.join ? { join: true } : {}) }
    })
    const encoded = Buffer.from(JSON.stringify(safeWords))
    check(encoded.length <= MAX_OUTPUT, 'Malformed completed TinyASR receipt.')
    let validated
    try { validated = parseWords(encoded, usage.audioSeconds) } catch {
      throw fail('E_INVALID_INPUT', 'Malformed completed TinyASR receipt.')
    }
    check(validated.text === result.text, 'Malformed completed TinyASR receipt.')
    return { ...receipt, result: validated }
  }
  async teardown() {
    this.closing = true
    this.ready = false
    const active = [...this.processes]
    for (const entry of active) entry.stop(fail('E_ABORTED', 'TinyASR adapter stopping.'))
    await Promise.all(active.map(entry => entry.done))
  }
}
module.exports = TinyASRAdapter
