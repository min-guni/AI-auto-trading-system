import { parseAccount, markAt } from '../allocation/plan.js';
import { tossPrices } from '../../adapters/toss.js';

function returnBp(profit,cost) {
  if (profit === null || !cost) return null;
  const abs = profit < 0n ? -profit : profit;
  return (profit < 0n ? -1n : 1n) * ((abs*10000n+cost/2n)/cost);
}

export async function portfolio(store, {prices=tossPrices, now=Date.now} = {}) {
  const {account,ledger,names} = store.transaction(()=>({
    account:store.paperAccount(),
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
    return {symbol,name:names.get(symbol) ?? symbol,shares:qty,costWon:cost,
      averageCostWon:cost === null ? null : (cost + qty/2n)/qty,
      priceWon:mark.price ?? null,priceAt:marks[symbol]?.timestamp ?? null,valueWon:value,
      unrealizedWon:profit,returnBp:returnBp(profit,cost),
      reason:error ?? mark.reason ?? (cost === null ? '취득원가 자료 없음' : null)};
  });
  const complete = rows.every(row=>row.valueWon !== null);
  const realized = [...ledger.values()].reduce((sum,row)=>sum+BigInt(row.realized),0n);
  const unrealizedWon = rows.every(row=>row.unrealizedWon !== null) ? marketValue-costTotal : null;
  return {asOf:new Date(at).toISOString(),cashWon,equityWon:complete ? cashWon+marketValue : null,
    marketWon:complete ? marketValue : null,realizedWon:realized,
    unrealizedWon,returnBp:returnBp(unrealizedWon,costTotal),positions:rows};
}
