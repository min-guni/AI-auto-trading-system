import { planAllocation } from '../../src/engines/allocation/plan.js';
import { livePreview } from '../../src/engines/allocation/live.js';
import { loadJSON, loadNewsConfig, openNewsStore } from '../../src/news/runtime.js';
import { loadUniverse } from '../../src/news/universe.js';

const fixture = name => new URL('../../fixtures/' + name, import.meta.url);
const usage = '사용법: npm run preview -- [live [종목코드] | demo | 점수.json 계좌시세.json [종목코드]]';
const print = value => console.log(JSON.stringify(value, (_, x) => typeof x === 'bigint' ? String(x) : x, 2));

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === 'live') {
    if (args.length > 2) throw new Error(usage);
    const store = await openNewsStore();
    try {
      const config = await loadNewsConfig();
      const { stocks,sectors } = await loadUniverse(store, config);
      const scores = store.scores(Date.now(), stocks,sectors);
      const account = process.env.PAPER_ACCOUNT ? await loadJSON(process.env.PAPER_ACCOUNT) : store.paperAccount();
      return print(await livePreview({ scores, stocks, account, limits:config.limits, symbol:args[1] }));
    } finally { store.close(); }
  }
  const demo = args[0] === 'demo';
  if (demo ? args.length !== 1 : args.length < 2 || args.length > 3) throw new Error(usage);
  const [scoresFile, snapshotFile, symbol] = demo ? [fixture('preview-scores.json'), fixture('preview-account.json')] : args;
  const saved = await loadJSON(scoresFile);
  const scores = Array.isArray(saved) ? saved : saved?.scores;
  if (!Array.isArray(scores)) throw new Error('뉴스 점수 배열이 필요합니다.');
  const snapshot = await loadJSON(snapshotFile);
  const scoredSymbols = new Set(scores.map(row => row.symbol));
  const symbols = symbol === undefined
    ? new Set([...scoredSymbols, ...Object.keys(snapshot.account.positions)])
    : [symbol];
  const previews = Array.from(symbols, code => planAllocation({ ...snapshot, scores, symbol: code }))
    .filter(plan => symbol !== undefined || scoredSymbols.has(plan.symbol) || plan.heldShares > 0n);
  print(previews);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
