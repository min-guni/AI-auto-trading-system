import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NewsStore } from '../src/adapters/store.js';
import { pollFeed, parseFeed, canonicalUrl } from '../src/news/feed.js';
import { verify, aggregate } from '../src/engines/analysis/score.js';
import { analyzePending } from '../src/news/engine.js';
import { listingSectors } from '../src/engines/analysis/sectors.js';

const file = name => readFileSync(new URL('../'+name,import.meta.url),'utf8');
const xml = file('fixtures/sample.xml');
const raw = JSON.parse(file('fixtures/sample-analysis.json'));
const stocks = { '005930': ['삼성전자'], '005380': ['현대자동차', '현대차'] };
const feed = { publisher:'테스트',url:'https://example.org/feed' };
const item = parseFeed(Buffer.from(xml),feed.url)[0];
const now = item.published+1000;
const open = t => { const store = new NewsStore(':memory:'); t.after(() => store.close()); return store; };
const ingest = (store, items=[item], meta=feed) => store.ingest(meta,items,{etag:'a',modified:null},store.checkpoint(meta.url)?.revision??0,now);
const analyze = async () => ({ raw,analyzer:'fixture' });
const check = (signal, article=item) => verify({ ...raw,signals:[{...raw.signals[0],...signal}] },article,stocks).signals[0];

test('a parsed RSS excerpt contributes its verified score to the account engine', async t => {
  const store=open(t);
  await pollFeed(store,feed,{now:()=>now,fetcher:async()=>new Response(xml)});
  await analyzePending(store,stocks,{now:()=>now,analyze});
  const [row]=store.scores(now);
  assert.equal(row.mean,0.75);
  assert.equal(row.evidence[0].kind,'EXCERPT');
});
test('canonical URL preserves article identifiers', () => {
  assert.equal(canonicalUrl('HTTPS://EXAMPLE.org:443/a?id=9&utm_medium=b#p'),'https://example.org/a?id=9');
  assert.equal(canonicalUrl('javascript:alert(1)'),null);
});
test('Atom honours alternate links, embedded body and missing publication date', () => {
  const atom='<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>abc</id><title>title</title><link rel="self" href="/x"/><link href="/article"/><content type="html">&lt;p&gt;text&lt;/p&gt;</content><updated>2026-12-01T00:00:00Z</updated></entry></feed>';
  const [a]=parseFeed(Buffer.from(atom),feed.url);
  assert.deepEqual([a.url,a.kind,a.text,a.published],['https://example.org/article','BODY','text',null]);
});
test('malformed feed keeps last checkpoint, conditional 304 skips work', async t => {
  const store=open(t);
  const request = fetcher => pollFeed(store,feed,{ fetcher,now:()=>now });
  await request(async()=> new Response(xml,{headers:{etag:'v1'}}));
  await assert.rejects(request(async()=> new Response('<rss>',{headers:{etag:'v2'}})),/RSS_PARSE/);
  assert.equal(store.checkpoint(feed.url).etag,'v1');
  const res=await request(async(_,opts)=>{
    assert.equal(opts.headers['if-none-match'],'v1');
    return new Response(null,{status:304});
  });
  assert.equal(res.articles,0);
  assert.equal(store.history().length,1);
});
test('reprint, alternate GUID and duplicate feed yield one event score', async t=>{
  const store=open(t);
  ingest(store);
  ingest(store,[{...item,guid:'alias'}],{...feed,url:feed.url+'2'});
  ingest(store,[{...item,url:item.url+'-copy',guid:'copy'}],{publisher:'다른 매체',url:'https://copy.org/rss'});
  await analyzePending(store,stocks,{now:()=>now,analyze});
  assert.equal(store.scores(now)[0].count,1);
  assert.equal(store.scores(item.published+86400000).length,0);
});
test('late completion of prior version cannot reactivate corrected score', async t=>{
  const store=open(t); ingest(store);
  const first=store.claim(now);
  ingest(store,[{...item,text:'삼성전자는 공급계약을 해지했다.'}]);
  assert.equal(store.finish(first,verify(raw,item,stocks),null,now),'SUPERSEDED');
  assert.deepEqual(store.scores(now),[]);
  await analyzePending(store,stocks,{ now:()=>now, analyze:async()=>{throw new Error('CLI_FAILED');} });
  assert.deepEqual(store.scores(now),[]);
  assert.equal(store.history()[0].state,'RETRY_WAIT');
});
test('expired lease prevents duplicate effects after another process resumes', t=>{
  const store=open(t); ingest(store);
  const old=store.claim(now);
  assert.equal(store.claim(now+1),undefined);
  const recovered=store.claim(now+180000);
  assert.equal(store.finish(old,{},null,now+180000),'LEASE_LOST');
  assert.equal(store.finish(recovered,verify(raw,item,stocks),null,now+180001),'DONE');
  assert.equal(store.scores(now+180001)[0].count,1);
});
test('blocked analyzer can resume; missing dates and titles alone are read only', async t=>{
  const store=open(t);
  ingest(store,[item,{...item,url:item.url+'2',guid:'2',text:'',published:null}]);
  const first=await analyzePending(store,stocks,{now:()=>now,analyze:async()=>{throw Object.assign(new Error('LOGIN'),{blocked:true});}});
  assert.equal(first[0].state,'BLOCKED'); assert.equal(store.unblock(),1);
  await analyzePending(store,stocks,{now:()=>now,analyze});
  assert.equal(store.scores(now).length,1);
  assert.equal(store.history()[0].state,'READ_ONLY');
});
test('reject fabricated quotes, direction contradictions, foreign companies and low confidence',()=>{
  assert.equal(check({quote:'삼성전자는 5조 원 규모의 계약을 체결했다.'}).score,null);
  assert.equal(check({direction:'NEGATIVE'}).status,'NEEDS_REVIEW');
  assert.equal(check({symbol:'005380'}).score,null);
  assert.equal(check({symbol:'999999'}).status,'UNSUPPORTED');
  assert.equal(check({confidence:69}).status,'LOW_CONFIDENCE');
  assert.equal(check({}, {...item,kind:'BODY'}).score,8000);
  assert.throws(()=>check({confidence:0.8}),/INVALID_MODEL_OUTPUT/);
});
test('Codex can propose a listed company without a configured alias and only a grounded match is scored',async t=>{
  const store=open(t);
  const listed={'005380':['현대자동차'],'005930':['삼성전자']};
  const articles=[
    ['삼전(005930)은 신규 공급계약을 체결했다.','005930','VERIFIED'],
    ['현차는 새 공급계약을 체결했다.','005380','NEEDS_REVIEW'],
    ['어느상장사(005380)는 흑자 전환했다.','005930','NEEDS_REVIEW'],
    ['미상장사(999999)는 흑자 전환했다.','999999','UNSUPPORTED']
  ];
  ingest(store,articles.map(([text],i)=>({...item,guid:'discovery-'+i,url:feed.url+'/discovery-'+i,
    title:`기사 ${i}`,text,kind:'BODY'})));
  const runs=await analyzePending(store,listed,{now:()=>now,analyze:async (article,candidates)=>{
    assert.deepEqual(candidates,{});
    const [,symbol]=articles.find(([text])=>text===article.text);
    return {analyzer:'fixture',raw:{...raw,signals:[{...raw.signals[0],quote:article.text,symbol}]}};
  }});
  assert.equal(runs.length,articles.length);
  const byQuote=new Map(store.history().map(entry=>[entry.analysis.signals[0].quote,entry.analysis.signals[0]]));
  assert.equal(store.history(1)[0].analysis.signals[0].symbol,'999999');
  assert.equal(store.history(1).length,1);
  for (const [quote,symbol,status] of articles) {
    assert.equal(byQuote.get(quote).symbol,symbol);
    assert.equal(byQuote.get(quote).status,status);
  }
  const [row]=store.scores(now,listed);
  assert.equal(row.symbol,'005930');
  assert.equal(row.evidence[0].identity,'QUOTED_TICKER');
  assert.equal(store.scores(now,listed).length,1);
});
test('an explicit ticker cannot override a conflicting company name',()=>{
  const text='현대차(005930)는 공급계약을 체결했다.';
  assert.equal(check({quote:text},{...item,text}).status,'NEEDS_REVIEW');
});
test('article context identifies previously skipped companies and service sectors without a name, ticker or event keyword match',async t=>{
  const store=open(t);
  const title='갤럭시 스마트폰을 만드는 회사';
  const event='이 회사가 2조 원 규모의 자사주 매입을 결정했다.';
  const sector='국내 손보사의 자동차보험 손해율이 5%포인트 낮아지며 비용 부담이 개선됐다.';
  const wrong='그 회사는 인허가를 철회했다.';
  const listed={'005930':['삼성전자'],'000810':['삼성화재'],'005380':['현대자동차']};
  const topics=listingSectors([['000810','삼성화재','KOSPI','손해 보험업','자동차보험']]);
  const inputs=[
    [title,event,'삼성전자',true,event,'SUPPORTED',title],
    ['손보 업계 지표',sector,'손해 보험업',false,sector,'SUPPORTED',sector],
    ['인가 소식',wrong,'005380',true,wrong,'CONTRADICTED',wrong],
    ['진위 확인','해당 회사는 공장을 짓고 있다.','005380',true,'해당 회사는 공장 20곳을 짓고 있다.','SUPPORTED',wrong]
  ];
  ingest(store,inputs.map(([title,text],i)=>({...item,title,text,guid:'context-'+i,url:feed.url+'/context-'+i,kind:'BODY'})));
  await analyzePending(store,listed,{topics,now:()=>now,analyze:async (article,candidates)=>{
    assert.deepEqual(candidates,{});
    const [, ,symbol,direct,quote]=inputs.find(([title])=>title===article.title);
    return {raw:{scope:direct?'STOCK':'SECTOR',summary:article.text,signals:[{...raw.signals[0],symbol,direct,quote}]},analyzer:'fixture'};
  },review:async(article,cases)=>{
    assert.equal(cases.length,1);
    const [, , , , ,verdict,identityQuote]=inputs.find(([title])=>title===article.title);
    return {reviews:[{id:cases[0].id,verdict,identityQuote,reason:'기사 문맥을 대조'}]};
  }});
  const results=store.scores(now,listed,topics);
  assert.deepEqual(results.map(row=>[row.symbol,row.mean]),[['005930',0.8],['000810',0.24]]);
  assert.equal(results[0].evidence[0].identityField,'title');
  assert.equal(results[1].evidence[0].sector,'sector:kind-industry:손해 보험업');
  const [fabricated,contradicted]=store.history();
  assert.equal(fabricated.analysis.signals[0].status,'INSUFFICIENT_EVIDENCE');
  assert.equal(contradicted.analysis.signals[0].reviewVerdict,'CONTRADICTED');
});
test('different wording about the same reported contract merges but a changed counterparty remains separate',t=>{
  const store=open(t);
  const source='삼성전자는 네이버와 2조 원 규모의 신규 반도체 장기 공급계약을 체결했다.';
  const reprint='삼성전자는 네이버와 2조 원 규모의 신규 반도체 장기 공급계약을 체결했다고 밝혔다.';
  ingest(store,[source,reprint,reprint.replace('네이버','카카오')].map((text,i)=>({...item,
    title:'삼성전자 장기 공급계약 체결',text,url:feed.url+'/contract-'+i,guid:'contract-'+i})));
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM articles').get().total,3);
  assert.equal(store.history().length,2);
});
test('both exact integer boundaries are inclusive',()=>{
  for(const [scores,band] of [[[7000,-3000],'POSITIVE'],[[-7000,3000],'NEGATIVE'],[[6999,-3000],'HOLD']]){
    const rows=scores.map(score=>({ analysis:{signals:[{symbol:'x',score,status:'VERIFIED'}]} }));
    assert.equal(aggregate(rows)[0].band,band);
  }
});
test('pending work and checkpoint survive reopening the database', async()=>{
  const dir=mkdtempSync(join(tmpdir(),'news-test-'));
  try{
    const path=join(dir,'work.sqlite');
    const writer=new NewsStore(path); ingest(writer); writer.close();
    const reader=new NewsStore(path);
    try { assert.equal(reader.checkpoint(feed.url).etag,'a');
      await analyzePending(reader,stocks,{now:()=>now,analyze});
      assert.equal(reader.scores(now)[0].sum,'7500');
    } finally {reader.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('an edited syndicated copy cannot overwrite the representative correction', async t=>{
  const store=open(t); ingest(store);
  const copy={...item,url:item.url+'-copy',guid:'copy'};
  ingest(store,[copy]);
  const correction={...item,text:'삼성전자는 공급계약을 해지했다.'};
  ingest(store,[correction]);
  ingest(store,[{...copy,text:item.text+' 재전재 기사.'}]);
  assert.equal(store.claim(now).text,correction.text);
});
test('an earlier company in a sentence is insufficient evidence for the acting company',()=>{
  const text='삼성전자는 거래처가 공급계약을 체결했다고 밝혔다.';
  assert.equal(check({quote:text},{...item,text}).score,null);
});
test('same publisher item with non-zoned date never becomes an active signal',()=>{
  const local=xml.replace('Fri, 04 Dec 2026 00:57:00 GMT','2026-12-04 09:57:00');
  assert.equal(parseFeed(Buffer.from(local),feed.url)[0].published,null);
});
test('a publisher restamping identical content cannot extend the 24-hour score window', async t=>{
  const store=open(t); ingest(store);
  await analyzePending(store,stocks,{now:()=>now,analyze});
  ingest(store,[{...item,published:now+3600000}]);
  assert.equal(store.history().length,1);
  assert.deepEqual(store.scores(item.published+86400000),[]);
});
test('overlapping feed polls keep the committed checkpoint, contradictory identifiers stay separate', t=>{
  const store=open(t); ingest(store,[item,{...item,url:item.url+'B',guid:'B',title:'다른 사건'}]);
  assert.equal(store.ingest(feed,[],{etag:'stale',modified:null},0,now).superseded,true);
  ingest(store,[{...item,guid:'B'}]);
  assert.equal(store.history().length,2);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM conflicts').get().n,1);
});
test('three interrupted leases reach a terminal state', t=>{
  const store=open(t); ingest(store);
  for(let i=0;i<3;i++)assert.ok(store.claim(now+180000*i));
  assert.equal(store.claim(now+180000*3),undefined);
  assert.equal(store.history()[0].error,'LEASE_EXHAUSTED');
});
