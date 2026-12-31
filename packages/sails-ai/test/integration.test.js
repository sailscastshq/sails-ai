const {test} = require('node:test')
const assert = require('node:assert/strict')
const {Sails} = require('sails')
const {createServer} = require('node:http')
const path = require('node:path')
const hook = require('..')
const provider = name => path.resolve(__dirname,'../../'+name)
const schema = {type:'object',properties:{amount:{type:'integer'}},required:['amount'],additionalProperties:false}
test('real Sails lift (no ORM) + real SDK HTTP and Ollama loopback contract',async t=>{
  const requests=[]
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    const body=JSON.parse(Buffer.concat(chunks).toString())
    // Only synthetic audio/text. Loopback never consumes hosted credits.
    requests.push({url:req.url,body})
    if(req.url==='/v1/chat/completions' && body.stream){
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      const chunk=(content,finish_reason)=>({id:'test',object:'chat.completion.chunk',created:1,model:'actual',choices:[{index:0,delta:{content},finish_reason}]})
      res.write('data: '+JSON.stringify(chunk('part',null))+'\n\n')
      res.write('data: '+JSON.stringify(chunk('', 'stop'))+'\n\n')
      res.end('data: [DONE]\n\n')
    } else if(req.url==='/v1/chat/completions'){
      res.writeHead(200,{'Content-Type':'application/json'})
      res.end(JSON.stringify({id:'test',object:'chat.completion',created:1,model:'actual',choices:[{index:0,message:{role:'assistant',content:'{"amount":1500}'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:4,total_tokens:6}}))
    }else if(req.url==='/api/chat'){
      res.writeHead(200,{'Content-Type':'application/json'})
      res.end(JSON.stringify({model:'actual-local',message:{role:'assistant',content:'{"amount":1500}'},done:true,done_reason:'stop',prompt_eval_count:2,eval_count:4}))
    }else{res.writeHead(404);res.end()}
  })
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.()}))
  const url='http://127.0.0.1:'+server.address().port
  const app=new Sails()
  await new Promise((resolve,reject)=>app.lift({appPath:path.resolve(__dirname,'..'),hooks:{ai:hook,orm:false,sockets:false,pubsub:false,grunt:false,views:false},port:0,explicitHost:'127.0.0.1',globals:false,log:{level:'silent'},ai:{
    provider:'cloud',providers:{
      cloud:{adapter:provider('openai'),model:'synthetic',apiKey:'test-only-not-real',baseURL:url+'/v1',modelFeatures:{synthetic:['structuredOutput']}},
      local:{adapter:provider('local'),model:'synthetic',baseUrl:url,modelFeatures:{synthetic:['structuredOutput']}}
    }
  }},err=>err?reject(err):resolve()))
  t.after(()=>new Promise((resolve,reject)=>app.lower(err=>err?reject(err):resolve())))
  assert.equal(app.ai.provider,'cloud')
  const cloud=await app.ai.chat({prompt:'Synthetic invoice',responseFormat:{type:'json_schema',schema}})
  const local=await app.ai.use('local')
  const alternative=await local.chat({prompt:'Synthetic invoice',responseFormat:{type:'json_schema',schema}})
  assert.deepEqual(cloud.structuredOutput,alternative.structuredOutput)
  assert.equal(cloud.actualModel,'actual');assert.equal(alternative.actualModel,'actual-local')
  assert.deepEqual(cloud.usage,alternative.usage)
  assert.deepEqual(requests[0].body.response_format.json_schema.schema,schema)
  assert.deepEqual(requests[1].body.format,schema)
  const parts=[]
  for await(const event of app.ai.stream('Synthetic stream'))parts.push(event)
  assert.equal(parts[0].text,'part');assert.equal(parts.at(-1).finishReason,'stop')
  assert.equal(parts.at(-1).done,true);assert.equal(parts.at(-1).provider,'cloud')
  assert.equal(requests.length,3)
})
