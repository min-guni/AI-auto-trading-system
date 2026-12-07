import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { OrderEngine } from '../src/engines/trading/orders.js';
import { runSignals } from '../src/engines/trading/auto.js';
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
test('CLI recovers existing orders, reads receipts and rejects manual entry points',t=>{
  const {path,engine}=setup(t);
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['apps/cli/trade.js',...args],
    {env:{...process.env,NEWS_DB:path},stdio:['ignore','pipe','pipe']}));
  engine.enqueue(order);
  assert.equal(cli('resume')[0].state,'FILLED');
  assert.equal(cli('account').cashWon,'8800000');
  assert.deepEqual(cli('receipt','o1').events.map(e=>e.state),['READY','SUBMITTING','OPEN','FILLED']);
  for (const args of [['submit','o2','005930','BUY','1','1'],['draft','005930'],['execute','o1']]) {
    assert.throws(()=>cli(...args),/trade --/);
  }
  assert.equal(cli('orders').length,1);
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

test('automatic sizing sends one quote and fills 15 shares across concurrent workers',async t=>{
  const {engine,store} = setup(t);
  const stocks={'005930':['삼성전자']},symbol='005930';
  store.scores=()=>[{symbol,band:'POSITIVE',evidence:[{event:1,version:1,signalId:'1/1/005930',published:initial,score:8000}]}];
  await engine.advance(engine.enqueue({...order,id:'seed',shares:'5'}).id);
  let quotes=0;
  const market={session:async()=>({start:initial-1000,end:initial+60000}),prices:async()=>{
    quotes++;
    return {[symbol]:{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}};
  }};
  const orders=(await Promise.all(Array.from({length:20},()=>runSignals(engine,stocks,{},market)))).flat();
  assert.equal(quotes,1);
  assert.equal(orders.length,1);
  assert.deepEqual([orders[0].state,orders[0].shares,orders[0].won,store.paperAccount().cashWon],['FILLED','15','1200000','8400000']);
});

test('stopping automation during a quote prevents a new order',async t=>{
  const {engine,store}=setup(t);
  const stop=new AbortController();
  store.scores=()=>[{symbol:'005930',band:'POSITIVE',evidence:[{event:1,version:1,signalId:'1/1/005930',published:initial,score:8000}]}];
  const market={session:async()=>({start:initial-1000,end:initial+60000}),prices:async()=>{
    stop.abort();
    return {'005930':{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}};
  }};
  assert.deepEqual(await runSignals(engine,{'005930':['삼성전자']},{},market,undefined,stop.signal),[]);
  assert.equal(store.paperAccount().cashWon,'10000000');
});

test('definitive broker rejection releases reservations; mismatched fill identity keeps the order open', async t=>{
  const ctx=setup(t,{...paperBroker,submit:async o=>o.id==='o1'?{status:'REJECTED',reason:'거절'}:{orderId:o.id},
    report:async()=>({orderId:'wrong-id',status:'FILLED',shares:'15',won:'1200000'})});
  ctx.engine.enqueue(order);assert.equal((await ctx.engine.advance('o1')).state,'REJECTED');
  ctx.engine.enqueue({...order,id:'o2',shares:'125'});
  assert.equal((await ctx.engine.advance('o2')).state,'OPEN');
  assert.deepEqual(ctx.store.paperAccount(),{cashWon:'10000000',positions:{}});
});

test('selected sectors gate all new buys, preserve eligible sells, and use the saved position limit',async t=>{
  const {engine,store}=setup(t);
  const buy='005930', excluded='000660', sell='373220';
  const topics=[
    {id:'sector:hbm',suppliers:{[buy]:'source'}},
    {id:'sector:battery',suppliers:{[sell]:'source'}}
  ];
  const stocks={[buy]:['삼성전자'],[excluded]:['SK하이닉스'],[sell]:['LG에너지솔루션']};
  await engine.advance(engine.enqueue({id:'seed',symbol:sell,side:'BUY',shares:'5',price:'80000'}).id);
  store.scores=()=>[[buy,8000],[excluded,8000],[sell,-8000]].map(([symbol,score],i)=>({
    symbol,band:score>0 ? 'POSITIVE' : 'NEGATIVE',
    evidence:[{event:i+1,version:1,signalId:[i+1,1,symbol].join('/'),published:initial,score}]
  }));
  const calls=[];
  const market={session:async()=>({start:initial-1000,end:initial+60000}),prices:async symbols=>{
    calls.push(symbols);
    return Object.fromEntries(symbols.map(symbol=>[symbol,{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}]));
  }};
  const orders=await runSignals(engine,stocks,{symbolBp:1000},market,topics,undefined,{buySectors:['sector:hbm']});
  assert.deepEqual(orders.map(o=>[o.symbol,o.side,o.shares]),[[buy,'BUY','10'],[sell,'SELL','5']]);
  assert.deepEqual(calls,[[buy,sell],[sell]]);
});

test('empty selection or a changed policy during price retrieval cannot create a buy',async t=>{
  const {engine,store}=setup(t);
  const symbol='005930', topics=[{id:'sector:hbm',suppliers:{[symbol]:'source'}}];
  store.scores=()=>[{symbol,band:'POSITIVE',evidence:[
    {event:1,version:1,signalId:'1/1/005930',published:initial,score:8000}
  ]}];
  assert.deepEqual(await runSignals(engine,{}, {},{session:assert.fail},topics,undefined,{buySectors:[]}),[]);
  let unchanged=true;
  const market={session:async()=>({start:initial-1000,end:initial+60000}),prices:async()=>{
    unchanged=false;
    return {[symbol]:{lastPrice:'80000',currency:'KRW',timestamp:new Date(initial).toISOString()}};
  }};
  assert.deepEqual(await runSignals(engine,{}, {},market,topics,undefined,
    {buySectors:['sector:hbm'],policyUnchanged:()=>unchanged}),[]);
  assert.deepEqual(store.paperAccount(),{cashWon:'10000000',positions:{}});
});

test('NXT after-market fills eligible buys and sells and skips blocked or stale candidates',async t=>{
  const {store}=setup(t);
  const when=Date.parse('2026-12-04T17:00:00+09:00'), engine=new OrderEngine(store,undefined,()=>when);
  const active=['005930','000660','373220','005380'];
  const [buy,sell,blocked,stale]=active;
  await engine.advance(engine.enqueue({id:'held',symbol:sell,side:'BUY',shares:'5',price:'80000'}).id);
  store.scores=()=>active.map((symbol,i)=>({
    symbol,band:symbol===sell ? 'NEGATIVE' : 'POSITIVE',
    evidence:[{event:i+1,version:1,signalId:[i+1,1,symbol].join('/'),published:when,score:symbol===sell ? -8000 : 8000}]
  }));
  const session={start:Date.parse('2026-12-04T15:40:00+09:00'),end:Date.parse('2026-12-04T20:00:00+09:00'),kind:'NXT_AFTER'};
  const quoted=[];
  const market={session:async()=>session,nxtTradable:async codes=>{
    assert.deepEqual(codes,active);
    return new Set([buy,sell,stale]);
  },prices:async symbols=>{
    quoted.push(symbols);
    return Object.fromEntries(symbols.map(symbol=>[symbol,{lastPrice:'80000',currency:'KRW',
      timestamp:new Date(symbol===stale ? when-61000 : when).toISOString()}]));
  }};
  const orders=await runSignals(engine,undefined,{},market);
  assert.deepEqual(orders.map(o=>[o.symbol,o.side,o.shares,o.state]),[
    [buy,'BUY','20','FILLED'],[sell,'SELL','5','FILLED']
  ]);
  assert.deepEqual(quoted,[[buy,sell],[sell],[stale,buy]]);
  assert.equal(JSON.parse(orders[0].context).session.kind,'NXT_AFTER');
  assert.deepEqual(await runSignals(new OrderEngine(store,undefined,()=>session.end),undefined,{},
    {...market,nxtTradable:assert.fail,prices:assert.fail}),[]);
});
