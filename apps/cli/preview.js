import { readFile } from 'node:fs/promises';
import { planAllocation } from '../../src/engines/allocation/plan.js';

const fixture = name => new URL('../../fixtures/' + name, import.meta.url);
const load = async path => JSON.parse(await readFile(path, 'utf8'));

async function main() {
  const [scoresFile = fixture('preview-scores.json'), snapshotFile = fixture('preview-account.json'), symbol, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('사용법: npm run preview -- [점수.json 계좌시세.json [종목코드]]');
  const saved = await load(scoresFile);
  const scores = Array.isArray(saved) ? saved : saved?.scores;
  if (!Array.isArray(scores)) throw new Error('뉴스 점수 배열이 필요합니다.');
  const snapshot = await load(snapshotFile);
  const scoredSymbols = new Set(scores.map(row => row.symbol));
  const symbols = symbol === undefined
    ? new Set([...scoredSymbols, ...Object.keys(snapshot.account.positions)])
    : [symbol];
  const previews = Array.from(symbols, code => planAllocation({ ...snapshot, scores, symbol: code }))
    .filter(plan => symbol !== undefined || scoredSymbols.has(plan.symbol) || plan.heldShares > 0n);
  console.log(JSON.stringify(previews, (_, value) => typeof value === 'bigint' ? String(value) : value, 2));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
