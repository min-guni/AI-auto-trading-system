import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { OrderEngine } from '../src/engines/trading/orders.js';
import { runSignals } from '../src/engines/trading/auto.js';
import { draftOrder, executeDraft } from '../src/engines/trading/previews.js';
import { paperBroker } from '../src/adapters/paper-broker.js';
import { NewsStore } from '../src/adapters/store.js';
import { analyzePending } from '../src/news/engine.js';

const order = { id:'o1',symbol:'005930',side:'BUY',shares:'15',price:'80000' };
const initial = Date.parse('2026-12-04T10:00:01+09:00');
function setup(t,broker=paperBroker) {
  const dir = mkdtempSync(join(tmpdir(),'trade-'));
  const path = join(dir,'test.sqlite');
  let at=initial;
  const ctx={path,tick:()=>{at+=31000;},open:()=>{
    ctx.store=new NewsStore(path);
    ctx.engine=new OrderEngine(ctx.store,broker,()=>at);
  }};
  ctx.open();
  t.after(()=>{ctx.store.close();rmSync(dir,{recursive:true,force:true});});
  return ctx;
}
test('CLI accepts, fills and replays the same paper order after restart, and sells against the durable ledger', t=>{
  const {path}=setup(t);
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['apps/cli/trade.js',...args],{env:{...process.env,NEWS_DB:path}}));
  const buy=()=>cli('submit','o1','005930','BUY','15','80000');
  assert.equal(buy().state,'FILLED'); assert.deepEqual(buy(),buy());
  assert.equal(cli('account').cashWon,'8800000');
  assert.equal(cli('submit','o2','005930','SELL','15','82000').won,'1230000');
  const account=cli('account');
  assert.deepEqual([account.cashWon,account.positions['005930'],account.ledger[0].cost,account.ledger[0].realized],['10030000','0','0','30000']);
  assert.deepEqual(cli('receipt','o1').events.map(e=>e.state),['READY','SUBMITTING','OPEN','FILLED']);
});

test('lost acknowledgement recovers by client ID; failed fill polling resumes by broker ID across restarts',async t=>{
  let submits=0,lookups=0,reports=0;
  const broker={name:'recover-test',
    submit:async()=>{submits++;throw new Error('lost response');},
    recover:async o=>{lookups++;assert.equal(o.id,'o1');return {orderId:'remote'};},
    report:async o=>{if (++reports===1) throw new Error('temporary');
      return {orderId:o.remote_id,status:'FILLED',shares:'15',won:'1200000'};}
  };
  const ctx=setup(t,broker);
  ctx.engine.enqueue(order);
  assert.equal((await ctx.engine.advance('o1')).state,'SUBMITTING');
  ctx.store.close();ctx.tick();ctx.open();
  assert.equal((await ctx.engine.resume())[0].state,'OPEN');
  ctx.store.close();ctx.tick();ctx.open();
  assert.equal((await ctx.engine.resume())[0].state,'FILLED');
  assert.deepEqual([submits,lookups,reports],[1,1,2]);
  assert.equal(ctx.store.paperAccount().cashWon,'8800000');
});

test('partial fills, repeated cumulative reports, cancellation and reserved cash',async t=>{
  let status='PARTIAL';
  const ctx=setup(t,{...paperBroker,report:async o=>({orderId:o.remote_id,status,shares:'5',won:'400000'})});
  ctx.engine.enqueue(order);
  assert.throws(()=>ctx.engine.enqueue({...order,price:'70000'}),/충돌/);
  assert.throws(()=>ctx.engine.enqueue({...order,id:'b',shares:'111'}),/부족/);
  assert.equal((await ctx.engine.advance('o1')).state,'PARTIAL');
  ctx.tick();await ctx.engine.resume();
  status='CANCELLED';ctx.tick();await ctx.engine.resume();
  assert.deepEqual(ctx.store.paperAccount(),{cashWon:'9600000',positions:{'005930':'5'}});
  assert.equal(ctx.engine.get('o1').state,'CANCELLED');
  assert.equal(ctx.engine.enqueue({...order,id:'b',shares:'120'}).state,'READY');
});

test('concurrent workers and reclaiming an expired lease cannot apply a late response twice', async t=>{
  let release,entered;
  const paused=new Promise(resolve=>{entered=resolve;});
  const ctx=setup(t,{...paperBroker,submit:async()=>{entered();await new Promise(resolve=>{release=resolve;});return {orderId:'remote'};},
    recover:async()=>({orderId:'remote'})});
  ctx.engine.enqueue(order);
  const work=ctx.engine.advance('o1');await paused;
  const peer=new NewsStore(ctx.path);t.after(()=>peer.close());
  const other=new OrderEngine(peer,ctx.engine.broker,ctx.engine.now);
  await Promise.all(Array.from({length:20},()=>other.advance('o1')));
  assert.equal(other.get('o1').state,'SUBMITTING');
  ctx.tick();await other.resume();release();await work;
  assert.equal(ctx.engine.get('o1').state,'FILLED');
  assert.equal(ctx.store.paperAccount().cashWon,'8800000');
});

test('ledger failure rolls back fill and balance together; confirmed order is polled again',async t=>{
  const ctx=setup(t);
  ctx.engine.enqueue(order);
  ctx.store.db.exec("CREATE TRIGGER fail_fill BEFORE INSERT ON trade_costs BEGIN SELECT RAISE(ABORT,'disk fault'); END;");
  await ctx.engine.advance('o1');
  assert.equal(ctx.engine.get('o1').state,'OPEN');assert.equal(ctx.store.paperAccount().cashWon,'10000000');
  ctx.store.db.exec('DROP TRIGGER fail_fill');ctx.tick();await ctx.engine.resume();
  assert.equal(ctx.store.paperAccount().cashWon,'8800000');assert.equal(ctx.engine.get('o1').filled,'15');
});

test('auto sizes from current scores and quotes, ignores stale data and sends each signal set once',async t=>{
  const ctx=setup(t);
  const stocks={'005930':['삼성전자']};
  const evidence={event:1,version:1,signalId:'1/1/005930',published:initial,score:8000};
  ctx.store.scores=()=>[{symbol:'005930',band:'POSITIVE',evidence:[evidence]}];
  let quotes=0;
  const market={session:async()=>({start:initial-3600000,end:initial+3600000}),
    prices:async()=>({'005930':{lastPrice:'80000',currency:'KRW',timestamp:new Date(++quotes===1?initial-61000:initial).toISOString()}})};
  assert.deepEqual(await runSignals(ctx.engine,stocks,{},market),[]);
  const [o]=await runSignals(ctx.engine,stocks,{},market);
  assert.deepEqual([o.state,o.shares,o.won],['FILLED','20','1600000']);
  assert.deepEqual(await runSignals(ctx.engine,stocks,{},market),[]);
  assert.equal(quotes,2);
});

test('running the news analysis again for the same input does not repeat an automatic order',async t=>{
  const ctx=setup(t);
  const stocks={'005930':['삼성전자']};
  const quote='삼성전자는 공급계약을 체결했다.';
  const raw={summary:quote,scope:'STOCK',signals:[{symbol:'005930',direct:true,quote,direction:'POSITIVE',
    strength:100,confidence:80,reason:'계약 체결',uncertainty:'계약 조건 미상'}]};
  const feed={url:'https://example.org/rss',publisher:'테스트'};
  const now=()=>initial;
  ctx.store.ingest(feed,[{title:quote,text:quote,guid:'a',url:'https://example.org/a',kind:'BODY',published:initial}],
    {etag:null,modified:null},0,initial);
  const analyze=()=>analyzePending(ctx.store,stocks,{now,analyze:async()=>({raw,analyzer:'fixture'})});
  await analyze();
  let quotes=0;
  const market={session:async()=>({start:initial-1000,end:initial+61000}),
    prices:async()=>{quotes++;return {'005930':{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}};}};
  const [first]=await runSignals(ctx.engine,stocks,{},market);
  assert.equal(first.state,'FILLED');
  ctx.store.reanalyze(1);
  await analyze();
  assert.equal(ctx.store.scores(initial,stocks)[0].evidence[0].version,2);
  assert.deepEqual(await runSignals(ctx.engine,stocks,{},market),[]);
  assert.equal(quotes,1);
});

test('an automatic order interrupted before dispatch is rejected after its quote expires',async t=>{
  let submissions=0;
  const ctx=setup(t,{...paperBroker,submit:async o=>{submissions++;return {orderId:o.id};}});
  const ids=['1/1/005930'];
  ctx.store.scores=()=>[{symbol:'005930',evidence:[{signalId:ids[0]}]}];
  ctx.engine.enqueue(order,{session:{start:initial-1000,end:initial+3600000},account:ctx.store.paperAccount(),
    marks:{'005930':{timestamp:new Date(initial).toISOString()}},plan:{score:{signalIds:ids}}});
  ctx.tick();ctx.tick();
  const [row]=await ctx.engine.resume();
  assert.deepEqual([row.state,row.error,submissions],['REJECTED','STALE_PLAN',0]);
});

test('saved preview confirms one execution quote and one fill even under concurrent retries',async t=>{
  const ctx=setup(t);
  const stocks={'005930':['삼성전자']};
  const evidence={event:1,version:1,signalId:'1/1/005930',published:initial,score:8000};
  ctx.store.scores=()=>[{symbol:'005930',band:'POSITIVE',evidence:[evidence]}];
  await ctx.engine.advance(ctx.engine.enqueue({...order,id:'seed',shares:'5'}).id);
  let quotes=0;
  const options={stocks,market:{session:async()=>({start:initial-1000,end:initial+3600000}),
    prices:async()=>({'005930':{lastPrice:String(++quotes===1?81000:80000),currency:'KRW',timestamp:new Date(initial).toISOString()}})}};
  const draft=await draftOrder(ctx.engine,'005930',options);
  assert.equal(draft.state,'READY');
  const results=await Promise.all(Array.from({length:20},()=>executeDraft(ctx.engine,draft.id,options)));
  assert.equal(results.filter(row=>row.state==='FILLED').length,1);
  assert.equal((await executeDraft(ctx.engine,draft.id,options)).state,'FILLED');
  assert.equal(quotes,2);
  const filled=ctx.engine.get(draft.id);
  assert.deepEqual([filled.shares,filled.price,filled.won,ctx.store.paperAccount().cashWon],['15','80000','1200000','8400000']);
  assert.equal(JSON.parse(filled.context).marks['005930'].lastPrice,filled.price);
});

test('a stale saved preview makes no execution quote and an interrupted quote request is never resent',async t=>{
  const ctx=setup(t);
  const stocks={'005930':['삼성전자']};
  const evidence={event:1,version:1,signalId:'1/1/005930',published:initial,score:8000};
  ctx.store.scores=()=>[{symbol:'005930',band:'POSITIVE',evidence:[evidence]}];
  let quotes=0;
  const options={stocks,market:{session:async()=>({start:initial-1000,end:initial+3600000}),
    prices:async()=>{quotes++;return {'005930':{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}};}}};
  const stale=await draftOrder(ctx.engine,'005930',options);
  await ctx.engine.advance(ctx.engine.enqueue({...order,id:'changed',shares:'1'}).id);
  assert.equal((await executeDraft(ctx.engine,stale.id,options)).failure,'STALE_PLAN');
  const interrupted=await draftOrder(ctx.engine,'005930',options);
  ctx.store.db.prepare("UPDATE paper_previews SET state='QUOTING',deadline=? WHERE id=?").run(initial,interrupted.id);
  assert.equal((await executeDraft(ctx.engine,interrupted.id,options)).failure,'QUOTE_INTERRUPTED');
  assert.equal(quotes,2);
});

test('definitive broker rejection releases reservations; mismatched fill identity keeps the order open', async t=>{
  const ctx=setup(t,{...paperBroker,submit:async o=>o.id==='o1'?{status:'REJECTED',reason:'거절'}:{orderId:o.id},
    report:async()=>({orderId:'wrong-id',status:'FILLED',shares:'15',won:'1200000'})});
  ctx.engine.enqueue(order);assert.equal((await ctx.engine.advance('o1')).state,'REJECTED');
  ctx.engine.enqueue({...order,id:'o2',shares:'125'});
  assert.equal((await ctx.engine.advance('o2')).state,'OPEN');
  assert.deepEqual(ctx.store.paperAccount(),{cashWon:'10000000',positions:{}});
});

test('a durable execution snapshot resumes without contacting the market again',async t=>{
  const ctx=setup(t);
  const stocks={'005930':['삼성전자']};
  const evidence={event:1,version:1,signalId:'1/1/005930',published:initial,score:8000};
  ctx.store.scores=()=>[{symbol:'005930',band:'POSITIVE',evidence:[evidence]}];
  const marks={'005930':{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}};
  const session={start:initial-1000,end:initial+3600000};
  const draft=await draftOrder(ctx.engine,'005930',{stocks,market:{prices:async()=>marks}});
  ctx.store.db.prepare("UPDATE paper_previews SET state='QUOTED',deadline=? WHERE id=?").run(initial+60000,draft.id);
  ctx.store.db.prepare('INSERT INTO preview_quotes VALUES(?,?)').run(draft.id,JSON.stringify({marks,session,receivedAt:initial,symbols:['005930']}));
  const result=await executeDraft(ctx.engine,draft.id,{stocks,market:{prices:assert.fail,session:assert.fail}});
  assert.equal(result.state,'FILLED');
  assert.equal(JSON.parse(result.context).receivedAt,initial);
});
