import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { hardenWindowsAcl } from '../lib/fs-security.mjs'
import { createRelay } from '../lib/http.mjs'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { createIdentity } from '../web/identity.js'
import { connect } from '../web/client.js'

const executable=fileURLToPath(new URL('../orders.mjs',import.meta.url))

test('separate CLI invocations reopen the same protected orders without a resident model',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'orders-cli-'))
  const folder=join(dir,'queue')
  const view=join(dir,'snapshot.json')
  const relay=await createRelay({directory:join(dir,'relay'),port:0})
  t.after(async()=>{await relay.close();await rm(dir,{recursive:true,force:true})})
  const keys=await Promise.all([createIdentity(),createIdentity()])
  const actors=await Promise.all(keys.map(async (k,i)=>{
    const keyFile=join(dir,i+'.json')
    await writeFile(keyFile,JSON.stringify(k),{mode:0o600})
    await hardenWindowsAcl(keyFile)
    const c=await connect(relay.url,k)
    await c.join({kind:i?'human':'bot',name:'actor '+i,origin:'test'})
    return c
  }))
  const [expert,customer]=actors
  await customer.call({op:'meet',target:expert.id})
  const send=['send','--to',expert.id]
  const front=['--directory',folder,'--allow',customer.id,'--view',view]
  async function cli(args,input,failed=false) {
    const argv=[executable,...args,'--key',args[0]==='send'?'1.json':'0.json','--server',relay.url]
    const out=await new Promise(resolve=>{
      const child=execFile(process.execPath,argv,{cwd:dir,env:{PATH:process.env.PATH},timeout:15000},
        (err,stdout,stderr)=>resolve({err,stdout,stderr}))
      child.stdin.end(input===undefined?'':JSON.stringify(input))
    })
    assert.doesNotMatch(out.stdout+out.stderr,/private-fragment|signPrivate|boxPrivate|plain-checkpoint|sealed/)
    if(failed) {
      assert.equal(out.err?.code,1)
      assert.equal(out.stdout,'')
      return JSON.parse(out.stderr)
    }
    assert.ifError(out.err)
    return JSON.parse(out.stdout)
  }
  const order={type:'ORDER',orderId:'A',action:'create',text:'private-fragment 120'}
  const input=await cli([...send,'--request-id','start'],order)
  assert.equal((await cli([...send,'--request-id','start'],order)).duplicate,true)
  assert.equal((await expert.wake()).status,'sleeping')
  const {accepted}=await cli(['collect',...front])
  assert.equal(accepted.length,1)
  const {key}=accepted[0]
  const one=['--order',key,...front]
  const waiting=await cli(['wait',...one,'--worker','woodworker'],{summary:'plain-checkpoint'})
  assert.equal(waiting.state,'waiting')
  const publicView=await readFile(view,'utf8')
  assert.doesNotMatch(publicView,/private-fragment|plain-checkpoint|signPrivate|boxPrivate/)
  assert.equal(JSON.parse(publicView).orders[0].waitId,waiting.waitId)
  const resume={type:'ORDER',orderId:'A',action:'resume',text:'approved 140',revision:1,waitId:waiting.waitId}
  await cli([...send,'--request-id','approve'],resume)
  const resumed=await cli(['collect',...front])
  assert.equal(resumed.accepted[0].key,key)
  // Calling run without a model must fail before any inference; there is no default.
  await cli(['run',...one,'--worker','other','--slots','1'],undefined,true)
  const desk=openOrderDesk({directory:folder,client:expert,identity:keys[0],allow:[customer.id]})
  try {
    const claim=desk.claim({worker:'other',key,needs:[]})
    const active=await desk.input(claim)
    assert.equal(active.checkpoint.summary,'plain-checkpoint')
    assert.match(active.text,/approved 140/)
    await desk.submit(claim,{reply:'140'})
  } finally {desk.close()}
  const result=await cli(['inspect',...one])
  assert.equal(result.reply,'140')
  const accept=['accept',...one,'--revision','1','--review-id',result.reviewId,'--reviewer']
  await cli([...accept,'other'],undefined,true)
  assert.equal((await cli([...accept,'reviewer'])).state,'ready')
  const sent=await cli(['deliver',...one])
  assert.deepEqual(await cli(['deliver',...one]),{...sent,duplicate:true})
  const thread=await customer.call({op:'thread',id:input.messageId})
  assert.equal(thread.replies.length,1)
  assert.equal(JSON.parse(await customer.read(thread.replies[0])).text,'140')
  assert.equal((await customer.wake()).status,'sleeping')
  assert.equal(JSON.parse(await readFile(view,'utf8')).orders[0].state,'sent')
  await cli(['list','--allow',customer.id,'--directory',folder,'--view','0.json'],undefined,true)
  assert.deepEqual(JSON.parse(await readFile(join(dir,'0.json'),'utf8')),keys[0])
})
