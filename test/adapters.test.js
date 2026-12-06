import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { publisherReader,canRead } from '../src/adapters/publisher.js';
import { analyzeWithCodex } from '../src/adapters/codex.js';
import { parseFeed } from '../src/news/feed.js';
import { analyzePending } from '../src/news/engine.js';
import { NewsStore } from '../src/adapters/store.js';
import { sameReport } from '../src/news/cluster.js';

const feed={ publisher:'테스트',url:'https://example.org/rss',articleHosts:['example.org'] };
const stocks={'005930':['삼성전자']};
const file=name=>readFileSync(new URL('../fixtures/'+name,import.meta.url),'utf8');
const raw=JSON.parse(file('sample-analysis.json'));
const [item]=parseFeed(Buffer.from(file('sample.xml')),feed.url);
const now=item.published+10000;
const page='<script type="application/ld+json">'+JSON.stringify({'@type':'NewsArticle',articleBody:item.text})+'</script>';
const response=text=>({status:200,text});
test('source-specific allowlist, robots and redirects fall back without traversing untrusted URLs',async()=>{
  const calls=[];
  const read=publisherReader([feed],{pause:async()=>{},read:async url=>{
    calls.push(url.pathname);
    return url.pathname==='/robots.txt'?response('User-agent: *\nDisallow: /private*'): {status:302,text:''};
  }});
  assert.equal((await read({...item,url:'https://other.org/test'},[feed.url])).status,'FEED_EXCERPT');
  assert.equal((await read(item,['https://unrelated.example/rss'])).status,'FEED_EXCERPT');
  assert.equal((await read({...item,url:'https://example.org/private/1'},[feed.url])).status,'ROBOTS_DENIED');
  assert.deepEqual(calls,['/robots.txt']);
  assert.equal((await read(item,[feed.url])).status,'BODY_UNAVAILABLE');
  assert.equal(calls.length,2);
  assert.equal(canRead('User-agent: *\nDisallow: /a*cd$',new URL('https://example.org/abcd')),false);
});
test('allowed article redirects check the destination robots policy before reading it',async()=>{
  const hits=[];
  const publisher={...feed,articleHosts:['example.org','articles.example.org']};
  const read=publisherReader([publisher],{pause:async()=>{},read:async url=>{
    hits.push(url.host+url.pathname);
    if (url.pathname==='/robots.txt') return response('User-agent: *\nDisallow: /private');
    if (url.host==='articles.example.org') return response(page);
    return {status:302,location:url.pathname==='/elsewhere' ? 'https://outside.example.org/news' : 'https://articles.example.org/news'};
  }});
  assert.equal((await read({...item,url:'https://example.org/main'},[feed.url])).text,item.text);
  assert.deepEqual(hits,['example.org/robots.txt','example.org/main','articles.example.org/robots.txt','articles.example.org/news']);
  assert.equal((await read({...item,url:'https://example.org/elsewhere'},[feed.url])).status,'ARTICLE_REDIRECT_DENIED');
  assert.equal(hits.at(-1),'example.org/elsewhere');
});
test('representative HTML body is used, retained across retries, and traced correctly in scores',async t=>{
  const store=new NewsStore(':memory:');t.after(()=>store.close());
  store.ingest(feed,[item],{etag:null,modified:null},0,now);
  let requests=0;
  const readArticle=publisherReader([feed],{pause:async()=>{}, read:async url=>{
    requests++;return response(url.pathname==='/robots.txt'?'User-agent: *\nDisallow:':page);
  }});
  await analyzePending(store,stocks,{now:()=>now,readArticle,analyze:async()=>{throw new Error('temporary');}});
  await analyzePending(store,stocks,{now:()=>now+35000,readArticle,analyze:async article=>{
    assert.equal(article.kind,'BODY');return {raw,analyzer:'fixture'};
  }});
  assert.equal(requests,2);assert.equal(store.scores(now+35000)[0].mean,0.8);
  assert.equal(store.scores(now+35000)[0].evidence[0].kind,'BODY');
  assert.deepEqual(store.scores(now+35000,{}),[]);
  assert.equal(store.reanalyze(1),2);assert.deepEqual(store.scores(now+35000),[]);
});
test('late reprint of superseded evidence and editorial title variation never revive a prior signal',t=>{
  const store=new NewsStore(':memory:');t.after(()=>store.close());
  store.ingest(feed,[item],{etag:null,modified:null},0,now);
  store.ingest(feed,[{...item,text:'삼성전자는 공급계약을 해지했다.'}],{etag:null,modified:null},1,now);
  store.ingest(feed,[{...item,title:item.title+' 종합',url:item.url+'2',guid:'copy'}],{etag:null,modified:null},2,now);
  assert.equal(store.history().length,2);
  assert.equal(sameReport(item,{...item,title:item.title+' 취소'}),false);
});
test('unsupported XML and XML with DTD are rejected',()=>{
  for(const xml of ['<html/>','<!DOCTYPE rss><rss><channel/></rss>'])
    assert.throws(()=>parseFeed(Buffer.from(xml),feed.url),/RSS_PARSE/);
});
async function fakeCli(t,main) {
  const path=await mkdtemp(join(tmpdir(),'news-cli-test-'));t.after(()=>rm(path,{recursive:true,force:true}));
  const binary=join(path,'codex');
  await writeFile(binary,'#!/usr/bin/env node\n'+main,{mode:0o700});
  return binary;
}
const setup=`const args=process.argv.slice(2);
if(args[0]==='--version'){console.log('codex-cli 0.144.6');process.exit(0);}
if(args[0]==='login'){console.error('Logged in using ChatGPT');process.exit(0);}
if(args[0]==='features'){for(let i=2;i<args.length;i+=2)console.log(args[i+1]+' stable false');process.exit(0);}`;
test('CLI subprocess uses stdin, isolated settings, structured output and no inherited API key',async t=>{
  const binary=await fakeCli(t,setup+`
    const fs=require('node:fs');
    if(!args.includes('--ignore-user-config') || !args.includes('read-only') || !args.includes('shell_tool')
      || !args.includes('--ephemeral') || args.includes('삼성전자') || process.env.OPENAI_API_KEY)process.exit(9);
    if(!fs.readFileSync(0,'utf8').includes('삼성전자'))process.exit(8);
    fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(`+JSON.stringify(raw)+`));
    console.log(JSON.stringify({type:'turn.completed'}));`);
  const result=await analyzeWithCodex(item,stocks,binary);
  assert.deepEqual(result.raw,raw);
});
test('CLI tool event and unrecognized CLI versions block analysis',async t=>{
  const binary=await fakeCli(t,setup+`console.log(JSON.stringify({item:{type:'command_execution'}}));`);
  await assert.rejects(analyzeWithCodex(item,stocks,binary),{message:'CODEX_UNEXPECTED_TOOL',blocked:true});
  const other=await fakeCli(t,"console.log(process.argv[2]==='login'?'Logged in using ChatGPT':'codex-cli unknown');");
  await assert.rejects(analyzeWithCodex(item,stocks,other),{message:'CODEX_UNVERIFIED_VERSION',blocked:true});
});
test('CLI feature mismatch blocks before article input is sent',async t=>{
  const binary=await fakeCli(t,setup.replace("+' stable false'","+' stable true'")+"process.exit(10);");
  await assert.rejects(analyzeWithCodex(item,stocks,binary),{message:'CODEX_FEATURE_POLICY_UNAVAILABLE',blocked:true});
});
