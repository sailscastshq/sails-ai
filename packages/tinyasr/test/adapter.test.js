const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const Adapter = require('..')
const hook = require('../../sails-ai')
const VERSION = 'tinyasr-worker/1 abi=10 runtime=c2e03f26442ab2e4b9e14c3919a85eede2f86d84'

function wav(samples = 1600) {
  const b = Buffer.alloc(44 + samples * 2)
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8)
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28)
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(samples * 2, 40)
  b.writeInt16LE(-123, 44)
  return b
}
const valid = { audio: wav(), mimeType: 'audio/wav', idempotencyKey: 'request-1', sourceLanguage: 'en' }
const sha = b => createHash('sha256').update(b).digest('hex')
async function fixture(t, mode = 'success', extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sails-tinyasr-fixture-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const modelPath = path.join(dir, 'sample.tzf'), vadPath = path.join(dir, 'vad.onnx')
  const workerPath = path.join(dir, 'worker')
  const model = Buffer.from('synthetic fixture, not a real model'), vad = Buffer.from('synthetic VAD')
  await fs.writeFile(modelPath, model); await fs.writeFile(vadPath, vad)
  await fs.writeFile(workerPath, '#!' + process.execPath + '\n' +
    'const mode = ' + JSON.stringify(mode) + '\n' +
    'const op = process.argv[2]\n' +
    'if(op==="--version"){process.stdout.write(mode==="version"?"no match":' + JSON.stringify(VERSION) + ');process.exit(0)}\n' +
    'if(op==="probe"){process.exit(mode==="probe"?3:0)}\n' +
    'const chunks=[];process.stdin.on("data",c=>chunks.push(c));process.stdin.on("end",()=>{\n' +
    '  const b=Buffer.concat(chunks);if(b.length<2 || b.readInt16LE(0)!==-123 || process.argv[5]!=="en")process.exit(2);\n' +
    '  if(mode==="timeout")return setTimeout(()=>{},10000);\n' +
    '  if(mode==="fail")process.exit(3);\n' +
    '  if(mode==="malformed")return process.stdout.write("[not json]");\n' +
    '  if(mode==="oversize")return process.stdout.write("x".repeat(1024*1024+1));\n' +
    '  if(mode==="silence")return;\n' +
    '  if(mode==="words")return process.stdout.write(JSON.stringify([{text:"Hello",start:0,end:.01},{text:",",start:.01,end:.02,join:true},{text:"world.",start:.02,end:.08}])+"\\n");\n' +
    '  process.stdout.write(JSON.stringify([{text:"Hello",start:0,end:.05}])+"\\n")\n' +
    '})\n', { mode: 0o700 })
  return {
    workerPath, modelPath, vadPath, modelSha256: sha(model), vadSha256: sha(vad),
    timeoutMs: 1500, ...extra
  }
}
async function adapter(t, mode, extra) {
  const config = await fixture(t, mode, extra)
  const instance = new Adapter()
  await instance.initialize(config)
  t.after(() => instance.teardown())
  return instance
}

test('bounded local receipt contains only real measured usage; getJob uses persisted receipt', async t => {
  const a = await adapter(t, 'words')
  const r = await a.transcribe(valid)
  assert.equal(r.status, 'completed')
  assert.equal(r.result.text, 'Hello, world.')
  assert.equal(r.usage.audioSeconds, 0.1)
  assert.equal(r.usage.creditsReserved, null)
  assert.equal(r.usage.creditsCharged, null)
  assert.ok(r.usage.processingMs >= 0)
  assert.equal(valid.audio.readInt16LE(44), -123) // caller buffer unchanged
  assert.deepEqual(await a.getJob(JSON.parse(JSON.stringify(r))), r)
  assert.notEqual((await a.transcribe(valid)).id, r.id) // not a fabricated idempotency guarantee
  await assert.rejects(a.getJob({ ...r, id: 'fake' }), { code: 'E_INVALID_INPUT' })
  await assert.rejects(a.getJob({ ...r, adapter: 'other' }), { code: 'E_INVALID_INPUT' })
  await assert.rejects(a.getJob({ ...r, operation: 'synthesize' }), { code: 'E_INVALID_INPUT' })
  await assert.rejects(a.getJob({ ...r, status: 'queued' }), { code: 'E_INVALID_INPUT' })
  await assert.rejects(a.getJob({ ...r, result: { ...r.result, text: 'changed' } }), { code: 'E_INVALID_INPUT' })
})
test('silence is empty completed output rather than fabricated transcription', async t => {
  const a = await adapter(t, 'silence')
  const r = await a.transcribe(valid)
  assert.deepEqual(r.result, { text: '', words: [] })
})
test('rejects malformed, unsupported, stereo, oversized, inconsistent WAV and language requests', async t => {
  const a = await adapter(t, 'success', { maxSeconds: 1 })
  for (const input of [
    { ...valid, audio: Buffer.from('bad') },
    { ...valid, mimeType: 'audio/ogg' },
    { ...valid, audio: wav(16001) },
    { ...valid, audio: valid.audio.subarray(0, valid.audio.length - 1) },
    { ...valid, audio: Object.assign(Buffer.from(valid.audio), {22: 2}) },
    { ...valid, audio: Object.assign(Buffer.from(valid.audio), {20: 3}) },
    { ...valid, sourceLanguage: 'yo' },
    { ...valid, language: 'fr' },
    { ...valid, targetLanguage: 'en' },
    { ...valid, idempotencyKey: null }
  ]) await assert.rejects(a.transcribe(input), { code: 'E_INVALID_INPUT' })
  assert.equal((await a.transcribe({ ...valid, language: 'en' })).result.text, 'Hello')
})
test('missing model, checksum mismatch and ABI mismatch fail during initialization', async t => {
  const config = await fixture(t)
  await assert.rejects(new Adapter().initialize({ ...config, modelPath: config.modelPath + '-missing' }), { code: 'E_CONFIG_INVALID' })
  await assert.rejects(new Adapter().initialize({ ...config, modelSha256: '0'.repeat(64) }), { code: 'E_CONFIG_INVALID' })
  await assert.rejects(new Adapter().initialize({ ...config, language: 'fr' }), { code: 'E_CONFIG_INVALID' })
  await assert.rejects(new Adapter().initialize(await fixture(t, 'version')), { code: 'E_CONFIG_INVALID' })
  await assert.rejects(new Adapter().initialize(await fixture(t, 'probe')), { code: 'E_PROVIDER_UNAVAILABLE' })
})
test('cancellation, busy and timeout never retry or leave a worker alive', async t => {
  const a = await adapter(t, 'timeout', { timeoutMs: 1500 })
  const pre = AbortSignal.abort()
  await assert.rejects(a.transcribe({ ...valid, signal: pre }), { code: 'E_ABORTED' })
  const c = new AbortController()
  const pending = a.transcribe({ ...valid, signal: c.signal })
  await assert.rejects(a.transcribe(valid), { code: 'E_PROVIDER_BUSY' })
  c.abort()
  await assert.rejects(pending, { code: 'E_ABORTED' })
  assert.equal(a.processes.size, 0)
  await assert.rejects(a.transcribe(valid), { code: 'E_TIMEOUT' })
  assert.equal(a.processes.size, 0)
  const next = a.transcribe(valid)
  await a.teardown()
  await assert.rejects(next, { code: 'E_ABORTED' })
  assert.equal(a.processes.size, 0)
})
test('malformed or overflowing worker output and exit errors are sanitized', async t => {
  for (const [mode, code] of [['malformed','E_PROVIDER_RESPONSE'], ['oversize','E_PROVIDER_RESPONSE'], ['fail','E_PROVIDER_UNAVAILABLE']]) {
    const a = await adapter(t, mode)
    await assert.rejects(a.transcribe(valid), { code })
    assert.equal(a.processes.size, 0)
  }
})
test('existing hook exposes speech only, preserves alias and rejects cross-provider receipts', async t => {
  const config = { adapter: path.resolve(__dirname, '..'), ...await fixture(t) }
  const sails = {
    config: { appPath:path.resolve(__dirname, '../..'), ai:{ providers: { localVoice: config, second: config }, provider:'localVoice' } },
    log:{ info(){}, verbose(){} }, after(events, cb){cb()}
  }
  const instance = hook(sails)
  instance.configure()
  await new Promise((resolve,reject)=>instance.initialize(error=>error?reject(error):resolve()))
  t.after(() => new Promise((resolve,reject)=>instance.teardown(error=>error?reject(error):resolve())))
  assert.deepEqual(sails.ai.capabilities, { chat:false, stream:false, transcribe:true, synthesize:false, getJob:true })
  const r = await sails.ai.transcribe(valid)
  assert.equal(r.provider,'localVoice')
  assert.equal(r.result.text,'Hello')
  assert.deepEqual(await sails.ai.getJob(JSON.parse(JSON.stringify(r))),r)
  const second = await sails.ai.use('second')
  assert.throws(() => second.getJob(r), { code: 'E_INVALID_INPUT' })
})


test('hardened hook preserves bounded busy error and cancellation, no implicit fallback', async t => {
  const config = { adapter:path.resolve(__dirname,'..'), ...await fixture(t,'timeout') }
  const sails = {
    config:{appPath:path.resolve(__dirname,'../..'),ai:{providers:{localVoice:config},provider:'localVoice'}},
    log:{info(){},verbose(){},warn(){}}
  }
  const instance=hook(sails)
  instance.configure()
  await new Promise((resolve,reject)=>instance.initialize(err=>err?reject(err):resolve()))
  t.after(()=>new Promise((resolve,reject)=>instance.teardown(err=>err?reject(err):resolve())))
  const c=new AbortController()
  const pending=sails.ai.transcribe({...valid,signal:c.signal})
  const cancelled=assert.rejects(pending,{code:'E_ABORTED'})
  await assert.rejects(sails.ai.transcribe(valid),{code:'E_PROVIDER_BUSY'})
  c.abort()
  await cancelled
})
