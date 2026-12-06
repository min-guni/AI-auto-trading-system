import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { publisherReader } from '../../src/adapters/publisher.js';
import { loadJSON, loadNewsConfig, openNewsStore } from '../../src/news/runtime.js';
import { collect, analyzePending } from '../../src/news/engine.js';
import { loadUniverse } from '../../src/news/universe.js';

const resource = path => new URL('../../'+path,import.meta.url);
const print = data => console.log(JSON.stringify(data,null,2));
async function main() {
  const command = process.argv[2] ?? 'help';
  if (!['collect','analyze','run','watch','scores','universe','history','reanalyze','unblock','demo'].includes(command)) {
      console.log('npm run news -- collect | analyze | run | watch | scores | universe | history [COUNT] | reanalyze EVENT | unblock | demo');
    if (command !== 'help') process.exitCode = 1;
    return;
  }
  const limit = Number(process.argv[3] ?? 10);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('분석 건수는 양의 정수여야 합니다.');
  const store = await openNewsStore(command === 'demo' ? ':memory:' : undefined);
  try {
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
      return print(store.scores(Date.now(),stocks,sectors));
    }
    if (command === 'history') return print(store.history(process.argv[3] ? limit : undefined));
    if (command === 'reanalyze') {
      if (!process.argv[3]) throw new Error('사건 ID가 필요합니다.');
      return print({ event:limit,version:store.reanalyze(limit) });
    }
    if (command === 'unblock') return print({ requeued:store.unblock() });
    let feedKey, readArticle;
    do {
      const config = await loadNewsConfig();
      const nextKey = JSON.stringify(config.feeds);
      if (feedKey !== nextKey) {
        feedKey = nextKey;
        readArticle = publisherReader(config.feeds);
      }
      let failed = false;
      if (command !== 'analyze') {
        const rows = await collect(store,config.feeds);
        print(rows);
        failed = rows.some(row => row.error);
      }
      if (command !== 'collect') {
        try {
          const { stocks,sectors } = await loadUniverse(store, config);
          const jobs = await analyzePending(store,stocks,{ limit,readArticle,topics:sectors });
          print(jobs);
          failed ||= jobs.some(job => job.error);
        } catch (error) {
          if (command !== 'watch') throw error;
          console.error(error.message);
          failed = true;
        }
      }
      if (command === 'watch') await delay(300000);
      else if (failed) process.exitCode = 1;
    } while (command === 'watch');
  } finally { store.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode=1; });
