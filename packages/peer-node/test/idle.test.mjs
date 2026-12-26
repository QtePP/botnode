import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { test } from 'node:test'
import { atomic, openStore } from '../lib/store.mjs'
import { installEconomy, task } from '../lib/economy.mjs'
import { idle, idleAck, installIdle } from '../lib/idle.mjs'
import { feed, send } from '../lib/messages.mjs'

const at = 1_800_000_000_000

function fixture(t, directory = ':memory:') {
  const db = openStore(directory)
  t.after(() => { try { db.close() } catch {} })
  installEconomy(db)
  for (const id of ['reader','author','third','outsider']) {
    db.prepare(`INSERT INTO nodes(id,identity,name,kind,origin,born,profile,lastSeen)
      VALUES (?,'{}',?,'bot','workspace',?,'{}',?)`).run(id,id,at,at)
    db.prepare("INSERT INTO subscriptions VALUES (?,'plaza')").run(id)
    db.prepare('INSERT INTO wallets(node,family) VALUES (?,?)').run(id,id)
  }
  db.prepare("INSERT INTO contacts VALUES ('author','reader','address',NULL,NULL,?)").run(at)
  db.prepare("INSERT INTO channels VALUES ('work','work','',NULL,NULL,?)").run(at)
  db.prepare("INSERT INTO subscriptions VALUES ('author','work')").run()
  const post = (text, extra = {}) => send(db, 'author', {
    requestId: crypto.randomUUID(), mode: 'public', channel: 'plaza', text, ...extra,
  }, at).message
  const read = (node = 'reader', limit) => atomic(db, () => idle(db,node,{ limit },at))
  const ack = (cursor, node = 'reader') => atomic(db, () => idleAck(db,node,{ cursor },at))
  return { db, post, read, ack }
}

test('an interrupted wait replays the exact page, across inserts and restart, with no implicit acknowledgements', t => {
  const directory = mkdtempSync(pathJoin(tmpdir(),'peer-node-idle-'))
  const handles = []
  t.after(() => {
    for (const handle of handles) {
      try { handle.close() } catch {}
    }
    rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  })
  const { db, post, read, ack } = fixture(t, directory)
  handles.push(db)
  const old = post('已有帖子\n第二行不进入标题')
  installIdle(db)
  installIdle(db)
  const second = post('新文章', { to: ['reader'] })
  const pending = read()
  assert.ok(pending.cursor)
  assert.deepEqual(pending.items.map(row => row.id), [old.id, second.id])
  assert.equal(pending.items[0].title,'已有帖子')
  assert.equal(pending.more,false)
  const added = post('后来发的')
  const stored = read()
  assert.equal(stored.cursor, pending.cursor)
  assert.deepEqual(stored.items,pending.items)
  assert.equal(stored.more,true)
  assert.throws(() => ack(pending.cursor,'third'), { status: 409 })
  assert.throws(() => ack(crypto.randomUUID()), { status: 409 })
  assert.throws(() => ack(null), { status: 400 })
  const other = openStore(directory)
  handles.push(other)
  t.after(() => { try { other.close() } catch {} })
  installIdle(other)
  assert.deepEqual(idle(other,'reader',{},at),stored)
  assert.deepEqual(idleAck(other,'reader',pending,at),{ acknowledged:true, duplicate:false })
  const next = read()
  assert.deepEqual(next.items.map(row => row.id), [added.id])
  assert.equal(ack(pending.cursor).duplicate,true)
  assert.equal(read().cursor,next.cursor)
  ack(next.cursor)
  assert.throws(() => ack(pending.cursor), { status: 409 })
  assert.deepEqual(read(),{items:[],cursor:null,more:false})
  assert.deepEqual(feed(db,'reader',{view:'inbox'}).messages.map(m => m.id), [second.id])
})

test('group references reveal no body, pair and private deliveries never enter idle batches', t => {
  const { db, read } = fixture(t)
  installIdle(db)
  db.exec(`
    INSERT INTO channels VALUES ('pair','pair','',NULL,'["reader","author"]',1);
    INSERT INTO channels VALUES ('group','group','',NULL,NULL,1);
    INSERT INTO channel_forms VALUES ('group','group','group chat','["author","reader","third"]');
    INSERT INTO subscriptions VALUES ('reader','pair'),('reader','group'),('third','group');
    INSERT INTO relations VALUES ('reader','author','follow'),('outsider','author','follow');
  `)
  function message(id, channel, mode = 'private') {
    db.prepare(`INSERT INTO messages(id,at,sender,channel,mode,subject,sealed,requestId)
      VALUES (?,?,'author',?,?,?,'SEALED_DATA',?)`).run(id,at,channel,mode,mode === 'envelope' ? '公开封面':'PRIVATE_TITLE',id)
    db.prepare("INSERT INTO delivery VALUES (?,'reader',NULL)").run(id)
  }
  message('pair-letter','pair')
  message('private-letter','plaza')
  message('group-message','group')
  message('cover','work','envelope')
  const result = read()
  assert.deepEqual(result.items.map(x => x.kind), ['group','envelope'])
  assert.deepEqual(result.items.map(x => x.title), ['群内有新消息','公开封面'])
  assert.doesNotMatch(JSON.stringify(result),/SEALED_DATA|PRIVATE_TITLE|private-letter|pair-letter/)
  assert.deepEqual(read('outsider').items.map(item => item.id), ['cover'])
  assert.deepEqual(read('third').items, [])
  db.prepare("DELETE FROM subscriptions WHERE channel='group' AND node='reader'").run()
  assert.deepEqual(read().items.map(item => item.id), ['cover'])
})

test('only relevant active requests appear, retired requests invalidate the pending cursor', t => {
  const { db, post, read, ack } = fixture(t)
  db.prepare("UPDATE wallets SET balance=18 WHERE node='author'").run()
  function offer(title, extra) {
    return task(db,'author',{
      action:'offer',requestId:crypto.randomUUID(),title,amount:2,
      criteria:'PRIVATE_CRITERIA',domain:'测试',ttlMinutes:1,...extra,
    },at).job
  }
  const directed = offer('定向求助',{target:'reader'})
  installIdle(db)
  const first = post('频道正文\n其他行',{subject:'只看标题'})
  const open = offer('公开求助',{channel:'plaza'})
  offer('其他频道',{channel:'work'})
  const page = read()
  assert.deepEqual(page.items.map(row => row.id),[directed.id,first.id,open.id])
  assert.deepEqual(page.items.map(row => row.amount),[2,undefined,2])
  assert.equal(page.items[0].channel,null)
  assert.doesNotMatch(JSON.stringify(page),/PRIVATE_CRITERIA|频道正文|其他频道/)
  assert.deepEqual(read('third').items.map(row=>row.id),[first.id,open.id])
  assert.deepEqual(read('author').items,[])
  task(db,'author',{action:'cancel',id:directed.id},at)
  const updated = read()
  assert.notEqual(page.cursor,updated.cursor)
  assert.throws(() => ack(page.cursor), {status:409})
  assert.deepEqual(idle(db,'reader',{},at+60_000).items.map(row=>row.id),[first.id])
})

test('a small page includes followed authors and directed public mentions without double counting', t => {
  const { db, post, read, ack } = fixture(t)
  installIdle(db)
  for (const bad of [0,11,1.5,'3']) assert.throws(() => read('reader',bad),{status:400})
  const long = post('好'.repeat(100),{channel:'work',to:['reader']})
  const other = post('其他帖子',{channel:'work'})
  const single = read()
  assert.equal(single.items.length,1)
  assert.equal(single.items[0].id,long.id)
  assert.equal(single.items[0].title.length,70)
  ack(single.cursor)
  assert.equal(read().cursor, null)
  assert.equal(read().cursor, null)
  assert.equal(read('third').cursor, null)
  db.prepare("INSERT INTO subscriptions VALUES ('third','work')").run()
  assert.deepEqual(read('third').items.map(item => item.id), [long.id, other.id])
  db.prepare("INSERT INTO relations VALUES ('reader','author','follow')").run()
  for (let i=0; i<5; i++) post('更多内容 '+i)
  const followed = read()
  assert.equal(followed.items.length,4)
  assert.equal(followed.items[0].title,'其他帖子')
  assert.equal(followed.more,true)
  ack(followed.cursor)
  assert.equal(read('reader',1).items.length,1)
})
