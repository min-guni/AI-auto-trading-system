import { companyMatcher } from '../../news/company_names.js';
import { sectorSignals, summarizeEvidence, mentionedSectors } from './sectors.js';

const directions = new Map([['POSITIVE', 1], ['NEUTRAL', 0], ['NEGATIVE', -1]]);
const point = { type: 'integer', minimum: 0, maximum: 100 };
const string = { type: 'string' };
const enumeration = (...values) => ({ type: 'string', enum: values });
function object(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
export const schema = object({
  summary: string, scope: enumeration('STOCK', 'SECTOR', 'MARKET', 'OTHER'),
  signals: { type: 'array', items: object({
    symbol: string, direct: { type: 'boolean' }, direction: enumeration(...directions.keys()),
    strength: point, confidence: point, quote: string, reason: string, uncertainty: string
  }) }
});

// This schema uses only closed objects, arrays, enums, bounded integers, strings and booleans.
function matches(value, spec) {
  if (spec.enum) return spec.enum.includes(value);
  switch (spec.type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === spec.required.length
        && spec.required.every(key => Object.hasOwn(value, key) && matches(value[key], spec.properties[key]));
    case 'array': return Array.isArray(value) && value.every(item => matches(item, spec.items));
    case 'integer': return Number.isInteger(value) && value >= spec.minimum && value <= spec.maximum;
    default: return typeof value === spec.type;
  }
}

// Automatic verification covers a small set of unambiguous reported corporate events.
// Keep uncertain, comparative, speculative and multi-company sentences for review.
const events = [
  ['POSITIVE', /공급\s*계약.{0,25}체결|수주.{0,8}(성공|확정)|흑자\s*전환|영업\s*이익.{0,22}(증가|상승)/u],
  ['NEUTRAL', /영업\s*이익.{0,18}(보합|변동이 없다|동일)/u],
  ['NEGATIVE', /공급\s*계약.{0,25}(해지|취소)|적자\s*전환|영업\s*이익.{0,22}(감소|하락)/u]
];
const ambiguous = /않|아니|아닌|아직|못했|못하|무산|부인|검토|전망|예상|가능성|기대|관측|추정|실패|미수주|불발|체결설|타사의|계열사의|자회사의|철회|오보|사실무근|미체결|미확정|보류|정정|가정|한다면|했다면|여부|가능|설명회/u;
function verifyDirect(raw, signal, article, stocks, mentioned) {
  const quote = signal.quote.normalize('NFC').replace(/\s+/gu, ' ').trim();
  const offset = quote ? article.text.indexOf(quote) : -1;
  const sentenceStart = offset === 0 || /[.!?。]\s*$/u.test(article.text.slice(0, offset));
  const sentenceEnd = offset >= 0 && (offset + quote.length === article.text.length || /[.!?。]$/u.test(quote));
  const effectiveConfidence = Math.min(signal.confidence, article.kind === 'EXCERPT' ? 75 : 100);
  let status = 'VERIFIED';
  if (!Object.hasOwn(stocks, signal.symbol)) status = 'UNSUPPORTED';
  else if (offset < 0 || raw.scope !== 'STOCK' || !signal.direct) status = 'INSUFFICIENT_EVIDENCE';
  else {
    const names = stocks[signal.symbol];
    const subject = names.some(name => ['은', '는', '이', '가'].some(p => quote.toUpperCase().startsWith(name.toUpperCase() + p + ' ')));
    const predicate = quote.slice(quote.indexOf(' ') + 1);
    // Explicit secondary subjects and reported clauses need contextual disambiguation.
    const secondarySubject = /(?:^|\s)[가-힣A-Za-z0-9]+(?:가|이|은|는)\s/u.test(predicate.replace(/영업\s*이익[이가은는]\s/g, '영업이익 '));
    const otherCompany = Object.keys(mentioned(quote)).some(code => code !== signal.symbol);
    const observed = events.filter(([, pattern]) => pattern.test(quote)).map(([direction]) => direction);
    if (!subject || secondarySubject || /[.!?。]\s+\S/u.test(quote) || otherCompany || !sentenceStart || !sentenceEnd || ambiguous.test(quote)
        || observed.length !== 1 || observed[0] !== signal.direction || !signal.reason.trim()) status = 'NEEDS_REVIEW';
  }
  if (status === 'VERIFIED' && effectiveConfidence < 70) status = 'LOW_CONFIDENCE';
  const score = status === 'VERIFIED' ? directions.get(signal.direction) * signal.strength * effectiveConfidence : null;
  return { ...signal, quote, offset, effectiveConfidence, status, score };
}

export function verify(raw, article, stocks, mentioned = companyMatcher(stocks), sectors = [], universe = stocks) {
  if (!matches(raw, schema) || new Set(raw.signals.map(x => x.symbol)).size !== raw.signals.length)
    throw new Error('INVALID_MODEL_OUTPUT');
  const sectorIds = new Map(sectors.map(topic=>[topic.id,topic]));
  const direct = raw.signals.filter(signal=>!sectorIds.has(signal.symbol)).map(signal => verifyDirect(raw,signal,article,stocks,mentioned));
  const verified = new Set(direct.filter(signal=>signal.status === 'VERIFIED').map(signal=>signal.symbol));
  for (const signal of direct) {
    if (!verified.has(signal.symbol)) continue;
    signal.sourceType = 'DIRECT';
    signal.coveredSectors = mentionedSectors(signal.quote,universe,sectors)
      .filter(topic=>Object.hasOwn(topic.suppliers,signal.symbol)).map(topic=>topic.id);
  }
  const assessments = raw.signals.filter(signal=>sectorIds.has(signal.symbol))
    .map(signal=>sectorSignals(signal,sectorIds.get(signal.symbol),article,universe,raw.scope));
  const proxies = new Map();
  const conflicts = new Set();
  for (const { signals } of assessments) {
    for (const signal of signals) {
      if (verified.has(signal.symbol) || conflicts.has(signal.symbol)) continue;
      const previous = proxies.get(signal.symbol);
      if (previous && previous.direction !== signal.direction) {
        conflicts.add(signal.symbol);
        proxies.delete(signal.symbol);
      } else if (!previous || Math.abs(signal.score) > Math.abs(previous.score) ||
          (signal.score === previous.score && signal.sector < previous.sector)) {
        proxies.set(signal.symbol,signal);
      }
    }
  }
  return { summary:raw.summary, scope:raw.scope, signals:[...direct,...proxies.values()],
    sectorAssessments:assessments.map(row=>row.assessment),
    ...(conflicts.size && { conflictingSectorSignals:[...conflicts].sort() }) };
}

export function scoreBand(sum, count) {
  const boundary = 2000n * BigInt(count);
  if (boundary === 0n) return 'HOLD';
  if (sum >= boundary) return 'POSITIVE';
  if (sum <= -boundary) return 'NEGATIVE';
  return 'HOLD';
}

export function aggregate(records) {
  const bySymbol = new Map();
  for (const row of records) {
    for (const signal of row.analysis.signals) {
      if (signal.status !== 'VERIFIED') continue;
      const group = bySymbol.get(signal.symbol) ?? { symbol: signal.symbol, evidence: [] };

      group.evidence.push({ signalId:[row.event,row.version,signal.symbol].join('/'),
        event:row.event, version:row.version, published:row.published, url:row.url, kind:row.kind,
        reason:signal.reason, uncertainty:signal.uncertainty,effectiveConfidence:signal.effectiveConfidence,
        sourceType:signal.sourceType ?? 'DIRECT', coveredSectors:signal.coveredSectors, sector:signal.sector,
        rawScore:signal.rawScore, weightPercent:signal.weightPercent, relationSource:signal.relationSource,
        quote: signal.quote, offset: signal.offset, score: signal.score });
      bySymbol.set(signal.symbol, group);
    }
  }
  return [...bySymbol.values()].map(({ symbol,evidence:observed }) => {
    const { evidence,sum,numerator,denominator,directMean,sectorAdjustment } = summarizeEvidence(observed);
    return { symbol,evidence,count:evidence.length,sum:String(sum),directMean,sectorAdjustment,
      ...(observed.length !== evidence.length && { observations:observed }),
      mean:Number(numerator)/(10000*Number(denominator)),band:scoreBand(numerator,denominator) };
  });
}
