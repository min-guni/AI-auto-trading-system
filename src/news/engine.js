import { pollFeed, digest } from './feed.js';
import { verify } from '../engines/analysis/score.js';
import { analyzeWithCodex } from '../adapters/codex.js';
import { companyMatcher } from './company_names.js';

export async function analyzePending(store, stocks, { analyze = analyzeWithCodex, limit = 10, now = Date.now, readArticle } = {}) {
  const results = [];
  const mentioned = companyMatcher(stocks);
  const dictionary = digest(JSON.stringify(stocks));
  store.queueForDictionary(dictionary, now());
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
        const candidates = mentioned(job.title + '\n' + input.text);
        if (Object.keys(candidates).length) {
          const { raw, analyzer } = await analyze(article,candidates);
          result = { ...verify(raw,article,candidates,mentioned), analyzer };
        } else {
          result = { scope:'OTHER', signals:[], summary:'입력에서 상장사명·별칭을 찾지 못함', analyzer:'name-match' };
        }
        Object.assign(result, { contract:1, source:input.status, kind:input.kind, dictionary,
          inputHash:digest(JSON.stringify([job.title,input.kind,input.text])) });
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
