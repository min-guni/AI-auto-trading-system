import test from 'node:test';
import assert from 'node:assert/strict';
import {NewsStore} from '../src/adapters/store.js';
import {OrderEngine} from '../src/engines/trading/orders.js';
import {portfolio} from '../src/engines/trading/portfolio.js';
import {runSignals} from "../src/engines/trading/auto.js";
import {checkConnection,invalidateToken} from '../src/adapters/toss.js';

const day = 86400000;
const at = Date.parse('2026-12-04T01:00:00Z');
const mark = {lastPrice:'80000',currency:'KRW',timestamp:new Date(at).toISOString()};
function database(t) {
  const store = new NewsStore(':memory:'); t.after(()=>store.close()); return store;
}

test('batch representative prefers the best available input across feeds, then freezes it across batches',t=>{
  const store = database(t);
  const feed = {publisher:'A',url:'https://a.example/feed'};
  const source = {title:'삼성전자 공급 계약',text:'삼성전자가 3조원 규모 공급 계약을 체결했다.',kind:'EXCERPT',
    url:'https://a.example/1',published:at};
  const better = {...source,kind:'BODY',url:'https://b.example/1'};
  const batch = (item,address) => ({feed:{...feed,url:address},items:[item],validators:{etag:null,modified:null},revision:0,at});
  store.transaction(()=>{
    const fresh = new Set();
    store.registerBatch(batch(source,feed.url),fresh);
    store.registerBatch(batch(better,'https://b.example/feed'),fresh);
  });
  store.ingest(feed,[{...better,url:'https://a.example/2'}],{etag:null,modified:null},1,at+10);
  assert.deepEqual(store.history().map(r=>r.url),[better.url]);
  store.ingest(feed,[{...better,text:'계약을 정정했다.'}],{etag:null,modified:null},2,at+20);
  assert.deepEqual(store.history().map(r=>r.version),[2,1]);
});

test('retention keeps pending input, evidence, hashes and links while removing expired article text',t=>{
  const store = database(t);
  const feed = {url:'https://x.example/feed',publisher:'X'};
  const item = {title:'기사',text:'원문 문장과 설명',url:'https://x.example/a',kind:'BODY',published:at};
  store.ingest(feed,[item],{etag:null,modified:null},0,at);
  const job = store.claim(at);
  store.saveInput(job,{kind:'BODY',text:item.text,status:'OK'},at);
  assert.equal(store.applyRetention(1,at+day).removed,0);
  store.finish(job,{signals:[{quote:'원문 문장'}],inputHash:'input-hash'},null,at+1);
  assert.equal(store.applyRetention(0,at+2*day).removed,0);
  assert.equal(store.applyRetention(7,at+8*day).removed,1);
  assert.equal(store.savedInput(job),undefined);
  assert.equal(store.history()[0].url,item.url);
  assert.equal(store.history()[0].analysis.signals[0].quote,'원문 문장');
  assert.equal(store.history()[0].analysis.inputHash,'input-hash');
  assert.equal(store.db.prepare('SELECT text FROM versions').get().text,'');
  assert.equal(store.db.prepare('SELECT state FROM analysis_attempts').get().state,'DONE');
});

test('portfolio values use ledger cost and include realized profit on fully sold holdings',async t=>{
  const store = database(t), engine = new OrderEngine(store);
  for (const [i,symbol,side,shares,price] of [
    ['a','005930','BUY','5','70000'],['b','005930','BUY','15','80000'],
    ['c','000660','BUY','2','10000'],['d','000660','SELL','2','10500']]) {
    engine.enqueue({id:i,symbol,side,shares,price}); await engine.advance(i);
  }
  const value = await portfolio(store,{prices:async codes=>{assert.deepEqual(codes,['005930']);return {'005930':mark};},now:()=>at});
  assert.equal(value.positions[0].averageCostWon,77500n);
  assert.equal(value.unrealizedWon,50000n);
  assert.equal(value.returnBp,323n);
  assert.equal(value.realizedWon,1000n);
  assert.equal(value.equityWon,value.cashWon+1600000n);
  const missing = await portfolio(store,{prices:async()=>({}),now:()=>at});
  assert.equal(missing.equityWon,null); assert.equal(missing.unrealizedWon,null);
  assert.equal(missing.realizedWon,1000n); assert.equal(missing.positions[0].reason,'시세 누락');
});

test('key verification validates a KRW quote, distinguishes market hours and never returns auth values',async()=>{
  const pair = {client_id:'fake-id',client_secret:'fake-secret'};
  let markValue = {...mark}, tokens = 0;
  const fetcher = async url=>new URL(url).pathname === '/oauth2/token' ?
    (tokens++,Response.json({token_type:'Bearer',access_token:'fake-token',expires_in:120})) :
    Response.json({result:[{...markValue,symbol:'005930'}]});
  const options = {now:()=>at,fetcher,session:async()=>({start:at-1000,end:at+1000})};
  const ready = await checkConnection(pair,options);
  assert.equal(ready.status,'연결됨 · 주문용 시세 확인'); assert.doesNotMatch(JSON.stringify(ready),/fake/);
  markValue.timestamp = null;
  assert.equal((await checkConnection(pair,options)).status,'연결됨 · 주문용 시세 대기');
  assert.equal(tokens,1); invalidateToken(fetcher);
  await checkConnection(pair,{...options,session:async()=>null}); assert.equal(tokens,2);
  markValue.currency = 'USD'; await assert.rejects(checkConnection(pair,options),/현재가/);
});

test('invalidating an in-flight token prevents its late response from completing key verification',async()=>{
  let deliver;
  const fetcher = () => new Promise(resolve=>{deliver=resolve;});
  const result = checkConnection({client_id:'fake',client_secret:'fake'},{fetcher});
  invalidateToken(fetcher);
  deliver(Response.json({token_type:'Bearer',access_token:'unused',expires_in:1000}));
  await assert.rejects(result,/변경/);
});

test('the packaged CLI also starts from a symlinked installation path',async t=>{
  const {mkdtemp,symlink,rm} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {execFileSync} = await import('node:child_process');
  const path = await mkdtemp(join(tmpdir(),'paper-app-link-'));
  t.after(()=>rm(path,{recursive:true,force:true}));
  const entry = join(path,'trade.js');
  await symlink(new URL('../apps/cli/trade.js',import.meta.url),entry);
  const orders=JSON.parse(execFileSync(process.execPath,[entry,'orders'],{env:{...process.env,NEWS_DB:join(path,'orders.sqlite')}}));
  assert.deepEqual(orders,[]);
});

test('held assets explain the executed score and archived articles after correction and expiry',async t=>{
  const store=database(t), engine=new OrderEngine(store,undefined,()=>at);
  const symbol='005930';
  const feed={publisher:'매체',url:'https://example.org/rss'};
  for (const [i,[title,score,sourceType]] of [
    ['기업 계약',7000,'DIRECT'],['산업 수요',1000,'SECTOR']
  ].entries()) {
    const item={title,text:title,url:'https://example.org/'+i,published:at,kind:'BODY'};
    store.ingest(feed,[item],{etag:null,modified:null},i,at);
    store.finish(store.claim(at),{signals:[{symbol,score,status:'VERIFIED',sourceType,
      sector:sourceType === 'SECTOR' ? '반도체' : undefined,quote:title,reason:'당시 분석'}]},null,at);
  }
  const market={prices:async()=>({[symbol]:mark}),session:async()=>({start:at-1000,end:at+60000})};
  const [order]=await runSignals(engine,undefined,{orderWon:400000},market);
  assert.equal(order.state,'FILLED');
  const options={prices:market.prices,now:()=>at};
  const [holding]=(await portfolio(store,options)).positions;
  assert.equal(holding.actualWeightBp,400n);
  assert.equal(holding.decision.score,0.8);
  assert.equal(holding.decision.targetBp,'1600');
  assert.deepEqual(holding.decision.bindingLimits,['주문당 한도']);
  assert.deepEqual(holding.decision.evidence.map(s=>[s.title,s.sourceType,s.reason,s.url]),[
    ['기업 계약','DIRECT','당시 분석','https://example.org/0'],['산업 수요','SECTOR','당시 분석','https://example.org/1']
  ]);
  store.reanalyze(1);
  store.finish(store.claim(at),{signals:[{symbol,score:-9000,status:'VERIFIED',quote:'정정 결과'}]},null,at);
  const [later]=(await portfolio(store,{prices:async()=>({}),now:()=>at+2*day})).positions;
  assert.equal(later.actualWeightBp,null);
  assert.deepEqual(later.decision,holding.decision);
  engine.enqueue({id:'manual',symbol,side:'BUY',shares:'1',price:'80000'});
  await engine.advance('manual');
  assert.equal((await portfolio(store,options)).positions[0].decision,null);
});

test('legacy averaged scores and missing evidence remain distinguishable on a capped sell',async t=>{
  const store=database(t), engine=new OrderEngine(store,undefined,()=>at);
  const symbol='005930';
  engine.enqueue({id:'seed',symbol,side:'BUY',shares:'20',price:'80000'});
  await engine.advance('seed');
  const signalId='42/1/'+symbol;
  store.scores=()=>[{symbol,evidence:[{signalId}]}];
  const plan={asOf:at,targetBp:'0',score:{sum:'-4000',count:'2',signalIds:[signalId]},
    limits:{symbolBp:'2000'},bindingLimits:['주문당 한도'],targetShares:'0',heldShares:'20',orderShares:'12'};
  engine.enqueue({id:'sale',symbol,side:'SELL',shares:'12',price:'80000'},
    {session:{start:at-1000,end:at+60000},marks:{[symbol]:mark},account:store.paperAccount(),plan});
  await engine.advance('sale');
  const [row]=(await portfolio(store,{prices:async()=>({[symbol]:mark}),now:()=>at})).positions;
  assert.deepEqual([row.shares,row.actualWeightBp,row.decision.score,row.decision.targetBp],[8n,640n,-0.2,'0']);
  assert.deepEqual(row.decision.evidence,[{id:signalId,available:false}]);
});

test('trading policy CLI saves caps and selected sectors for the account and rejects invalid values',async t=>{
  const {mkdtemp,rm,writeFile} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {execFileSync} = await import('node:child_process');
  const dir=await mkdtemp(join(tmpdir(),'paper-policy-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=join(dir,'news.json');
  await writeFile(config,JSON.stringify({feeds:[],stocks:{'005930':['삼성전자']},limits:{symbolBp:1250}}));
  const cli=(...args)=>JSON.parse(execFileSync(process.execPath,['apps/cli/trade.js',...args],
    {env:{...process.env,NEWS_CONFIG:config,NEWS_DB:join(dir,'policy.sqlite')},stdio:['ignore','pipe','pipe']}));
  assert.equal(cli('policy').limits.symbolBp,'1250');
  assert.deepEqual(cli('sectors').sectors,[{id:'sector:hbm',name:'HBM',count:1}]);
  const request={limits:{symbolBp:'650',stocksBp:'7000',minCashBp:'2400',orderWon:'150000'},buySectors:['sector:hbm']};
  assert.deepEqual(cli('set-policy',JSON.stringify(request)),request);
  assert.deepEqual(cli('policy'),request);
  assert.throws(()=>cli('set-policy','{"limits":{"symbolBp":10001}}'));
  assert.deepEqual(cli('policy'),request);
});
