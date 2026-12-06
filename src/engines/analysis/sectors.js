import catalog from '../../../config/sectors.json' with { type:'json' };
import { digest } from '../../news/feed.js';

const weight = 30;
export const defaultSectors = catalog;
const kindSource = 'https://kind.krx.co.kr/corpgeneral/corpList.do?method=loadInitPage';

export function topicKey(value) {
  return value.normalize('NFKC').toUpperCase().replace(/\s+/gu,' ').trim();
}

export function listingSectors(list) {
  const byTerm = new Map();
  const topics = catalog.map(topic => ({ ...topic, suppliers:{...topic.suppliers} }));
  for (const topic of topics) for (const term of topic.terms) byTerm.set(topicKey(term),topic);
  function add(id, name, symbol, relation) {
    let topic = byTerm.get(id);
    if (!topic) {
      topic = { id, name, terms:[name], suppliers:{}, relation };
      byTerm.set(id,topic);
      topics.push(topic);
    }
    topic.suppliers[symbol] ??= kindSource;
  }
  for (const [symbol, , , industry, products] of list) {
    if (industry && industry !== '기타') {
      add('sector:kind-industry:'+topicKey(industry),industry,symbol,'KIND_INDUSTRY');
    }
    // Distribution and component classifications do not prove manufacture of an end product.
    if (!products || /도매|소매|유통|중개|지주회사/u.test(industry ?? '')) continue;
    for (const field of products.split(/[,;·\n]/u)) {
      const term = field.trim().replace(/\s+/gu,' ');
      if (!/^[가-힣A-Za-z0-9][가-힣A-Za-z0-9 -]{1,23}$/u.test(term) ||
          /(?: 등| 외| 관련| 제조| 판매)$|^(?:기타|제품|부품|소재|장비|기계|완제품|상품)$/u.test(term)) continue;
      const key = topicKey(term);
      const curated = byTerm.get(key);
      if (curated) curated.suppliers[symbol] ??= kindSource;
      else add('sector:kind:'+key,term,symbol,'KIND_PRODUCT');
    }
  }
  return topics;
}

export function dictionaryVersion(stocks, topics = catalog) {
  return digest(JSON.stringify([2,weight,topics,stocks]));
}

export function mentionedSectors(text, stocks, topics = catalog) {
  const input = text.toUpperCase();
  return topics.filter(topic => topic.terms.some(term => input.includes(term.toUpperCase()))
    && Object.keys(topic.suppliers).some(symbol => Object.hasOwn(stocks,symbol)));
}

export function projectSector(assessment, topic, stocks) {
  const rawScore = (assessment.direction === 'POSITIVE' ? 1 : assessment.direction === 'NEGATIVE' ? -1 : 0)
    * assessment.strength * assessment.effectiveConfidence;
  return Object.entries(topic.suppliers).filter(([symbol])=>Object.hasOwn(stocks,symbol))
    .map(([symbol,relationSource])=>({ ...assessment,symbol,relationSource,weightPercent:weight,rawScore,
      score:Number(BigInt(rawScore)*BigInt(weight)/100n) }));
}

// Accept completed changes in product demand/orders, not company-specific news,
// forecasts, input costs, share prices or clauses that reverse the observation.
const fact = /^(?:(?:지난해|지난달|지난 분기|글로벌|세계|전 세계|국내|업계|전체)\s+)*(.+?)\s+(?:시장(?:의)?\s+|업계\s+|전체\s+)?(?:수요|주문(?:량)?|발주(?:량)?|수주량)(?:가|이|는|은)\s+(?:(?:전년|전월|전분기|전년 동기|지난해 같은 기간)\s*(?:대비|보다)\s+)?(?:약\s+)?(?:\d+(?:\.\d+)?%\s*)?(?:크게\s+|소폭\s+)?(증가했다|증가하였다|늘었다|확대됐다|감소했다|감소하였다|줄었다|축소됐다)[.!。]?$/iu;
const growing = new Set(['증가했다','증가하였다','늘었다','확대됐다']);
export function sectorSignals(raw, topic, article, stocks, scope) {
  const quote = raw.quote.normalize('NFC').replace(/\s+/gu,' ').trim();
  const offset = quote ? article.text.indexOf(quote) : -1;
  const match = fact.exec(quote);
  const direction = match && (growing.has(match[2]) ? 'POSITIVE' : 'NEGATIVE');
  const confidence = Math.min(raw.confidence, article.kind === 'EXCERPT' ? 75 : 100);
  const whole = offset >= 0 && (!offset || /[.!?。]\s*$/u.test(article.text.slice(0,offset))) &&
    (offset + quote.length === article.text.length || /[.!。]$/u.test(quote));
  const verified = ['STOCK','SECTOR'].includes(scope) && !raw.direct && whole && match &&
    topic.terms.some(term => term.toUpperCase() === match[1].toUpperCase()) &&
    direction === raw.direction && confidence >= 70 && raw.reason.trim();
  const assessment = { ...raw, quote, offset, effectiveConfidence:confidence,
    status:verified ? 'VERIFIED' : 'NEEDS_REVIEW', sourceType:'SECTOR', sector:topic.id };
  if (!verified) return { assessment, signals:[] };
  return { assessment, signals:projectSector(assessment,topic,stocks) };
}

// Suppress sector proxies for directly covered business lines throughout the
// active window. Keep the underlying observations for later as-of replays.
function effectiveEvidence(items) {
  const covered = new Set(items.filter(i => i.sourceType !== 'SECTOR').flatMap(i=>i.coveredSectors ?? []));
  const facts = new Set();
  return items.filter(item => {
    if (item.sourceType !== 'SECTOR') return true;
    const key = JSON.stringify([item.sector,item.quote]);
    if (covered.has(item.sector) || facts.has(key)) return false;
    facts.add(key);
    return true;
  });
}

export function summarizeEvidence(observations) {
  const items = effectiveEvidence(observations);
  let direct = 0n, sector = 0n, directCount = 0n, sectorCount = 0n;
  for (const item of items) {
    if (item.sourceType === 'SECTOR') { sector += BigInt(item.score); sectorCount++; }
    else { direct += BigInt(item.score); directCount++; }
  }
  const denominator = (directCount || 1n) * (sectorCount || 1n);
  const total = direct * (sectorCount || 1n) + sector * (directCount || 1n);
  const max = 10000n * denominator;
  const numerator = total > max ? max : total < -max ? -max : total;
  return { evidence:items, numerator, denominator, sum:direct+sector, count:BigInt(items.length),
    directMean:directCount ? Number(direct)/(10000*Number(directCount)) : 0,
    sectorAdjustment:sectorCount ? Number(sector)/(10000*Number(sectorCount)) : 0 };
}
