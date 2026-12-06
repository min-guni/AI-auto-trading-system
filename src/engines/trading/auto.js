import { createHash } from 'node:crypto';
import { planAllocation } from '../allocation/plan.js';
import { tossAccessToken, tossPrices, regularSession, tradingDate } from '../../adapters/toss.js';

function liveMarket() {
  let token;
  const getToken = () => token ??= tossAccessToken();
  return {
    session: async date => regularSession(date,await getToken()),
    prices: symbols => tossPrices(symbols,{getToken})
  };
}

export async function runSignals(engine, stocks, limits, market = liveMarket(), topics) {
  const { store, now } = engine;
  const scores = store.scores(now(),stocks,topics).filter(row => row.band !== 'HOLD');
  if (!scores.length) return [];
  const session = await market.session(tradingDate(now()));
  const inSession = time => session && session.start <= time && time < session.end;
  const results = [];
  for (const signal of scores) {
    if (!inSession(now()) || engine.outstanding().length) break;
    const symbol = signal.symbol;
    const ids = signal.evidence.map(row => row.signalId);
    const id = createHash('sha256').update(JSON.stringify([engine.broker.name,symbol,ids])).digest('hex').slice(0,36);
    if (engine.get(id)) continue;
    const before = store.paperAccount();
    const held = Object.keys(before.positions).filter(code => BigInt(before.positions[code]) > 0n);
    const needed = signal.band === 'NEGATIVE' ? [symbol] : [...new Set([symbol,...held])];
    if (needed.length > 200) throw new Error('한 번의 시세 응답으로 계좌 평가 불가');
    const marks = await market.prices(needed);
    const decision = store.transaction(() => {
      const at = now();
      if (!inSession(at) || engine.get(id) || engine.outstanding().length) return;
      if (needed.some(code => !inSession(Date.parse(marks[code]?.timestamp)))) return;
      const account = store.paperAccount();
      if (JSON.stringify(before) !== JSON.stringify(account)) return;
      const current = store.scores(at,stocks,topics);
      const plan = planAllocation({ symbol,scores:current,account,limits,marks,asOf:at });
      if (!plan.orderShares || JSON.stringify(ids) !== JSON.stringify(plan.score.signalIds)) return;
      return engine.insert({ id,symbol,side:plan.action,shares:String(plan.orderShares),price:String(plan.priceWon) },
        { session,marks,account,plan });
    });
    if (decision) results.push(await engine.advance(id));
  }
  return results;
}
