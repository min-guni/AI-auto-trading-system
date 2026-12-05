import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { publisherReader } from '../../src/adapters/publisher.js';
import { NewsStore } from '../../src/adapters/store.js';
import { collect, analyzePending } from '../../src/news/engine.js';

const load = async path => JSON.parse(await readFile(path,'utf8'));
const resource = path => new URL('../../'+path,import.meta.url);
const print = data => console.log(JSON.stringify(data,null,2));
async function main() {
  const command = process.argv[2] ?? 'help';
  if (!['collect','analyze','run','watch','scores','history','reanalyze','unblock','demo'].includes(command)) {
    console.log('npm run news -- collect | analyze | run | watch | scores | history | reanalyze EVENT | unblock | demo');
    if (command !== 'help') process.exitCode = 1;
    return;
  }
  const config = await load(process.env.NEWS_CONFIG || resource('config/news.json'));
  const limit = Number(process.argv[3] ?? 10);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('분석 건수는 양의 정수여야 합니다.');
  const path = command === 'demo' ? ':memory:' : process.env.NEWS_DB ||
    join(homedir(),'Library','Application Support','news-paper-trading','news.sqlite');
  if (path !== ':memory:') await mkdir(dirname(path),{ recursive:true,mode:0o700 });
  const store = new NewsStore(path);
  try {
    if (command === 'demo') {
      const now = () => Date.parse('2026-12-04T01:00:00Z');
      const feed = { publisher:'가상',url:'https://example.org/feed' };
      const xml = await readFile(resource('fixtures/sample.xml'));
      const raw = await load(resource('fixtures/sample-analysis.json'));
      await collect(store,[feed],{ now, fetcher:async () => new Response(xml) });
      await analyzePending(store,config.stocks,{ now, analyze:async () => ({ raw,analyzer:'fixture' }) });
      return print({ mode:'fixture',scores:store.scores(now()) });
    }
    if (command === 'scores') return print(store.scores(Date.now(),config.stocks));
    if (command === 'history') return print(store.history());
    if (command === 'reanalyze') {
      if (!process.argv[3]) throw new Error('사건 ID가 필요합니다.');
      return print({ event:limit,version:store.reanalyze(limit) });
    }
    if (command === 'unblock') return print({ requeued:store.unblock() });
    const readArticle = publisherReader(config.feeds);
    do {
      let failed = false;
      if (command !== 'analyze') {
        const rows = await collect(store,config.feeds);
        print(rows);
        failed = rows.some(row => row.error);
      }
      if (command !== 'collect') {
        const jobs = await analyzePending(store,config.stocks,{ limit,readArticle });
        print(jobs);
        failed ||= jobs.some(job => job.error);
      }
      if (command === 'watch') await delay(300000);
      else if (failed) process.exitCode = 1;
    } while (command === 'watch');
  } finally { store.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode=1; });
