import {pathToFileURL} from 'node:url';
import {runCLI} from '../../src/application/client.js';
import { readFile } from 'node:fs/promises';
import { publisherReader } from '../../src/adapters/publisher.js';
import { loadJSON, loadNewsConfig, openNewsStore } from '../../src/news/runtime.js';
import { collect, analyzePending } from '../../src/news/engine.js';
import { loadUniverse } from '../../src/news/universe.js';

const resource = path => new URL('../../'+path,import.meta.url);
const print = value => ({value});
export async function news(args) {
  const command = args[0] ?? 'help';
  if (!['collect','analyze','run','watch','scores','universe','history','reanalyze','unblock','demo','retention','feeds'].includes(command)) {
    const help = 'news -- collect | analyze | run | watch | scores | universe | history [건수] | reanalyze 사건 | unblock | feeds | retention [일수] | demo';
    if (command === 'help') return print(help);
    throw new Error(help);
  }
  const limit = Number(args[1] ?? 10);
  if (!Number.isSafeInteger(limit) || limit < (command === 'retention' ? 0 : 1)) throw new Error('분석 건수는 양의 정수여야 합니다.');
  const store = await openNewsStore(command === 'demo' ? ':memory:' : undefined);
  try {
    if (command === 'feeds') {
      const config = await loadNewsConfig();
      const status = store.db.prepare('SELECT last_success,attempted,retry,error FROM feed_health WHERE url=?');
      return print(config.feeds.map(({url,publisher})=>({url,publisher,...status.get(url)})));
    }
    if (command === 'retention') return print(args[1] === undefined ? {days:store.retentionDays()} : store.applyRetention(limit));
    if (command === 'demo') {
      const now = () => Date.parse('2026-12-04T01:00:00Z');
      const feed = { publisher:'가상',url:'https://example.org/feed' };
      const xml = await readFile(resource('fixtures/sample.xml'));
      const raw = await loadJSON(resource('fixtures/sample-analysis.json'));
      await collect(store,[feed],{ now, fetcher:async () => new Response(xml) });
      await analyzePending(store,{'005930':['삼성전자']},{ now, analyze:async () => ({ raw,analyzer:'fixture' }) });
      return print({ mode:'fixture',scores:store.scores(now()) });
    }
    if (command === 'universe') {
      const { stocks, sectors, ...metadata } = await loadUniverse(store, await loadNewsConfig());
      return print({ ...metadata, count: Object.keys(stocks).length, sectorCount: sectors?.length });
    }
    if (command === 'scores') {
      const { stocks,sectors } = await loadUniverse(store,await loadNewsConfig());
      return print(store.scores(Date.now(),stocks,sectors).map(row=>({...row,name:stocks[row.symbol]?.[0] ?? row.symbol})));
    }
    if (command === 'history') return print(store.history(args[1] ? limit : undefined));
    if (command === 'reanalyze') {
      if (!args[1]) throw new Error('사건 ID가 필요합니다.');
      return print({ event:limit,version:store.reanalyze(limit) });
    }
    if (command === 'unblock') return print({ requeued:store.unblock() });
    const config = await loadNewsConfig();
    const rows = command === 'analyze' ? [] : await collect(store,config.feeds);
    const jobs = [];
    if (command !== 'collect') {
      const {stocks,sectors} = await loadUniverse(store,config);
      jobs.push(...await analyzePending(store,stocks,{limit,readArticle:publisherReader(config.feeds),topics:sectors}));
    }
    if (store.retentionDays()) store.applyRetention();
    return {value:command === 'collect' ? rows : command === 'analyze' ? jobs : {feeds:rows,jobs},
      failed:[...rows,...jobs].some(row=>row.error)};
  } finally { store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const task = args[0] === 'demo' ? news(args).then(result=>console.log(JSON.stringify(result.value,(_,v)=>typeof v === 'bigint' ? String(v) : v,2))) : runCLI('news',args);
  task.catch(error=>{console.error(error.message);process.exitCode=1;});
}
