import {portfolio} from '../../src/engines/trading/portfolio.js';
import {isEntry,runCLI} from '../../src/application/client.js';
import { loadNewsConfig, openNewsStore } from '../../src/news/runtime.js';
import { loadUniverse } from '../../src/news/universe.js';
import { OrderEngine } from '../../src/engines/trading/orders.js';
import { buyableSectors, saveTradingPolicy, tradingPolicy } from '../../src/engines/trading/policy.js';
import { runSignals } from '../../src/engines/trading/auto.js';
import {profile} from '../../src/application/profile.js';

const print = value => ({value});
export async function trade(argv) {
  const [command,...args] = argv;
  const arity = {receipt:1,account:0,portfolio:0,overview:0,orders:0,resume:0,policy:0,'set-policy':1,sectors:0,run:0};
  if (!Object.hasOwn(arity,command) || args.length !== arity[command]) {
    throw new Error('trade -- receipt ID | account | orders | resume | policy | set-policy JSON | sectors | run | watch');
  }
  const store = await openNewsStore();
  try {
    const engine = new OrderEngine(store);
    if (command === 'portfolio' || command === 'overview') return print(await portfolio(store,command === 'overview' ? {prices:async()=>({})} : {}));
    if (command === 'account') return print({ ...store.paperAccount(), ledger:store.db.prepare('SELECT * FROM trade_costs').all() });
    if (command === 'orders') return print(store.db.prepare('SELECT * FROM trade_orders ORDER BY rowid DESC').all());
    if (command === 'receipt') {
      const order = engine.get(args[0]);
      if (!order) throw new Error('주문 ID 없음');
      return print({ order, events:store.db.prepare('SELECT at,state,details FROM trade_events WHERE id=? ORDER BY seq')
        .all(order.id).map(e=>({...e,details:JSON.parse(e.details)})) });
    }
    if (command === 'set-policy') return print(saveTradingPolicy(store,JSON.parse(args[0])));
    if (command === 'resume') return print(await engine.resume());
    const recovered = command === 'run' ? await engine.resume() : [];
    const config = await loadNewsConfig();
    if (command === 'policy') return print(tradingPolicy(store,config));
    const {stocks,sectors} = await loadUniverse(store,config);
    if (command === 'sectors') {
      return print({sectors:buyableSectors(sectors).map(({id,name,suppliers})=>({id,name,count:Object.keys(suppliers).filter(code=>Object.hasOwn(stocks,code)).length}))
        .filter(row=>row.count).sort((a,b)=>a.name.localeCompare(b.name,'ko'))});
    }
    const policy = tradingPolicy(store,config);
    const stopSignal = profile.getStore()?.signal;
    const policyUnchanged = () => JSON.stringify(tradingPolicy(store,config)) === JSON.stringify(policy);
    return print({recovered,orders:await runSignals(engine,stocks,policy.limits,undefined,sectors,stopSignal,
      {buySectors:policy.buySectors,policyUnchanged})});
  } finally { store.close(); }
}
if (isEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  runCLI('trade',args).catch(error=>{console.error(error.message);process.exitCode=1;});
}
