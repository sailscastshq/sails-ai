const {test} = require('node:test')
const assert = require('node:assert/strict')
const Adapter = require('..')
const messages=[{role:'user',content:'hello'}]
async function make(fetch) {
 const adapter=new Adapter(); await adapter.initialize({model:'local-model',fetch,log:{info(){},warn(){}}});return adapter
}
test('Ollama preserves options, normalized metadata and schema native format',async()=>{
 const requests=[]
 const adapter=await make(async(url,options)=>{requests.push({url,options});return new Response(JSON.stringify({model:'actual',message:{content:'{"amount":123}',tool_calls:[{function:{name:'extract',arguments:{amount:123}}}]},done:true,done_reason:'stop',prompt_eval_count:2,eval_count:3}))})
 const schema={type:'object'}
 const reply=await adapter.chat({messages,think:false,temperature:0.1,responseFormat:{type:'json_schema',schema}})
 assert.equal(reply.content,'{"amount":123}');assert.equal(reply.actualModel,'actual')
 assert.deepEqual(reply.toolCalls,[{id:null,type:'function',name:'extract',arguments:{amount:123}}])
 assert.deepEqual(reply.usage,{inputTokens:2,outputTokens:3,totalTokens:5})
 const body=JSON.parse(requests[0].options.body)
 assert.equal(body.think,false);assert.deepEqual(body.options,{temperature:0.1});assert.deepEqual(body.format,schema)
 assert.ok(requests[0].options.signal instanceof AbortSignal)
})
test('Ollama strict NDJSON handles arbitrary boundaries, multibyte text and no final newline',async()=>{
 const bytes=new TextEncoder().encode(JSON.stringify({message:{content:'Héllo'},done:false})+'\n'+JSON.stringify({done:true,done_reason:'stop',prompt_eval_count:1,eval_count:2}))
 const adapter=await make(async()=>new Response(new ReadableStream({start(ctl){for(const b of bytes) ctl.enqueue(Uint8Array.of(b));ctl.close()}})))
 const parts=[];for await(const part of adapter.stream({messages})) parts.push(part)
 assert.equal(parts[0].text,'Héllo');assert.equal(parts.at(-1).done,true)
 assert.deepEqual(parts.at(-1).usage,{inputTokens:1,outputTokens:2,totalTokens:3})
})
test('Ollama rejects malformed, truncated, error and trailing NDJSON without a terminal success', async()=>{
 const part=JSON.stringify({message:{content:'part'},done:false})
 for(const body of [part+'\nnot json\n'+JSON.stringify({done:true}),part,part+'\n{"error":"private"}',part+'\n{"done":true}\n{"done":false}']){
  const adapter=await make(async()=>new Response(body))
  const parts=[];await assert.rejects(async()=>{for await(const event of adapter.stream({messages}))parts.push(event)},{code:'E_PROVIDER_RESPONSE'})
  assert.equal(parts.some(p=>p.done),false)
 }
})
test('Ollama errors do not expose provider raw bodies or retry',async()=>{
 let calls=0
 const adapter=await make(async()=>{calls++;return new Response('private body',{status:404})})
 await assert.rejects(adapter.chat({messages,model:'missing'}),err=>err.code==='E_MODEL_NOT_FOUND'&&!err.message.includes('private'))
 assert.equal(calls,1)
})
