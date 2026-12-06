import { createHash } from 'node:crypto';
import { planAllocation } from '../allocation/plan.js';
import { tossAccessToken, tossPrices, regularSession, tradingDate } from '../../adapters/toss.js';

export function liveMarket() {
  return {
    session: async date => regularSession(date,await tossAccessToken()),
    prices: (symbols,execution=true)=>tossPrices(symbols,{execution})
  };
}

export async function runSignals(engine, stocks, limits, market = liveMarket(), topics, stopSignal) {
  const { store, now } = engine;
  const scores = store.scores(now(),stocks,topics).filter(row => row.band !== 'HOLD');
  if (stopSignal?.aborted || !scores.length) return [];
  const session = await market.session(tradingDate(now()));
  const inSession = time => session && session.start <= time && time < session.end;
  store.db.exec('CREATE TABLE IF NOT EXISTS auto_quote_leases(id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
  const claim = store.db.prepare(`INSERT INTO auto_quote_leases VALUES(?,?) ON CONFLICT(id) DO UPDATE
    SET expires=excluded.expires WHERE auto_quote_leases.expires<=?`);
  const release = store.db.prepare('DELETE FROM auto_quote_leases WHERE id=? AND expires=?');
  store.db.prepare('DELETE FROM auto_quote_leases WHERE expires<=?').run(now());
  const results = [];
  for (const signal of scores) {
    if (stopSignal?.aborted || !inSession(now()) || engine.outstanding().length) break;
    const symbol = signal.symbol;
    const ids = signal.evidence.map(row => row.signalId);
    const orderIds = store.orderSignalIds(signal.evidence,symbol);
    const id = createHash('sha256').update(JSON.stringify([engine.broker.name,symbol,orderIds])).digest('hex').slice(0,36);
    if (engine.get(id)) continue;
    const before = store.paperAccount();
    const held = Object.keys(before.positions).filter(code => BigInt(before.positions[code]) > 0n);
    const needed = signal.band === 'NEGATIVE' ? [symbol] : [...new Set([symbol,...held])];
    if (needed.length > 200) throw new Error('한 번의 시세 응답으로 계좌 평가 불가');
    const requested = now();
    const lease = requested + 30000;
    if (!claim.run(id,lease,requested).changes) continue;
    try {
      if (engine.get(id) || engine.outstanding().length) continue;
      const marks = await market.prices(needed);
      const decision = store.transaction(() => {
        const at = now();
        if (stopSignal?.aborted || at >= lease || !inSession(at) || engine.get(id) || engine.outstanding().length) return;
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
    } finally { release.run(id,lease); }
  }
  return results;
}
