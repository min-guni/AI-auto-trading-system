import { readFeed, digest } from './feed.js';
import { dictionaryVersion, mentionedSectors } from '../engines/analysis/sectors.js';
import { verify, verifyWithReview } from '../engines/analysis/score.js';
import { analyzeWithCodex, reviewWithCodex } from '../adapters/codex.js';
import { companyMatcher } from './company_names.js';

export async function analyzePending(store, stocks, {
  analyze = analyzeWithCodex, review = analyze === analyzeWithCodex ? reviewWithCodex : undefined,
  limit = 10, now = Date.now, readArticle, topics
} = {}) {
  const results = [];
  const mentioned = companyMatcher(stocks);
  const dictionary = dictionaryVersion(stocks,topics);
  const industries = topics?.filter(topic=>topic.relation === 'KIND_INDUSTRY').map(topic=>topic.name) ?? [];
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
        const text = job.title + '\n' + input.text;
        const candidates = mentioned(text);
        const sectors = mentionedSectors(text,stocks,topics);
        article.sectors = sectors.map(({id,name,terms})=>({id,name,terms}));
        article.industries = industries;
        if (!store.renew(job,now())) throw new Error('LEASE_LOST');
        const { raw, analyzer } = await analyze(article,candidates);
        const reviewed = review ? await verifyWithReview(raw,article,stocks,(input,cases)=>{
          if (!store.renew(job,now())) throw new Error('LEASE_LOST');
          return review(input,cases);
        },topics) : verify(raw,article,stocks,mentioned,sectors);
        result = { ...reviewed, analyzer };
        Object.assign(result, { contract:3, source:input.status, kind:input.kind, dictionary,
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
  const batches = [];
  for (const feed of feeds) {
    try { batches.push(await readFeed(store,feed,options)); }
    catch (error) { batches.push({ error:error.cause?.code ?? error.message }); }
  }
  return store.transaction(()=>{
    const newEvents = new Set();
    return batches.map((batch,i)=>{
      const url = feeds[i].url;
      const result = batch.items ? store.registerBatch(batch,newEvents) : batch;
      store.feedResult(url,(options?.now ?? Date.now)(),result.error);
      return {feed:url,...result};
    });
  });
}
