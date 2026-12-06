import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePending } from '../src/news/engine.js';
import { NewsStore } from '../src/adapters/store.js';
import { OrderEngine } from '../src/engines/trading/orders.js';
import { runSignals } from '../src/engines/trading/auto.js';
import { planAllocation } from '../src/engines/allocation/plan.js';
import { listingSectors, mentionedSectors, sectorSignals } from '../src/engines/analysis/sectors.js';
import { verify } from '../src/engines/analysis/score.js';

const now = Date.parse('2026-12-04T10:00:00+09:00');
const stocks = {'005930':['삼성전자'],'000660':['SK하이닉스'],'005380':['현대차']};
const hbm = 'HBM 주문이 증가했다.';
const hbmDown = '글로벌 HBM 주문량이 전년 대비 15% 감소했다.';
const direct = '삼성전자는 HBM 공급계약을 체결했다.';
const base = { direct:false, symbol:'sector:hbm', confidence:80, strength:100, direction:'POSITIVE', reason:'주문 증가', uncertainty:'마진은 미상',quote:hbm };
const member = '005930';
const nowFn = ()=>now;
const mark = {lastPrice:'80000',currency:'KRW',timestamp:new Date(now).toISOString()};
const feed = {publisher:'테스트',url:'https://example.org/feed'};
function db(t) { const s = new NewsStore(':memory:'); t.after(()=>s.close()); return s; }
async function ingest(store, {text=hbm,title=text,published=now,signals=[base],scope='SECTOR',kind='BODY',topics}={}) {
  const n = store.history().length+1;
  const item = { title,text,published,kind,url:'https://example.org/'+n,guid:String(n) };
  store.ingest(feed,[item],{etag:null,modified:null},store.checkpoint(feed.url)?.revision ?? 0,now);
  return analyzePending(store,stocks,{topics,now:nowFn,analyze:async article=>{
    if (signals.some(s=>s.symbol.startsWith('sector:'))) assert.ok(article.sectors.length);
    return {analyzer:'fixture',raw:{signals,scope,summary:title}};
  }});
}
function preview(scores,at=now) {
  return planAllocation({symbol:member,scores,account:{cashWon:'10000000',positions:{}},
    asOf:at,marks:{[member]:{...mark,timestamp:at}}});
}

test('no company named: verified product demand reaches only listed suppliers and places a paper order once',async t=>{
  const store=db(t);
  await ingest(store);
  const scores=store.scores(now,stocks);
  assert.deepEqual(new Set(scores.map(r=>r.symbol)),new Set(['005930','000660']));
  for (const row of scores) {
    assert.deepEqual([row.mean,row.band,row.count,row.directMean,row.sectorAdjustment],[0.24,'POSITIVE',1,0,0.24]);
    assert.match(row.evidence[0].relationSource,/^https:/);
    assert.equal(row.evidence[0].sourceType,'SECTOR');
  }
  assert.equal(preview(scores).targetBp,480n);
  const broker=new OrderEngine(store,undefined,nowFn);
  const market={session:async()=>({start:now-10000,end:now+10000}),prices:async codes=>Object.fromEntries(codes.map(c=>[c,mark]))};
  const orders=await runSignals(broker,stocks,{},market);
  assert.deepEqual(orders.map(o=>[o.side,o.shares,o.state]),[['BUY','6','FILLED'],['BUY','6','FILLED']]);
  assert.deepEqual(await runSignals(broker,stocks,{},market),[]);
});

test('falling sector orders can sell; excerpt cap is applied before weighting',async t=>{
  const store=db(t);
  await ingest(store,{text:hbmDown,kind:'EXCERPT',signals:[{...base,quote:hbmDown,direction:'NEGATIVE'}]});
  const row=store.scores(now,stocks).find(r=>r.symbol===member);
  assert.equal(row.mean,-0.225);
  const p=planAllocation({scores:[row],symbol:member,account:{cashWon:0,positions:{[member]:4}},marks:{[member]:mark},asOf:now});
  assert.deepEqual([p.action,p.orderShares],['SELL',4n]);
});

test('only grounded, completed changes in demand for the mapped product earn sector points',()=>{
  const [topic]=mentionedSectors(hbm,stocks);
  for (const [quote,articleText,signal,scope] of [
    [hbm,'다른 문장.',{},'SECTOR'],[hbm,'A사의 '+hbm,{},'SECTOR'],
    ['HBM 수요가 증가할 전망이다.',undefined,{},'SECTOR'],['HBM 주문이 증가하지 않았다.',undefined,{},'SECTOR'],
    [hbm,undefined,{direction:'NEGATIVE'},'SECTOR'],[hbm,undefined,{confidence:69},'SECTOR'],
    [hbm,undefined,{},'MARKET'],['HBM 장비 주문이 증가했다.',undefined,{},'SECTOR']
  ]) {
    assert.deepEqual(sectorSignals({...base,...signal,quote},topic,{text:articleText??quote,kind:'BODY'},stocks,scope).signals,[]);
  }
});

test('direct evidence wins within an event and across articles about the same product, then expires on replay',async t=>{
  const store=db(t);
  const own={...base,quote:direct,direct:true,symbol:member};
  const raw={scope:'STOCK',summary:'혼합',signals:[own,base]};
  const mixed=verify(raw,{text:direct+' '+hbm,kind:'BODY'},stocks,undefined,mentionedSectors(hbm,stocks));
  assert.deepEqual(mixed.signals.filter(s=>s.symbol===member).map(s=>s.sourceType),['DIRECT']);
  await ingest(store,{text:direct,published:now-86400000+1000,scope:'STOCK',signals:[own]});
  await ingest(store);
  const saved=JSON.parse(JSON.stringify(store.scores(now,stocks)));
  const row=saved.find(r=>r.symbol===member);
  assert.deepEqual([row.count,row.mean,row.observations.length],[1,0.8,2]);
  assert.equal(preview(saved).targetBp,1600n);
  assert.equal(preview(saved,now+1000).targetBp,480n);
});

test('independent direct and sector means add with a cap and repeated sector quotes count once',async t=>{
  const store=db(t);
  const text='삼성전자는 영업이익이 증가했다고 밝혔다.';
  await ingest(store,{text,title:'삼성전자 실적과 HBM 업계 동향',scope:'STOCK',signals:[{...base,symbol:member,direct:true,quote:text}]});
  await ingest(store);
  await ingest(store,{text:'다른 보도다. '+hbm,title:'다른 언론사의 재보도'});
  const row=store.scores(now,stocks).find(r=>r.symbol===member);
  assert.deepEqual([row.count,row.directMean,row.sectorAdjustment,row.mean],[2,0.8,0.24,1]);
  assert.equal(preview([row]).targetBp,2000n);
});

test('KIND manufacturer products expand coverage without mapping distributors, components or unrelated stocks',async t=>{
  const store=db(t);
  const topics=listingSectors([[member,'업체','KOSPI','전기장비 제조업','변압기, 전력선'],
    ['005380','유통','KOSPI','도매업','변압기'],['000660','부품','KOSPI','전자부품 제조업','변압기 부품']]);
  const quote='변압기 발주가 늘었다.';
  await ingest(store,{text:quote,topics,signals:[{...base,symbol:'sector:kind:변압기',quote}]});
  const rows=store.scores(now,stocks,topics);
  assert.deepEqual(rows.map(r=>r.symbol),[member]);
  assert.equal(rows[0].mean,0.24);
});

test('opposing demand signals within one report have no directional vote regardless of their order',()=>{
  const topics=listingSectors([[member,'제조사','KOSPI','전기장비 제조업','변압기, 전력선']]);
  const up={...base,symbol:'sector:kind:변압기',quote:'지난달 변압기 시장의 수요가 전년 동기 대비 약 12.5% 증가했다.'};
  const down={...base,symbol:'sector:kind:전력선',quote:'전력선 주문이 감소했다.',direction:'NEGATIVE'};
  const article={text:up.quote+' '+down.quote,kind:'BODY'};
  for (const signals of [[up,down],[down,up]]) {
    const report=verify({summary:'수요 변화',scope:'SECTOR',signals},article,stocks,undefined,topics);
    assert.ok(report.sectorAssessments.every(signal=>signal.status==='VERIFIED'));
    assert.deepEqual(report.conflictingSectorSignals,[member]);
    assert.equal(report.signals.length,0);
  }
});

test('direct and weighted sector evidence reach both inclusive allocation boundaries',async t=>{
  for (const positive of [true,false]) {
    const store=db(t);
    const quote=positive?'삼성전자는 흑자 전환했다.':'삼성전자는 적자 전환했다.';
    await ingest(store,{text:quote,scope:'STOCK',signals:[{...base,quote,direct:true,symbol:member,
      strength:55,direction:positive?'POSITIVE':'NEGATIVE'}]});
    const sectorQuote=positive?hbmDown:hbm;
    await ingest(store,{text:sectorQuote,signals:[{...base,quote:sectorQuote,direction:positive?'NEGATIVE':'POSITIVE'}]});
    const row=store.scores(now,stocks).find(r=>r.symbol===member);
    assert.equal(row.mean,positive?0.20:-0.20);
    assert.equal(preview([row]).targetBp,positive?400n:0n);
  }
});
