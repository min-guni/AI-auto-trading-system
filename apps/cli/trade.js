import {readFileSync} from 'node:fs';
import {portfolio} from '../../src/engines/trading/portfolio.js';
import {pathToFileURL} from 'node:url';
import {runCLI} from '../../src/application/client.js';
import { loadNewsConfig, newsConfigPaths, openNewsStore } from '../../src/news/runtime.js';
import { loadUniverse } from '../../src/news/universe.js';
import { OrderEngine } from '../../src/engines/trading/orders.js';
import { liveMarket, runSignals } from '../../src/engines/trading/auto.js';
import { draftOrder, executeDraft } from '../../src/engines/trading/previews.js';

const print = value => ({value});
export async function trade(argv) {
  const [command,...args] = argv;
  const arity = {submit:5,draft:1,execute:1,receipt:1,account:0,portfolio:0,overview:0,orders:0,resume:0,run:0,watch:0};
  if (!Object.hasOwn(arity,command) || args.length !== arity[command]) {
    throw new Error('trade -- submit ID 종목코드 BUY|SELL 수량 지정가 | draft 종목코드 | execute 미리보기ID | receipt ID | account | orders | resume | run | watch');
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
    if (command === 'submit') {
      const [id,symbol,side,shares,price] = args;
      engine.enqueue({id,symbol,side,shares,price});
      return print(await engine.advance(id));
    }
    if (command === 'draft' || command === 'execute') {
      if (command === 'execute') {
        const saved = engine.get(args[0]);
        if (saved && JSON.parse(saved.context)?.previewId === args[0]) return print(await engine.advance(args[0]));
      }
      const config = await loadNewsConfig();
      const {stocks,sectors} = await loadUniverse(store,config);
      const options = {stocks,topics:sectors,limits:config.limits,market:liveMarket(),
        readLimits:()=>JSON.parse(readFileSync(newsConfigPaths().base,'utf8')).limits};
      return print(await (command === 'draft' ? draftOrder : executeDraft)(engine,args[0],options));
    }
    const recovered = await engine.resume();
    if (command === 'resume') return print(recovered);
    const config = await loadNewsConfig();
    const {stocks,sectors} = await loadUniverse(store,config);
    return print({recovered,orders:await runSignals(engine,stocks,config.limits,undefined,sectors)});
  } finally { store.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  runCLI('trade',args).catch(error=>{console.error(error.message);process.exitCode=1;});
}
