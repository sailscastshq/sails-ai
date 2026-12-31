const { test } = require('node:test')
const assert = require('node:assert/strict')
const hook = require('..')
const { validateAdapter } = require('../adapter')
const path = require('node:path')
async function load(providers, provider) {
  const sails = {config:{appPath:path.resolve(__dirname,'..'), ai:{providers,provider}}, log:{info(){}, verbose(){}, warn(){}}, after(events, run){run()} }
  const instance = hook(sails)
  instance.configure()
  await new Promise((resolve,reject) => instance.initialize(error => error ? reject(error) : resolve()))
  return {sails,instance}
}
const adapterPath = path.resolve(__dirname,'../../yarngpt')
const receipt = {job_id:'id_1',status:'queued'}
test('speech-only provider loads lazily; aliases bind serialized receipts; wrong provider rejected', async () => {
  let calls=0
  const config = {adapter:adapterPath,apiKey:'test-only',fetch:async () => {calls++;return new Response(JSON.stringify(receipt))}}
  const {sails,instance} = await load({first:config,second:config},'first')
  assert.equal(calls,0)
  assert.equal(sails.ai.capabilities.chat,false)
  assert.throws(()=>sails.ai.chat('hello'),{code:'E_CAPABILITY_UNSUPPORTED'})
  assert.throws(()=>sails.ai.stream('hello'),{code:'E_CAPABILITY_UNSUPPORTED'})
  const job = await sails.ai.transcribe({audio:new Uint8Array([1]),mimeType:'audio/wav',idempotencyKey:'test'})
  assert.equal(job.provider,'first')
  assert.throws(()=>sails.ai.getJob({...job,adapter:'forged'}),{code:'E_INVALID_INPUT'})
  assert.throws(()=>sails.ai.getJob({...job,operation:'other'}),{code:'E_INVALID_INPUT'})
  const second = await sails.ai.use('second')
  assert.throws(()=>second.getJob(job),{code:'E_INVALID_INPUT'})
  const polled = await sails.ai.getJob(JSON.parse(JSON.stringify(job)))
  assert.equal(polled.provider,'first')
  assert.equal(calls,2)
  await new Promise(resolve=>instance.teardown(resolve))
})
test('adapter validation keeps existing chat contract and rejects empty or incomplete adapters', () => {
  assert.doesNotThrow(()=>validateAdapter({initialize(){},chat(){}},'chat'))
  assert.doesNotThrow(()=>validateAdapter({initialize(){},transcribe(){},getJob(){}},'speech'))
  assert.throws(()=>validateAdapter({initialize(){}},'empty'))
  assert.throws(()=>validateAdapter({initialize(){},transcribe(){}},'incomplete'))
})
test('unconfigured methods fail closed for speech as well as chat', async () => {
  const {sails} = await load({},'none')
  assert.throws(()=>sails.ai.transcribe({}),/No providers/)
})

test('existing hook normalizes chat/stream, lazy loads providers and tears down', async () => {
  const fixture=path.resolve(__dirname,'fixture.cjs')
  const Fixture=require(fixture);Fixture.closed=0
  const {sails,instance}=await load({one:{adapter:fixture},two:{adapter:fixture}},'one')
  assert.equal(sails.ai.capabilities.chat,true)
  assert.equal((await sails.ai.chat({prompt:'hi',system:'be brief',model:'m',temperature:0.1})).content,'hi')
  const {signal,...normalized} = Fixture.lastInput
  assert.ok(signal instanceof AbortSignal)
  assert.deepEqual(normalized,{messages:[{role:'system',content:'be brief'},{role:'user',content:'hi'}],model:'m',temperature:0.1})
  const api=await sails.ai.use('two')
  const parts=[];for await(const part of api.stream('hello')) parts.push(part)
  assert.equal(parts[0].text,'hello')
  await assert.rejects(api.transcribe({}),{code:'E_CAPABILITY_UNSUPPORTED'})
  await new Promise((resolve,reject)=>instance.teardown(error=>error?reject(error):resolve()))
  assert.equal(Fixture.closed,2)
})

const fixture = path.resolve(__dirname,'fixture.cjs')
const Fixture = require(fixture)
const close = instance => new Promise((resolve,reject)=>instance.teardown(err=>err?reject(err):resolve()))
test('concurrent use initializes once, same handle; failure tears down and explicit retry works', async () => {
  let attempts = 0, release
  const gate = new Promise(resolve=>{release=resolve})
  const {sails,instance} = await load({one:{adapter:fixture},lazy:{adapter:fixture,initialize:async()=>{await gate; if (++attempts === 1) throw new Error('private')}}},'one')
  const requests = [sails.ai.use('lazy'),sails.ai.use('lazy'),sails.ai.use('lazy')]
  release()
  const failures = await Promise.allSettled(requests)
  assert.equal(attempts,1)
  assert.ok(failures.every(v=>v.status==='rejected' && v.reason.code==='E_INVALID_CONFIG' && !v.reason.message.includes('private')))
  const [a,b] = await Promise.all([sails.ai.use('lazy'),sails.ai.use('lazy')])
  assert.equal(a,b)
  assert.equal(attempts,2)
  assert.equal(a.provider,'lazy')
  assert.equal(a.adapter,fixture)
  assert.equal((await sails.ai.chat('still default')).provider,'one')
  await close(instance)
  await assert.rejects(sails.ai.use('lazy'),{code:'E_PROVIDER_UNAVAILABLE'})
})
test('structured output requires adapter/model opt-in; validates schema and result before exposing output', async () => {
  let body = '{"amount":123}', calls = 0
  const {sails,instance} = await load({one:{adapter:fixture,model:'m',modelFeatures:{m:['structuredOutput','tools']},chat:async()=>{calls++;return {role:'assistant',content:body,model:'m',actualModel:'m-actual',finishReason:'stop',usage:{inputTokens:2,outputTokens:3,totalTokens:5},toolCalls:[{id:'c',name:'noop',arguments:'{"x":1}'}]}}}},'one')
  const schema={type:'object',properties:{amount:{type:'integer'}},required:['amount'],additionalProperties:false}
  const format={type:'json_schema',schema}
  assert.deepEqual(sails.ai.features(),{tools:true,structuredOutput:true})
  assert.deepEqual(sails.ai.features('unknown'),{tools:false,structuredOutput:false})
  assert.throws(()=>sails.ai.chat({prompt:'extract',model:'unknown',responseFormat:format}),{code:'E_CAPABILITY_UNSUPPORTED'})
  assert.throws(()=>sails.ai.chat({prompt:'extract',responseFormat:{type:'json_schema',schema:{type:'not-a-type'}}}),{code:'E_INVALID_INPUT'})
  assert.throws(()=>sails.ai.chat({prompt:'extract',providerOptions:{model:'override'}}),{code:'E_INVALID_INPUT'})
  assert.throws(()=>sails.ai.stream({prompt:'extract',responseFormat:format}),{code:'E_CAPABILITY_UNSUPPORTED'})
  assert.equal(calls,0)
  const reply=await sails.ai.chat({prompt:'extract',responseFormat:format})
  assert.deepEqual(reply.structuredOutput,{amount:123})
  assert.equal(reply.provider,'one');assert.equal(reply.actualModel,'m-actual')
  assert.deepEqual(reply.toolCalls,[{id:'c',type:'function',name:'noop',arguments:{x:1}}])
  assert.deepEqual(reply.usage,{inputTokens:2,outputTokens:3,totalTokens:5})
  body='{"amount":"wrong"}';await assert.rejects(sails.ai.chat({prompt:'x',responseFormat:format}),{code:'E_PROVIDER_RESPONSE'})
  body='{"amount":';await assert.rejects(sails.ai.chat({prompt:'x',responseFormat:format}),{code:'E_PROVIDER_RESPONSE'})
  await close(instance)
})
test('abort and timeout bound even a noncooperative adapter with no automatic retry', async () => {
  let calls=0
  const {sails,instance}=await load({one:{adapter:fixture,chat:()=>{calls++;return new Promise(()=>{})}}},'one')
  const ac=new AbortController();ac.abort()
  await assert.rejects(sails.ai.chat({prompt:'first',signal:ac.signal}),{code:'E_ABORTED'})
  assert.equal(calls,0)
  await assert.rejects(sails.ai.chat({prompt:'second',timeoutMs:20}),{code:'E_TIMEOUT'})
  assert.equal(calls,1)
  const pending=sails.ai.chat({prompt:'third'})
  await new Promise(resolve=>setImmediate(resolve))
  await close(instance)
  await assert.rejects(pending,{code:'E_ABORTED'})
  assert.equal(calls,2)
})
test('generic stream rejects truncated, malformed, error and extra-after-terminal without emitting false terminal', async () => {
  for (const stream of [
    async function*(){ yield { text:'part',done:false } },
    async function*(){ yield { text:'part',done:false };yield {} },
    async function*(){ yield { text:'part',done:false };throw new Error('private raw provider content') },
    async function*(){ yield { text:'part',done:false };yield {text:'',done:true};yield {text:'extra',done:false} }
  ]) {
    const {sails,instance}=await load({one:{adapter:fixture,stream}},'one')
    const parts=[]
    await assert.rejects(async()=>{for await(const part of sails.ai.stream('x')) parts.push(part)}, /sails-ai:/)
    assert.equal(parts.some(p=>p.done),false)
    await close(instance)
  }
})
test('teardown races pending lazy initialization without leaking instance', async () => {
  let release
  const gate = new Promise(resolve=>{release=resolve})
  const {sails,instance}=await load({one:{adapter:fixture},lazy:{adapter:fixture,initialize:()=>gate}},'one')
  const prior=Fixture.closed || 0
  const attempted=sails.ai.use('lazy')
  const failure=assert.rejects(attempted,{code:'E_PROVIDER_UNAVAILABLE'})
  await new Promise(resolve=>setImmediate(resolve))
  const closing=close(instance)
  release()
  await failure
  await closing
  assert.equal(Fixture.closed,prior+2)
})

test('malformed accepted submission retains safe id/key as unknown, never retries', async () => {
  let calls=0
  const {sails,instance}=await load({one:{adapter:fixture,transcribe:async()=>{calls++;return {adapter:'speech-fixture',id:'job_1',operation:'transcribe',idempotencyKey:'same',status:'unexpected'}}}},'one')
  await assert.rejects(sails.ai.transcribe({idempotencyKey:'same'}),err=>err.code==='E_SUBMISSION_UNKNOWN' && err.outcomeUnknown &&
    err.receipt.adapter==='speech-fixture' && err.receipt.provider==='one' && err.receipt.id==='job_1' && err.receipt.idempotencyKey==='same' && err.receipt.status==='unknown')
  assert.equal(calls,1)
  await close(instance)
})
test('breaking a stream signals cancellation and closes iterator', async () => {
  let signal, closed=false
  const {sails,instance}=await load({one:{adapter:fixture,stream:async function* (input){signal=input.signal;try{yield {text:'part',done:false};yield {text:'',done:true}}finally{closed=true}}}},'one')
  for await (const part of sails.ai.stream('x')) {assert.equal(part.text,'part');break}
  await new Promise(resolve=>setImmediate(resolve))
  assert.ok(signal.aborted)
  assert.equal(closed,true)
  await close(instance)
})
