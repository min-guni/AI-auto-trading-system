import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { NewsStore } from '../src/adapters/store.js';
import { loadUniverse } from '../src/news/universe.js';
import { analyzePending } from '../src/news/engine.js';
import { companyMatcher } from '../src/news/company_names.js';
import { OrderEngine } from '../src/engines/trading/orders.js';
import { runSignals } from '../src/engines/trading/auto.js';
import { tossAccessToken, tossPrices, tossNxtTradable, tradingSession } from '../src/adapters/toss.js';

const now = Date.parse('2026-12-04T10:00:00+09:00');
const stocks = { '0175C0':['유캐스트'], '034730':['SK'], '000660':['SK하이닉스'] };
const text = '유캐스트는 공급계약을 체결했다.';
const mark = { lastPrice:'80000', currency:'KRW', timestamp:new Date(now).toISOString() };
const feed = { url:'https://example.org/feed', publisher:'가상' };
const item = { title:text, text, url:'https://example.org/news', guid:'A', published:now, kind:'BODY' };
const raw = { scope:'STOCK', summary:text, signals:[{
  symbol:'0175C0', direct:true, direction:'POSITIVE', strength:100, confidence:80,
  quote:text, reason:'공급계약 체결', uncertainty:'이익률 미상'
}] };
function database(t) {
  const store = new NewsStore(':memory:');
  t.after(() => store.close());
  return store;
}

test('KIND import reads all markets and letter codes, caches by Korean date and keeps the good list on error', async t => {
  const store = database(t);
  const rows = [['종목코드','회사명','시장구분','업종','주요제품'],['0175C0','유캐스트','코스닥','통신장비 제조업','통신장비'],
    ['005930','삼성전자','유가','전자부품 제조업','메모리'],['0061P0','에이치스틸','코넥스','철강 제조업','철강판']];
  const html = '<table>' + rows.map(row => '<tr>' + row.map(cell => '<td>'+cell+'</td>').join('') + '</tr>').join('') + '</table>';
  const body = execFileSync('python3', ['-c', 'import sys; sys.stdout.buffer.write(sys.stdin.read().encode("cp949"))'], { input:html });
  let downloads = 0;
  const fetcher = async () => { downloads++; return new Response(body); };
  const config = { aliases:{'005930':['삼성전자','삼전'], '999999':['미상장']} };
  store.saveMarketList('2026-12-04', JSON.stringify([['005930','삼성전자','KOSPI']]));
  const first = await loadUniverse(store,config,{ now, fetcher });
  assert.deepEqual(first.markets, {KOSPI:1,KOSDAQ:1,KONEX:1});
  assert.deepEqual(first.stocks['005930'], ['삼성전자','삼전']);
  assert.deepEqual(first.stocks['0175C0'], ['유캐스트']);
  assert.equal(first.stocks['999999'], undefined);
  assert.ok(first.sectors.find(topic => topic.name === '철강판')?.suppliers['0061P0']);
  await loadUniverse(store,config,{ now:now+1000, fetcher });
  assert.equal(downloads,1);
  const midnight = Date.parse('2026-12-05T00:00:00+09:00');
  await assert.rejects(loadUniverse(store,config,{ now:midnight, fetcher:async()=>new Response('<table>') }), /KIND/);
  assert.equal(store.marketList().day, '2026-12-04');
  await loadUniverse(store,config,{ now:midnight, fetcher });
  assert.equal(downloads,2);
  assert.deepEqual((await loadUniverse(store,{stocks})).stocks, stocks);
});

test('company and subsidiary stay distinct; a name in a longer word is not a second issuer', () => {
  const mentioned = companyMatcher(stocks);
  assert.deepEqual(Object.keys(mentioned('sk하이닉스는 공급계약을 체결했다.')), ['000660']);
  assert.deepEqual(new Set(Object.keys(mentioned('SK와 SK하이닉스의 공시'))), new Set(['034730','000660']));
  assert.deepEqual(mentioned('유캐스트서비스가 발표했다.'), {});
});

test('existing 10-stock analyses are reconsidered and a newly covered issuer reaches live sizing', async t => {
  const store = database(t);
  store.ingest(feed,[item],{etag:null,modified:null},0,now);
  const analyze = async (article, candidates) => {
    assert.deepEqual(Object.keys(candidates), ['0175C0']);
    return { raw, analyzer:'test' };
  };
  await analyzePending(store,{'005930':['삼성전자']},{now:()=>now,analyze:async (article,candidates)=>{
    assert.deepEqual(candidates,{});
    return {raw,analyzer:'test'};
  }});
  assert.equal(store.history()[0].analysis.signals[0].status,'UNSUPPORTED');
  assert.deepEqual(store.scores(now),[]);
  await analyzePending(store,stocks,{now:()=>now,analyze});
  await analyzePending(store,stocks,{now:()=>now,analyze});
  assert.equal(store.history().length,2);
  const scores = store.scores(now,stocks);
  assert.equal(scores[0].symbol,'0175C0');
  const engine = new OrderEngine(store,undefined,()=>now);
  await engine.advance(engine.enqueue({id:'seed',symbol:'0175C0',side:'BUY',shares:'5',price:'80000'}).id);
  const [order] = await runSignals(engine,stocks,{},{
    session:async()=>({start:now-1000,end:now+60000}),
    prices:async codes=>{assert.deepEqual(codes,['0175C0']);return {'0175C0':mark};}
  });
  assert.deepEqual([order.side,order.shares,order.won],['BUY','15','1200000']);
});

test('automatic sale only requests the target and ignores stale or missing prices',async t=>{
  for (const [quote,shares] of [[mark,'12'],[{...mark,timestamp:null},null],[undefined,null],[{...mark,timestamp:now-61000},null]]) {
    const store=database(t),engine=new OrderEngine(store,undefined,()=>now);
    for (const [symbol,qty] of [['0175C0','20'],['000660','2']]) {
      await engine.advance(engine.enqueue({id:symbol,symbol,side:'BUY',shares:qty,price:'80000'}).id);
    }
    store.scores=()=>[{symbol:'0175C0',band:'NEGATIVE',evidence:[{event:1,version:1,signalId:'1/1/0175C0',published:now,score:-8000}]}];
    const [order]=await runSignals(engine,stocks,{orderWon:1000000},{
      session:async()=>({start:now-3600000,end:now+60000}),
      prices:async codes=>{assert.deepEqual(codes,['0175C0']);return {'0175C0':quote};}
    });
    assert.equal(order?.shares ?? null,shares);
    if (order) assert.equal(JSON.parse(order.context).plan.equityWon,null);
  }
});

test('Toss adapter authenticates once and batches the real quote contract without exposing credentials', async t => {
  const previous = Object.fromEntries(['TOSS_ACCESS_TOKEN','TOSS_CLIENT_ID','TOSS_CLIENT_SECRET'].map(k=>[k,process.env[k]]));
  t.after(()=>{ for (const [key,value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key]=value;
  }});
  delete process.env.TOSS_ACCESS_TOKEN;
  process.env.TOSS_CLIENT_ID='test-client'; process.env.TOSS_CLIENT_SECRET='test-secret';
  const calls=[];
  const fetcher=async (url,opts)=>{
    const {pathname,searchParams}=new URL(url);
    calls.push(pathname);
    assert.equal(opts.redirect,'error');
    if (pathname==='/oauth2/token') {
      assert.equal(opts.method,'POST');
      assert.deepEqual(Object.fromEntries(opts.body),{grant_type:'client_credentials',client_id:'test-client',client_secret:'test-secret'});
      return Response.json({token_type:'Bearer',access_token:'test-token',expires_in:3600});
    }
    assert.equal(opts.headers.Authorization,'Bearer test-token');
    const batch=searchParams.get('symbols').split(',');
    assert.ok(batch.length<=200);
    return Response.json({result:batch.map(symbol=>({symbol,...mark}))});
  };
  const symbols = Array.from({length:201},(_,i)=>String(i).padStart(6,'0'));
  const marks = await tossPrices([...symbols,symbols[0]],{fetcher});
  assert.equal(Object.keys(marks).length,201);
  assert.deepEqual(calls,['/oauth2/token','/api/v1/prices','/api/v1/prices']);
  process.env.TOSS_ACCESS_TOKEN='supplied';
  assert.equal(await tossAccessToken(()=>assert.fail()),'supplied');
});

test('quote errors fail closed and an empty live account makes no authentication or price request', async () => {
  const getToken = async ()=>'test';
  for (const response of [new Response('sensitive response',{status:401}),new Response(null,{status:429}),
    Response.json({result:[{symbol:'005930',...mark},{symbol:'005930',...mark}]})]) {
    await assert.rejects(tossPrices(['005930'],{getToken,fetcher:async()=>response}), e => !e.message.includes('sensitive') && /토스증권/.test(e.message));
  }
  assert.deepEqual(Object.keys(await tossPrices([],{getToken:()=>assert.fail()})),[]);
  assert.deepEqual(await runSignals({store:{scores:()=>[]},now:()=>now},stocks,{}, {session:assert.fail,prices:assert.fail}),[]);
});

test('Toss coalesces token issuance, invalidates a denied token and honors the price retry window',async t=>{
  const keys=['TOSS_ACCESS_TOKEN','TOSS_CLIENT_ID','TOSS_CLIENT_SECRET'];
  const before=keys.map(key=>process.env[key]);
  t.after(()=>keys.forEach((key,i)=>{if (before[i] === undefined) delete process.env[key]; else process.env[key]=before[i];}));
  delete process.env.TOSS_ACCESS_TOKEN;
  process.env.TOSS_CLIENT_ID='test-id';
  process.env.TOSS_CLIENT_SECRET='test-secret';
  let tokens=0, prices=0;
  const fetcher=async url => {
    if (new URL(url).pathname === '/oauth2/token') {
      return Response.json({token_type:'Bearer',access_token:'token-'+ ++tokens,expires_in:120});
    }
    return ++prices === 1 ? new Response(null,{status:401}) : new Response(null,{status:429,headers:{'Retry-After':'60'}});
  };
  assert.deepEqual(await Promise.all([tossAccessToken(fetcher),tossAccessToken(fetcher)]),['token-1','token-1']);
  await assert.rejects(tossPrices(['005930'],{fetcher}),/401/);
  assert.equal(await tossAccessToken(fetcher),'token-2');
  await assert.rejects(tossPrices(['005930'],{fetcher}),/429/);
  await assert.rejects(tossPrices(['005930'],{fetcher}),/이후 재시도/);
  assert.deepEqual([tokens,prices],[2,2]);
});

test('articleBody microdata excludes captions, scripts and text outside the body', () => {
  const html = '<div>관련 뉴스</div><div itemprop="articleBody"><figure>사진</figure><p>'+text+
    '</p><script>hidden()</script></div><div>다른 기사</div>';
  const body = execFileSync('python3',['src/adapters/feed_parser.py','article'],{input:html});
  assert.equal(JSON.parse(body),text);
});

test('Toss calendar applies the NXT auction boundary, 20:00 cutoff and holiday',async()=>{
  const date='2026-12-07';
  const at=time=>Date.parse(date+'T'+time+'+09:00');
  const hour=time=>date+'T'+time+'+09:00';
  const regularMarket={startTime:hour('09:00:00'),endTime:hour('15:30:00')};
  const afterMarket={startTime:hour('15:30:00'),singlePriceAuctionEndTime:hour('15:40:00'),endTime:hour('20:00:00')};
  const schedule=integrated=>async(url,options)=>{
    assert.equal(new URL(url).searchParams.get('date'),date);
    assert.equal(options.headers.Authorization,'Bearer test');
    return Response.json({result:{today:{date,integrated}}});
  };
  const open=time=>tradingSession(date,'test',at(time),schedule({regularMarket,afterMarket}));
  assert.equal((await open('15:29:59')).kind,'REGULAR');
  assert.equal(await open('15:30:00'),null);
  assert.equal(await open('15:39:59'),null);
  assert.deepEqual(await open('15:40:00'),{start:at('15:40:00'),end:at('20:00:00'),kind:'NXT_AFTER'});
  assert.equal((await open('19:59:59')).kind,'NXT_AFTER');
  assert.equal(await open('20:00:00'),null);
  assert.equal(await tradingSession(date,'test',at('17:00:00'),schedule({afterMarket:{...afterMarket,singlePriceAuctionEndTime:null}})),null);
  assert.equal(await tradingSession(date,'test',at('17:00:00'),schedule(null)),null);
});

test('NXT selects active KRW listings with confirmed support and no NXT suspension',async()=>{
  const eligible={liquidationTrading:false,nxtSupported:true,nxtTradingSuspended:false};
  const rows=[
    {symbol:'005930',status:'ACTIVE',currency:'KRW',koreanMarketDetail:eligible},
    {symbol:'000660',status:'ACTIVE',currency:'KRW',koreanMarketDetail:{...eligible,nxtSupported:false}},
    {symbol:'373220',status:'ACTIVE',currency:'KRW',koreanMarketDetail:{...eligible,nxtTradingSuspended:true}},
    {symbol:'005380',status:'ACTIVE',currency:'KRW',koreanMarketDetail:{...eligible,nxtTradingSuspended:null}},
    {symbol:'005490',status:'DELISTED',currency:'KRW',koreanMarketDetail:eligible},
    {symbol:'000270',status:'ACTIVE',currency:'KRW',koreanMarketDetail:{...eligible,liquidationTrading:true}},
  ];
  const symbols=[...rows.map(row=>row.symbol),'0175C0'];
  const tradable=await tossNxtTradable(symbols,{getToken:async()=>'test',fetcher:async(url,options)=>{
    assert.equal(new URL(url).pathname,'/api/v1/stocks');
    assert.equal(new URL(url).searchParams.get('symbols'),symbols.join(','));
    assert.equal(options.headers.Authorization,'Bearer test');
    return Response.json({result:rows});
  }});
  assert.deepEqual([...tradable],['005930']);
});
