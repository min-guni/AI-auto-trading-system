import { createHash } from 'node:crypto';
import { buyableSectors } from './policy.js';
import { planAllocation } from '../allocation/plan.js';
import { tossAccessToken, tossPrices, tradingSession, tradingDate, tossNxtTradable } from '../../adapters/toss.js';

export function liveMarket() {
  return {
    session: async (date,at) => tradingSession(date,await tossAccessToken(),at),
    nxtTradable: tossNxtTradable,
    prices: (symbols,execution=true)=>tossPrices(symbols,{execution})
  };
}

export async function runSignals(engine, stocks, limits, market = liveMarket(), topics, stopSignal, {buySectors = null, policyUnchanged = ()=>true} = {}) {
  const { store, now } = engine;
  const selected = buySectors === null ? null : new Set(buySectors);
  const buyable = selected && new Set(buyableSectors(topics ?? [])
    .filter(sector=>selected.has(sector.id)).flatMap(sector=>Object.keys(sector.suppliers)));
  const canBuy = symbol => buyable === null || buyable.has(symbol);
  const scores = store.scores(now(),stocks,topics)
    .filter(row=>row.band === 'NEGATIVE' || (row.band === 'POSITIVE' && canBuy(row.symbol)));
  if (stopSignal?.aborted || !scores.length) return [];
  const at = now();
  const session = await market.session(tradingDate(at),at);
  const inSession = time => session && session.start <= time && time < session.end;
  if (!inSession(now()) || stopSignal?.aborted || engine.outstanding().length) return [];
  const eligible = session.kind === 'NXT_AFTER' ? await market.nxtTradable(scores.map(row=>row.symbol)) : null;
  store.db.exec('CREATE TABLE IF NOT EXISTS auto_quote_leases(id TEXT PRIMARY KEY, expires INTEGER NOT NULL)');
  const claim = store.db.prepare(`INSERT INTO auto_quote_leases VALUES(?,?) ON CONFLICT(id) DO UPDATE
    SET expires=excluded.expires WHERE auto_quote_leases.expires<=?`);
  const release = store.db.prepare('DELETE FROM auto_quote_leases WHERE id=? AND expires=?');
  store.db.prepare('DELETE FROM auto_quote_leases WHERE expires<=?').run(now());
  const results = [];
  for (const signal of scores) {
    if (stopSignal?.aborted || !inSession(now()) || engine.outstanding().length) break;
    const symbol = signal.symbol;
    if (eligible && !eligible.has(symbol)) continue;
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
        if (stopSignal?.aborted || at >= lease || !inSession(at) || engine.get(id) || engine.outstanding().length || !policyUnchanged()) return;
        if (needed.some(code => !inSession(Date.parse(marks[code]?.timestamp)))) return;
        const account = store.paperAccount();
        if (JSON.stringify(before) !== JSON.stringify(account)) return;
        const current = store.scores(at,stocks,topics);
        const plan = planAllocation({ symbol,scores:current,account,limits,marks,asOf:at });
        if (!plan.orderShares || (plan.action === 'BUY' && !canBuy(symbol)) || JSON.stringify(ids) !== JSON.stringify(plan.score.signalIds)) return;
        return engine.insert({ id,symbol,side:plan.action,shares:String(plan.orderShares),price:String(plan.priceWon) },
          { session,marks,account,plan });
      });
      if (decision) results.push(await engine.advance(id));
    } finally { release.run(id,lease); }
  }
  return results;
}
