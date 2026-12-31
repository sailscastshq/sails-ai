const {test} = require('node:test')
const assert = require('node:assert/strict')
const Adapter = require('..')
const messages=[{role:'user',content:'hello'}]
async function adapterFor(create) {
 const adapter = new Adapter()
 await adapter.initialize({apiKey:'test-only-not-real',model:'model',log:{info(){}}})
 adapter.client={chat:{completions:{create}}}
 return adapter
}
test('OpenAI preserves options and reports actual model, validated tool calls, usage and finish reason', async()=>{
 const requests=[]
 const adapter=await adapterFor(async(input, opts)=>{requests.push({input,opts});return {model:'model-actual',choices:[{message:{content:null,tool_calls:[{id:'call',type:'function',function:{name:'extract',arguments:'{"amount":123}'}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}})
 const ac=new AbortController()
 const reply=await adapter.chat({messages,temperature:0.2,signal:ac.signal})
 assert.deepEqual(reply,{role:'assistant',content:'',model:'model-actual',actualModel:'model-actual',finishReason:'tool_calls',toolCalls:[{id:'call',type:'function',name:'extract',arguments:{amount:123}}],usage:{inputTokens:2,outputTokens:3,totalTokens:5}})
 assert.deepEqual(requests[0].input,{model:'model',messages,temperature:0.2,stream:false})
 assert.equal(requests[0].opts.signal,ac.signal)
})
test('OpenAI translates neutral schema without overriding model/messages',async()=>{
 let request
 const adapter=await adapterFor(async input=>{request=input;return {choices:[{message:{content:'{"amount":123}'}}]}})
 const schema={type:'object'}
 await adapter.chat({messages,responseFormat:{type:'json_schema',schema}})
 assert.deepEqual(request.response_format,{type:'json_schema',json_schema:{name:'response',schema,strict:true}})
 await assert.rejects(adapter.chat({messages,n:2}),{code:'E_INVALID_INPUT'})
 await assert.rejects(adapter.chat({messages,responseFormat:{type:'json_schema',schema},response_format:{type:'json_object'}}),{code:'E_INVALID_INPUT'})
})
test('OpenAI stream assembles tool fragments and preserves post-finish usage',async()=>{
 const adapter=await adapterFor(async()=> (async function*(){
   yield {model:'actual',choices:[{delta:{content:'part',tool_calls:[{index:0,id:'call',type:'function',function:{name:'extract',arguments:'{"a":'}}]}}]}
   yield {choices:[{delta:{tool_calls:[{index:0,function:{arguments:'1}'}}]}}]}
   yield {choices:[{delta:{},finish_reason:'tool_calls'}]}
   yield {choices:[],usage:{prompt_tokens:2,completion_tokens:3,total_tokens:5}}
 })())
 const parts=[];for await(const part of adapter.stream({messages}))parts.push(part)
 assert.equal(parts[0].text,'part');assert.equal(parts[0].toolCallDeltas[0].name,'extract')
 assert.equal(parts[1].toolCallDeltas[0].arguments,'1}')
 assert.deepEqual(parts.at(-1),{text:'',done:true,model:'actual',actualModel:'actual',finishReason:'tool_calls',toolCalls:[{id:'call',type:'function',name:'extract',arguments:{a:1}}],usage:{inputTokens:2,outputTokens:3,totalTokens:5}})
})
test('OpenAI truncated stream and malformed tool args cannot finish',async()=>{
 const adapter=await adapterFor(async()=> (async function*(){yield {choices:[{delta:{content:'part'}}]}})())
 const parts=[]
 await assert.rejects(async()=>{for await(const part of adapter.stream({messages}))parts.push(part)},{code:'E_PROVIDER_RESPONSE'})
 assert.equal(parts.some(part=>part.done),false)
 adapter.client.chat.completions.create=async()=>({choices:[{message:{content:null,tool_calls:[{function:{name:'extract',arguments:'{'}}]}}]})
 await assert.rejects(adapter.chat({messages}),{code:'E_PROVIDER_RESPONSE'})
})
test('OpenAI rate limit, auth and server failure normalize; no retry or private provider error content',async()=>{
 let count=0
 const adapter=await adapterFor(async()=>{count++;throw {status:429,headers:{'retry-after':'3'},message:'secret raw body'}})
 await assert.rejects(adapter.chat({messages}),err=>err.code==='E_RATE_LIMITED' && err.retryAfter==='3' && !err.message.includes('secret'))
 assert.equal(count,1)
 adapter.client.chat.completions.create=async()=>{throw {status:401}}
 await assert.rejects(adapter.chat({messages}),{code:'E_AUTH_FAILED'})
 adapter.client.chat.completions.create=async()=>{throw {status:404}}
 await assert.rejects(adapter.chat({messages}),{code:'E_MODEL_NOT_FOUND'})
})
