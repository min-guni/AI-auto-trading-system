import { parseAccount, planAllocation } from './plan.js';
import { tossPrices } from '../../adapters/toss.js';

export async function livePreview({ scores, account, limits, symbol, stocks, getPrices = tossPrices, now = Date.now }) {
  if (symbol !== undefined && !Object.hasOwn(stocks, symbol)) throw new Error('상장법인 목록에 없는 종목 코드: ' + symbol);
  const balance = parseAccount(account);
  const held = Object.entries(balance.positions).filter(([, quantity]) => quantity > 0n).map(([code]) => code);
  const subjects = symbol ? [symbol] : [...new Set([...scores.map(row => row.symbol), ...held])];
  // When only a zero-target sale is requested, other holdings need no quote.
  const sale = symbol && scores.some(row => row.symbol === symbol && row.band === 'NEGATIVE');
  const requested = sale ? subjects : [...new Set([...subjects, ...held])];
  const marks = await getPrices(requested);
  const asOf = new Date(now()).toISOString();
  const previews = subjects.map(code => ({
    ...planAllocation({ scores, account, limits, symbol: code, marks, asOf }),
    brokerQuote: marks[code] ?? null
  }));
  return { mode:'live', source:'토스증권', asOf, account, previews,
    reason: subjects.length ? null : '최근 24시간 유효 점수와 보유 종목이 없어 조회할 종목이 없습니다.' };
}
