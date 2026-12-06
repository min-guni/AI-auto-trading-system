import { parseAccount, markAt } from '../allocation/plan.js';
import { tossPrices } from '../../adapters/toss.js';

function returnBp(profit,cost) {
  if (profit === null || !cost) return null;
  const abs = profit < 0n ? -profit : profit;
  return (profit < 0n ? -1n : 1n) * ((abs*10000n+cost/2n)/cost);
}

// Select the latest change to each position, including partial fills and older manual orders.
function allocationDecisions(db) {
  const fills = db.prepare(`WITH latest AS (
    SELECT o.symbol, MAX(e.seq) AS seq FROM paper_account a, json_each(a.positions) p
    JOIN trade_orders o ON o.symbol=p.key JOIN trade_events e ON e.id=o.id
    WHERE a.id=1 AND CAST(p.value AS INTEGER)>0 AND e.state IN ('PARTIAL','FILLED','CANCELLED')
      AND CAST(json_extract(e.details,'$.delta') AS INTEGER)>0 GROUP BY o.symbol
  )
  SELECT l.symbol,o.id,o.side,o.filled,o.context,e.at FROM latest l
  JOIN trade_events e ON e.seq=l.seq JOIN trade_orders o ON o.id=e.id`).all();
  const article = db.prepare(`SELECT v.title,v.url,v.published,s.value AS signal
    FROM versions v,json_each(v.analysis,'$.signals') s WHERE v.event=? AND v.version=?
      AND json_extract(s.value,'$.symbol')=? AND json_extract(s.value,'$.status')='VERIFIED'`);
  const decisions = new Map();
  for (const fill of fills) {
    const plan = JSON.parse(fill.context)?.plan;
    if (!plan?.score || plan.targetBp == null) continue;
    const {score} = plan;
    const numerator = Number(score.numerator ?? score.sum);
    const denominator = Number(score.denominator ?? score.count);
    const evidence = (score.signalIds ?? []).map(id=>{
      const [event,version,symbol] = id.split('/');
      const rows = symbol === fill.symbol ? article.all(event,version,symbol) : [];
      if (rows.length !== 1) return {id,available:false};
      const {title,url,published,signal} = rows[0];
      const {sourceType,score,reason,quote,weightPercent} = JSON.parse(signal);
      return {id,available:true,title,url,published,sourceType:sourceType ?? 'DIRECT',score,reason,quote,weightPercent};
    });
    decisions.set(fill.symbol,{orderId:fill.id,side:fill.side,filled:fill.filled,filledAt:fill.at,
      asOf:plan.asOf,score:denominator > 0 && Number.isFinite(numerator) ? numerator/(10000*denominator) : null,
      directMean:score.directMean ?? null,sectorAdjustment:score.sectorAdjustment ?? null,
      targetBp:plan.targetBp,limits:plan.limits,bindingLimits:plan.bindingLimits ?? [],
      targetShares:plan.targetShares,heldBefore:plan.heldShares,orderShares:plan.orderShares,evidence});
  }
  return decisions;
}

export async function portfolio(store, {prices=tossPrices, now=Date.now} = {}) {
  const {account,ledger,names,decisions} = store.transaction(()=>({
    account:store.paperAccount(),
    decisions:allocationDecisions(store.db),
    ledger:new Map(store.db.prepare('SELECT * FROM trade_costs').all().map(row=>[row.symbol,row])),
    names:new Map(JSON.parse(store.marketList()?.list ?? '[]').map(([code,name])=>[code,name]))
  }));
  const {cashWon,positions} = parseAccount(account);
  const held = Object.entries(positions).filter(([,qty])=>qty > 0n);
  let marks = {}, error;
  try { if (held.length) marks = await prices(held.map(([symbol])=>symbol)); }
  catch (failure) { error = failure.message; }
  const at = now();
  let marketValue = 0n, costTotal = 0n;
  const rows = held.map(([symbol,qty])=>{
    const mark = markAt(marks[symbol],at);
    const cost = ledger.has(symbol) ? BigInt(ledger.get(symbol).cost) : null;
    const value = mark.price ? mark.price * qty : null;
    if (value !== null) marketValue += value;
    if (cost !== null) costTotal += cost;
    const profit = value === null || cost === null ? null : value-cost;
    return {symbol,decision:decisions.get(symbol) ?? null,name:names.get(symbol) ?? symbol,shares:qty,costWon:cost,
      averageCostWon:cost === null ? null : (cost + qty/2n)/qty,
      priceWon:mark.price ?? null,priceAt:marks[symbol]?.timestamp ?? null,valueWon:value,
      unrealizedWon:profit,returnBp:returnBp(profit,cost),
      reason:error ?? mark.reason ?? (cost === null ? '취득원가 자료 없음' : null)};
  });
  const complete = rows.every(row=>row.valueWon !== null);
  const equityWon = complete ? cashWon + marketValue : null;
  for (const row of rows) row.actualWeightBp = returnBp(row.valueWon,equityWon);
  const realized = [...ledger.values()].reduce((sum,row)=>sum+BigInt(row.realized),0n);
  const unrealizedWon = rows.every(row=>row.unrealizedWon !== null) ? marketValue-costTotal : null;
  return {asOf:new Date(at).toISOString(),cashWon,equityWon,
    marketWon:complete ? marketValue : null,realizedWon:realized,
    unrealizedWon,returnBp:returnBp(unrealizedWon,costTotal),positions:rows};
}
