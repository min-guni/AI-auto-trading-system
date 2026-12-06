import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { NewsStore } from '../src/adapters/store.js';
import { loadUniverse } from '../src/news/universe.js';
import { analyzePending } from '../src/news/engine.js';
import { companyMatcher } from '../src/news/company_names.js';
import { livePreview } from '../src/engines/allocation/live.js';
import { tossAccessToken, tossPrices } from '../src/adapters/toss.js';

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
  const result = await livePreview({ scores, stocks, account:{cashWon:9600000,positions:{'0175C0':5}},
    getPrices:async codes => { assert.deepEqual(codes,['0175C0']); return {'0175C0':mark}; }, now:()=>now });
  const [p] = result.previews;
  assert.deepEqual([result.mode,p.action,p.orderShares,p.orderWon,p.brokerQuote],['live','BUY',15n,1200000n,mark]);
});

test('live sale requests only its target, and stale or absent broker prices cannot create an order', async () => {
  const scores = [{symbol:'0175C0',band:'NEGATIVE',evidence:[{event:1,version:1,signalId:'1/1/0175C0',published:now,score:-8000}]}];
  for (const [quote, shares] of [[mark,12n],[{...mark,timestamp:null},0n],[undefined,0n],[{...mark,timestamp:now-60001},0n]]) {
    const result = await livePreview({ scores, stocks, symbol:'0175C0', account:{cashWon:20,positions:{'0175C0':20,'000660':2}},
      limits:{orderWon:1000000}, now:()=>now, getPrices:async codes => {
        assert.deepEqual(codes,['0175C0']); return {'0175C0':quote};
      } });
    const [p] = result.previews;
    assert.equal(p.orderShares,shares);
    assert.equal(p.equityWon,null);
    if (!shares) assert.ok(p.quoteReason);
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
  const empty = await livePreview({stocks,scores:[],account:{cashWon:10000000,positions:{}}});
  assert.deepEqual(empty.previews,[]);
  assert.ok(empty.reason);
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
