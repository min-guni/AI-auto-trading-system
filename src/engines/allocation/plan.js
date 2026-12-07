import { scoreBand } from '../analysis/score.js';
import { summarizeEvidence } from '../analysis/sectors.js';

const BP = 10_000n;
const DAY_MS = 86_400_000;
export const defaultLimits = Object.freeze({
  symbolBp: 2000, stocksBp: 8000, minCashBp: 2000, orderWon: 2_000_000
});

function record(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(field + ' 값은 객체여야 합니다.');
  }
  return value;
}

function natural(value, field) {
  if (typeof value === 'string' && /^\d+$/u.test(value)) return BigInt(value);
  if (Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'bigint' && value >= 0n) return value;
  throw new TypeError(field + ' 값은 0 이상의 정수여야 합니다.');
}

export function parseAccount(account) {
  const positions = Object.entries(record(account.positions, '보유 수량'))
    .map(([code, quantity]) => [code, natural(quantity, code + ' 보유 수량')]);
  return { cashWon: natural(account.cashWon, '현금'), positions: Object.fromEntries(positions) };
}

function time(value) {
  if (Number.isSafeInteger(value)) return value;
  return typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/u.test(value) ? Date.parse(value) : NaN;
}

function selectScore(scores, symbol, asOf) {
  const rows = scores.filter(row => row.symbol === symbol);
  if (rows.length > 1) throw new Error('종목별 집계가 중복되었습니다.');
  const evidence = rows.length ? (rows[0].observations ?? rows[0].evidence) : [];
  if (!Array.isArray(evidence)) throw new Error('저장된 사건별 근거 배열이 필요합니다.');
  const events = new Set();
  const active = [];
  for (const item of evidence) {
    if (!Number.isSafeInteger(item.published) || item.published <= asOf - DAY_MS || item.published > asOf) continue;
    if (!Number.isSafeInteger(item.event) || !Number.isSafeInteger(item.version) ||
        item.signalId !== [item.event, item.version, symbol].join('/')) throw new Error('사건 신호 ID 오류');
    if (events.has(item.event)) throw new Error('동일 사건에 복수의 활성 점수가 있습니다.');
    if (!Number.isInteger(item.score) || Math.abs(item.score) > 10000) throw new Error('사건 점수 범위 오류');
    events.add(item.event);
    active.push(item);
  }
  active.sort((a, b) => a.event - b.event);
  const summary = summarizeEvidence(active);
  const { evidence:included, ...score } = summary;
  return { ...score, band:scoreBand(score.numerator,score.denominator), signalIds:included.map(item=>item.signalId) };
}

export function markAt(mark, asOf) {
  if (mark == null) return { reason: '시세 누락' };
  if (mark.currency !== 'KRW') return { reason: '원화 시세 필요' };
  const timestamp = time(mark.timestamp);
  if (!Number.isFinite(timestamp)) return { reason: '시세 시각 누락 또는 오류' };
  const age = asOf - timestamp;
  if (age < -2000 || age > 60000) return { reason: '시세 유효 시간 밖' };
  try {
    const raw = mark.lastPrice;
    const price = natural(typeof raw === 'string' ? raw.replace(/\.0+$/u, '') : raw, '시세');
    if (price > 0n) return { price, timestamp: mark.timestamp };
  } catch { /* report an unavailable mark without blocking a different stock's sale */ }
  return { reason: '양의 정수 원화 가격 필요' };
}

export function allocationLimits(limits) {
  record(limits, '한도');
  for (const key of Object.keys(limits)) {
    if (!Object.hasOwn(defaultLimits, key)) throw new Error('알 수 없는 한도: ' + key);
  }
  const policy = {};
  for (const [key, fallback] of Object.entries(defaultLimits)) {
    const value = natural(Object.hasOwn(limits, key) ? limits[key] : fallback, key);
    if (key !== 'orderWon' && value > BP) throw new Error(key + ' 값이 10,000bp를 초과합니다.');
    policy[key] = value;
  }
  return policy;
}

const min = (a, b) => a < b ? a : b;
const positivePart = value => value > 0n ? value : 0n;

// All inputs describe one preview snapshot. Money, shares and basis points stay exact.
export function planAllocation({ scores, symbol, marks, account, limits = {}, asOf }) {
  if (typeof symbol !== 'string' || !symbol.trim()) throw new Error('종목 코드는 비어 있지 않은 문자열이어야 합니다.');
  const now = time(asOf);
  if (!Number.isFinite(now)) throw new Error('미리보기 기준 시각이 필요합니다.');
  const { cashWon: cash, positions } = parseAccount(account);
  const quotes = record(marks ?? {}, '종목별 시세');
  const policy = allocationLimits(limits);
  const score = selectScore(scores, symbol, now);
  const mark = markAt(quotes[symbol], now);
  let held = 0n;
  let stockValue = 0n;
  const unvalued = [];
  for (const [code, shares] of Object.entries(positions)) {
    if (!shares) continue;
    const quote = code === symbol ? mark : markAt(quotes[code], now);
    if (code === symbol) held = shares;
    if (quote.reason) unvalued.push({ symbol: code, reason: quote.reason });
    else stockValue += shares * quote.price;
  }

  const equityWon = unvalued.length ? null : cash + stockValue;
  const plan = {
    symbol, asOf, score, action: 'HOLD', reason: null,
    heldShares: held, priceWon: mark.price ?? null, priceAsOf: mark.timestamp ?? null, quoteReason: mark.reason ?? null,
    equityWon, valuationReason: unvalued.length ? '보유 종목 시세 부족으로 총자산 미산출' : null,
    unvalued, limits: policy, bindingLimits: [], budget: null,
    targetBp: null, targetShares: null, orderShares: 0n, orderWon: 0n,
    projected: { cashWon: cash, heldShares: held }
  };
  const hold = reason => ({ ...plan, reason });
  if (!score.count) return hold('기준 시각에 유효한 뉴스 근거 없음');
  if (score.band === 'HOLD') return hold('평균 점수가 매매 경계 안에 있음');
  const sell = score.band === 'NEGATIVE';

  plan.targetBp = sell ? 0n : policy.symbolBp * score.numerator / (BP * score.denominator);
  if (sell) plan.targetShares = 0n;
  if (mark.reason) return hold('대상 종목 ' + mark.reason);
  const price = mark.price;
  let orderShares;
  if (sell) {
    const holdingWon = held * price;
    if (holdingWon <= policy.orderWon) plan.bindingLimits.push('보유 수량');
    if (policy.orderWon <= holdingWon) plan.bindingLimits.push('주문당 한도');
    if (!held) return hold('매도할 보유 수량 없음');
    orderShares = min(held, policy.orderWon / price);
    if (!orderShares) return hold('주문당 한도로 1주 미만');
  } else {
    if (equityWon === null) return hold(plan.valuationReason);
    if (!equityWon) return hold('총자산이 0원');
    plan.targetShares = equityWon * plan.targetBp / (BP * price);
    if (plan.targetShares <= held) {
      plan.bindingLimits.push('종목 목표 수량');
      return hold(held ? '현재 수량이 목표 이상' : '목표 수량이 1주 미만');
    }
    const reserveWon = (equityWon * policy.minCashBp + BP - 1n) / BP;
    const maxStocksWon = equityWon * policy.stocksBp / BP;
    const cashRoomWon = positivePart(cash - reserveWon);
    const stockRoomWon = positivePart(maxStocksWon - stockValue);
    const availableWon = min(policy.orderWon, min(cashRoomWon, stockRoomWon));
    plan.budget = { reserveWon, maxStocksWon, cashRoomWon, stockRoomWon, availableWon };
    const gapWon = (plan.targetShares - held) * price;
    const allowedWon = min(gapWon, availableWon);
    const constraints = [
      ['종목 목표 수량', gapWon], ['주문당 한도', policy.orderWon],
      ['최소 현금 비중', cashRoomWon], ['전체 주식 한도', stockRoomWon]
    ];
    plan.bindingLimits = constraints.filter(([, won]) => won === allowedWon).map(([name]) => name);
    orderShares = allowedWon / price;
    if (!orderShares) return hold('적용 한도 내 매수 예산이 1주 미만');
  }
  const orderWon = orderShares * price;
  return {
    ...plan, action: sell ? 'SELL' : 'BUY', orderShares, orderWon,
    projected: {
      cashWon: sell ? cash + orderWon : cash - orderWon,
      heldShares: sell ? held - orderShares : held + orderShares
    }
  };
}
