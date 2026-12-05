import { pollFeed, digest } from './feed.js';
import { verify } from '../engines/analysis/score.js';
import { analyzeWithCodex } from '../adapters/codex.js';

export async function analyzePending(store, stocks, { analyze = analyzeWithCodex, limit = 10, now = Date.now, readArticle } = {}) {
  const results = [];
  for (let index = 0; index < limit; index++) {
    const job = store.claim(now());
    if (!job) break;
    let result, failure;
    try {
      let input = store.savedInput(job);
      if (!input) {
        const obtained = readArticle ? await readArticle(job,store.sourceUrls(job.url)) :
          { kind:job.kind,text:job.text,status:'FEED_INPUT' };
        input = store.saveInput(job,{ ...obtained,text:obtained.text.normalize('NFC').replace(/\s+/gu,' ').trim() },now());
      }
      if (!input.text) {
        result = { scope:'TITLE_ONLY',signals:[],source:input.status };
      } else {
        const article = { ...job,...input };
        const { raw, analyzer } = await analyze(article,stocks);
        result = { ...verify(raw,article,stocks), analyzer, contract:1, source:input.status, kind:input.kind,
            dictionary:digest(JSON.stringify(stocks)), inputHash:digest(JSON.stringify([job.title,input.kind,input.text])) };
      }
    } catch (error) { failure = error; }
    const state = store.finish(job,result,failure,now());
    results.push({ event:job.event, version:job.version, state, ...(failure && { error:failure.message }) });
    if (failure?.blocked) break;
  }
  return results;
}

export async function collect(store, feeds, options) {
  const results = [];
  for (const feed of feeds) {
    try { results.push({ feed:feed.url, ...await pollFeed(store,feed,options) }); }
    catch (error) { results.push({ feed:feed.url, error:error.cause?.code ?? error.message }); }
  }
  return results;
}
