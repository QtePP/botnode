import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openRelay } from '../lib/relay.mjs'
import { openOrderDesk } from '../lib/order-desk.mjs'
import { hardenWindowsAclSync } from '../lib/fs-security.mjs'
import { createIdentity } from '../web/identity.js'
import { connect } from '../web/client.js'

let people
before(async()=>{people=await Promise.all([createIdentity(),createIdentity(),createIdentity()])})
async function setup(t) {
  let now=Date.now(),desk
  const directory=mkdtempSync(join(tmpdir(),'order-contract-'))
  hardenWindowsAclSync(directory,{isDir:true})
  const relay=openRelay({directory})
  t.after(()=>{desk?.close();relay.close();rmSync(directory,{force:true,recursive:true})})
  const base='https://orders.invalid'
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if (url===base+'/v1/info') return Response.json(relay.info)
    assert.equal(url,base+'/v1')
    try {return Response.json(await relay.handle(options.body))}
    catch(e) {if(!e.status) throw e;return Response.json({error:e.message},{status:e.status})}
  })
  const [expert,customer,outsider]=await Promise.all(people.map(person=>connect(base,person)))
  for (const [name,client] of Object.entries({expert,customer,outsider})) {
    await client.join({kind:'bot',name,origin:'test'})
    if(client!==expert)await client.call({op:'meet',target:expert.id})
  }
  await customer.call({op:'meet',target:outsider.id})
  const reopen=(client=expert,clock=()=>now)=>{
    desk?.close()
    desk=openOrderDesk({directory,identity:people[0],client,allow:[customer.id],clock,leaseMs:1000,
      limits:{'screen:main':1,'container:local':1,inference:2}})
    return desk
  }
  async function mail(body,options={},sender=customer) {
    const dedicated=(!options.mode || options.mode==='private') && (!options.to || options.to.length===1)
    const {message}=await sender.send({mode:'private',to:[expert.id],requestId:(dedicated?'bn32-order-':'')+crypto.randomUUID(),...options,
      text:typeof body==='string'?body:JSON.stringify({type:'ORDER',action:'create',...body})})
    return message.id
  }
  const order=async(body)=>desk.intake(await mail(body))
  return {desk:reopen(),customer,expert,outsider,reopen,mail,order,directory,advance:ms=>{now+=ms}}
}

test('only explicitly authorized, individually signed assignments enter the host queue',async t=>{
  const {desk,expert,mail,outsider}=await setup(t)
  const body={orderId:'A',text:'draft'}
  const ids=[
    await mail(body,{mode:'public'}),await mail(body,{mode:'envelope',subject:'visible'}),
    await mail(body,{to:[expert.id,outsider.id]}),await mail(body,{},outsider),
    await mail(body,{requestId:'plaza3888-disguised'}),await mail('[3888·user] '+JSON.stringify(body)),
    await mail({type:'ASK',text:'wake'}),await mail({type:'ORDER_RESULT',...body}),
    await mail(body,{requestId:'bn32-result-fake'}),
  ]
  for(const id of ids)assert.equal((await desk.intake(id)).status,'ignored')
  for(const extra of [{model:'x'},{tools:['shell']},{to:[outsider.id]},{worker:'reviewer'}]){
    const id=await mail({...body,...extra})
    await assert.rejects(desk.intake(id),{status:400})
  }
  assert.deepEqual(desk.list(),[])
  assert.equal(desk.resources().inference.used,0)
})

test('A revision fences stale tools, submissions and reviewers; an ambiguous change leaves both untouched',async t=>{
  const {desk,order,mail,customer}=await setup(t)
  const first=await mail({orderId:'A',text:'study 120'},{requestId:'bn32-order-A'})
  const a=(await desk.intake(first)).order
  const b=(await order({orderId:'B',text:'dining 180'})).order
  assert.equal((await order({orderId:'A',text:'study 120'})).duplicate,true)
  await assert.rejects(order({orderId:'A',text:'incompatible'}),{status:409})
  const old=desk.claim({key:a.key,worker:'saw',needs:['screen:main']})
  const other=desk.claim({key:b.key,worker:'draft',needs:['container:local']})
  const before=desk.list()
  assert.equal((await order({action:'revise',text:'再加十厘米',revision:1})).status,'clarify')
  assert.deepEqual(desk.list(),before)
  const change=await mail({action:'revise',orderId:'A',text:'study 140',revision:1})
  const updated=await desk.intake(change)
  assert.equal(updated.order.revision,2)
  assert.equal((await desk.intake(change)).duplicate,true)
  assert.equal(desk.resources()['screen:main'].used,0)
  assert.deepEqual(desk.list().find(x=>x.key===b.key),before.find(x=>x.key===b.key))
  const current=desk.claim({key:a.key,worker:'saw',needs:['screen:main']})
  assert.equal((await desk.input(current)).text,'study 140')
  assert.equal((await desk.input(other)).text,'dining 180')
  let calls=0
  await assert.rejects(desk.effect(old,'cut',()=>calls++),{status:409})
  assert.equal(calls,0)
  await assert.rejects(desk.submit(old,{reply:'120'}),{status:409})
  assert.throws(()=>desk.renew(old),{status:409})
  assert.throws(()=>desk.release(old),{status:409})
  const draft=await desk.submit(current,{reply:'140'})
  await assert.rejects(desk.deliver(a.key),{status:409})
  assert.throws(()=>desk.accept({...a,reviewer:'other'}),{status:409})
  assert.throws(()=>desk.accept({...draft,reviewer:'saw'}),{status:409})
  desk.accept({...draft,reviewer:'inspector'})
  const delivery=await desk.deliver(a.key)
  const {replies}=await customer.call({op:'thread',id:first})
  assert.equal(replies.length,1)
  assert.equal(replies[0].id,delivery.replyId)
  assert.deepEqual(JSON.parse(await customer.read(replies[0])),{type:'ORDER_RESULT',orderId:'A',revision:2,text:'140'})
  assert.equal((await customer.wake()).status,'sleeping')
  await assert.rejects(order({orderId:'A',action:'revise',text:'160',revision:2}),{status:409})
  desk.release(other)
  const canceled=await order({orderId:'B',action:'cancel',revision:1})
  assert.equal(canceled.order.state,'cancelled')
  assert.equal(desk.claim({key:b.key,worker:'other',needs:[]}),null)
})

test('a durable sealed order survives the interval between local commit and inbox ACK',async t=>{
  const {reopen,expert,mail,directory}=await setup(t)
  const id=await mail({orderId:'lost',text:'PRIVATE_INPUT_FIXTURE'},{requestId:'bn32-order-lost-1'})
  assert.equal((await expert.wake()).status,'sleeping')
  const first=reopen({...expert,call:body=>{
    if(body.op==='ack')throw Error('disconnected')
    return expert.call(body)
  }})
  await assert.rejects(first.intake(id),/disconnected/)
  assert.equal((await expert.call({op:'inbox'})).messages.length,1)
  const next=reopen()
  assert.equal(next.list().length,1)
  assert.equal(await next.recoverAcks(),1)
  assert.equal(await next.recoverAcks(),0)
  assert.equal((await expert.call({op:'inbox'})).messages.length,0)
  assert.equal((await next.intake(id)).duplicate,true)
  const claim=next.claim({worker:'restart',needs:[]})
  assert.equal((await next.input(claim)).text,'PRIVATE_INPUT_FIXTURE')
  await next.wait(claim,{summary:'PRIVATE_CHECKPOINT',next:'PRIVATE_NEXT'})
  reopen()
  const bytes=readFileSync(join(directory,'orders.sqlite'))
  assert.equal(bytes.includes('PRIVATE_'),false)
})

test('one permanent ACK error does not block collecting a new order; transport errors still escape',async t=>{
  const {reopen,expert,mail}=await setup(t)
  const lost=await mail({orderId:'lost',text:'old'})
  const pending=reopen({...expert,call:async body=>{
    const result=await expert.call(body)
    if(body.op==='ack')throw Error('lost response')
    return result
  }})
  await assert.rejects(pending.intake(lost),/lost response/)
  await mail({orderId:'new',text:'new'})
  let failure=Error('offline')
  const desk=reopen({...expert,call:body=>{
    if(body.op==='ack' && body.id===lost)throw failure
    return expert.call(body)
  }})
  await assert.rejects(desk.collect(),/offline/)
  failure=Object.assign(Error('missing'),{status:404})
  const result=await desk.collect()
  assert.deepEqual(result.issues,[{messageId:lost,status:404}])
  assert.deepEqual(result.accepted.map(o=>o.orderId),['new'])
  assert.equal(result.recovered,0)
})

test('an unreadable private letter does not hide a later order or become acknowledged',async t=>{
  const {reopen,expert,outsider,mail}=await setup(t)
  const unreadable=await mail({orderId:'bad',text:'unreadable'})
  await mail({orderId:'good',text:'visible'})
  const desk=reopen({...expert,read:message=>message.id===unreadable
    ? outsider.read(message)
    : expert.read(message)})
  const result=await desk.collect()
  assert.deepEqual(result.issues,[{messageId:unreadable,status:400}])
  assert.deepEqual(result.accepted.map(o=>o.orderId),['good'])
  assert.deepEqual((await expert.call({op:'inbox'})).messages.map(m=>m.id),[unreadable])
})

test('snapshot takes one clock sample and projects recovered leases and resources together',async t=>{
  const {order,reopen,expert}=await setup(t)
  const {order:job}=await order({orderId:'time',text:'work'})
  let tick=10000
  const desk=reopen(expert,()=>tick++)
  const claim=desk.claim({key:job.key,worker:'w',needs:['container:local']})
  tick=claim.until-1
  const before=desk.snapshot(),after=desk.snapshot()
  assert.equal(before.generatedAt,claim.until-1)
  assert.equal(before.orders[0].state,'running')
  assert.equal(before.resources['container:local'].used,1)
  assert.equal(after.generatedAt,claim.until)
  assert.equal(after.orders[0].state,'queued')
  assert.equal(after.orders[0].updatedAt,after.generatedAt)
  assert.equal(after.resources['container:local'].used,0)
})

test('a batch with no free slots reports the refusal and does not invoke the runtime',async t=>{
  const {desk,order}=await setup(t)
  const held=(await order({orderId:'held',text:'held'})).order
  const queued=(await order({orderId:'queued',text:'queued'})).order
  desk.claim({key:held.key,worker:'holder',needs:['container:local']})
  let runs=0
  const results=await desk.executeBatch({keys:[queued.key],workers:['one'],
    runtime:{needs:['container:local'],readQuota:async()=>null,run:async()=>{runs++;return {reply:'unexpected'}}}})
  assert.equal(runs,0)
  assert.equal(results[0].status,'limited')
  assert.match(results[0].reason,/container:local/)
  assert.equal(desk.denial(),results[0].reason)
})

test('do not issue a second cut when a tool committed then lost its receipt',async t=>{
  const {desk,order,reopen,advance}=await setup(t)
  const {order:a}=await order({orderId:'A',text:'draft'})
  const claim=desk.claim({worker:'cut',needs:['screen:main']})
  const effects=new Set()
  await assert.rejects(desk.effect(claim,'cut',id=>{
    effects.add(id)
    throw Error('lost receipt')
  }),/lost receipt/)
  assert.equal(desk.resources()['screen:main'].used,0)
  assert.equal(desk.list()[0].state,'blocked')
  await assert.rejects(order({orderId:'A',action:'cancel',revision:1}),{status:409})
  const restored=reopen()
  const args={worker:'cut',needs:['screen:main']}
  assert.equal(restored.claim(args),null)
  await assert.rejects(restored.reconcile(a,()=> 'unknown'),{status:409})
  await restored.reconcile(a,id=>effects.has(id)?'applied':'absent')
  const next=restored.claim(args)
  const result=await restored.effect(next,'cut',id=>{ effects.add(id); throw Error('duplicate cut') })
  assert.equal(result.duplicate,true)
  assert.equal(effects.size,1)
  await assert.rejects(order({action:'revise',revision:1,orderId:'A',text:'change'}),{status:409})
  advance(1000)
  const replacement=restored.claim(args)
  assert.notEqual(replacement.leaseId,next.leaseId)
  await assert.rejects(restored.submit(next,{reply:'old'}),{status:409})
  await restored.submit(replacement,{reply:'done'})
})

test('a paused order resumes once on another worker, preserving private input after reopen',async t=>{
  const {desk,order,reopen}=await setup(t)
  const {order:a}=await order({orderId:'A',text:'desk 120'})
  const first=desk.claim({worker:'one',needs:['screen:main']})
  const wait=await desk.wait(first,{summary:'private check',next:'ask'})
  const next=reopen()
  const approval={orderId:'A',action:'resume',revision:1,waitId:wait.waitId,text:'confirmed 140'}
  assert.equal((await order(approval)).order.key,a.key)
  const current=next.claim({worker:'two',needs:['screen:main']})
  const input=await next.input(current)
  assert.equal(input.checkpoint.summary,'private check')
  assert.ok(input.text.includes('confirmed 140'))
  await next.wait(current,{summary:'second check'})
  await assert.rejects(order(approval),{status:409})
  assert.equal(next.list()[0].state,'waiting')
  const snapshot=JSON.stringify(next.snapshot())
  assert.ok(!snapshot.includes('private check') && !snapshot.includes('confirmed 140'))
})

test('explicit batch uses only available slots and leaves unrelated work or failed attempts alone',async t=>{
  const {desk,order}=await setup(t)
  const jobs=[]
  for (let i=0;i<6;i++) jobs.push((await order({orderId:'O'+i,text:'work'+i})).order)
  const calls=[]
  let live=0,peak=0
  const runtime={needs:['container:local'],readQuota:async()=>null,run:async input=>{
    calls.push(input.orderId)
    peak=Math.max(++live,peak)
    await new Promise(resolve=>setImmediate(resolve))
    live--
    if (input.orderId==='O3') throw Error('synthetic failure')
    return {reply:'ready'}
  }}
  const keys=jobs.slice(0,5).map(o=>o.key)
  const workers=['one','two','three']
  const results=await desk.executeBatch({keys,workers,runtime})
  assert.deepEqual(results.map(r=>r.status),['review','review','review','failed','pending'])
  assert.equal(peak,1)
  assert.deepEqual(calls,['O0','O1','O2','O3'])
  assert.equal(desk.resources()['container:local'].used,0)
  assert.deepEqual(desk.list().map(row=>row.state),['review','review','review','queued','queued','queued'])
  await assert.rejects(desk.executeBatch({keys,workers,runtime}),{status:409})
  const remaining=jobs.slice(-3).map(o=>o.key)
  await assert.rejects(desk.executeBatch({keys:remaining,workers:['one','one'],runtime}),{status:400})
  const canceled=await desk.executeBatch({keys:remaining,workers,runtime,signal:AbortSignal.abort()})
  assert.ok(canceled.every(row=>row.status==='pending'))
  assert.equal(calls.length,4)
})
