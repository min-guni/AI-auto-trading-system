import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { aggregate } from '../src/engines/analysis/score.js';
import { planAllocation } from '../src/engines/allocation/plan.js';

const symbol = '005930';
const now = Date.parse('2026-12-04T10:00:01+09:00');
const mark = (lastPrice, timestamp = now) => ({ currency: 'KRW', timestamp, lastPrice });
function group(points, dates = []) {
  return aggregate(points.map((score, index) => ({
    event: index + 1, version: 1, published: dates[index] ?? now,
    analysis: { signals: [{ symbol, score, status: 'VERIFIED' }] }
  })));
}
function plan(overrides = {}) {
  return planAllocation({
    symbol, scores: group([8000]), asOf: now, marks: { [symbol]: mark(80000) },
    account: { cashWon: 9600000, positions: { [symbol]: 5 } }, ...overrides
  });
}

test('section 7 buys 15 shares and leaves 8,400,000 won in projected cash', () => {
  const p = plan();
  assert.deepEqual([p.action, p.equityWon, p.targetBp, p.targetShares, p.orderShares, p.orderWon],
    ['BUY', 10000000n, 1600n, 20n, 15n, 1200000n]);
  assert.deepEqual(p.projected, { cashWon: 8400000n, heldShares: 20n });
});

test('boundaries use signed totals before division, ignoring rounded display fields', () => {
  for (const [points, action, bp] of [
    [[7000,-3000], 'HOLD', 400n], // already at the 5-share target
    [[-7000,3000], 'SELL', 0n], [[6999,-3000], 'HOLD', null], [[-6999,3000], 'HOLD', null]
  ]) {
    const scores = group(points);
    Object.assign(scores[0], { mean: 1, band: 'POSITIVE' });
    const p = plan({ scores });
    assert.deepEqual([p.action, p.targetBp], [action, bp]);
  }
  const atBoundary = plan({ scores: group([7000,-3000]), account: { cashWon: 10000000, positions: {} } });
  assert.deepEqual([atBoundary.action, atBoundary.targetBp, atBoundary.orderShares], ['BUY', 400n, 5n]);
});

test('saved evidence uses the half-open 24h window, distinguishing no news from neutral', () => {
  const day = 86400000;
  const p = plan({ scores: group([-10000,8000,-9000,2000], [now-day, now-day+1, now+1, now]) });
  assert.deepEqual([p.score.sum, p.score.count, p.targetBp], [10000n, 2n, 1000n]);
  for (const scores of [[], group([8000], [now-day])]) {
    const empty = plan({ scores });
    assert.deepEqual([empty.action, empty.targetBp, empty.orderShares], ['HOLD', null, 0n]);
    assert.notEqual(empty.reason, plan({ scores: group([0]) }).reason);
  }
});

test('sale needs only the target quote while a buy needs every positive holding marked', () => {
  const inputs = { account: { cashWon: 1000000, positions: { [symbol]: 20, B: 2, C: 0 } },
    marks: { [symbol]: mark(82000) }, limits: { orderWon: 1000000 } };
  for (const b of [undefined, mark(100, now-60001)]) {
    const marks = { ...inputs.marks, B: b };
    const sell = plan({ ...inputs, marks, scores: group([-4000]) });
    assert.deepEqual([sell.action, sell.targetBp, sell.targetShares, sell.orderShares, sell.orderWon],
      ['SELL', 0n, 0n, 12n, 984000n]);
    assert.equal(sell.equityWon, null);
    assert.deepEqual(sell.projected, { cashWon: 1984000n, heldShares: 8n });
    assert.deepEqual(sell.unvalued.map(row => row.symbol), ['B']);
    const buy = plan({ ...inputs, marks });
    assert.deepEqual([buy.action, buy.targetBp, buy.targetShares, buy.orderWon], ['HOLD', 1600n, null, 0n]);
    assert.deepEqual(buy.projected, { cashWon: 1000000n, heldShares: 20n });
  }
});

test('a missing, invalid, or outdated target mark blocks both directions', () => {
  for (const quote of [undefined, mark(0), mark(1.9), mark(10, null), mark(10, now+2001), { ...mark(10), currency: 'USD' }]) {
    for (const points of [[8000],[-8000]]) {
      const p = plan({ scores: group(points), marks: { [symbol]: quote } });
      assert.equal(p.action, 'HOLD');
      assert.equal(p.orderWon, 0n);
      assert.ok(p.reason);
    }
  }
});

test('an entirely missing quote snapshot still explains the hold and incomplete valuation', () => {
  for (const marks of [undefined, null, {}]) {
    for (const [points, targetBp] of [[[8000], 1600n], [[-8000], 0n]]) {
      const p = plan({ scores: group(points), marks });
      assert.deepEqual([p.action, p.targetBp, p.orderShares, p.equityWon], ['HOLD', targetBp, 0n, null]);
      assert.match(p.reason, /대상 종목 시세 누락/);
      assert.deepEqual(p.unvalued, [{ symbol, reason: '시세 누락' }]);
      assert.match(p.valuationReason, /미산출/);
    }
  }
});

test('stock exposure, cash reserve, order cap and symbol target can each bind independently', () => {
  const inputs = {
    scores: group([10000]), account: { cashWon: 1001, positions: { B: 10 } },
    marks: { [symbol]: mark(10), B: mark(100) }
  };
  for (const [limits, shares] of [
    [{ stocksBp: 5500 }, 10n], [{ minCashBp: 4700 }, 6n],
    [{ orderWon: 59 }, 5n], [{ symbolBp: 250 }, 5n],
    [{ stocksBp: 4000 }, 0n], [{ minCashBp: 6000 }, 0n]
  ]) {
    const p = plan({ ...inputs, limits });
    assert.equal(p.equityWon, 2001n);
    assert.equal(p.orderShares, shares);
    assert.equal(p.orderWon, shares * 10n);
  }
  const p = plan({ ...inputs, limits: { minCashBp: 4700 } });
  assert.deepEqual([p.budget.reserveWon, p.budget.maxStocksWon, p.budget.availableWon], [941n,1600n,60n]);
});

test('bp are floored before target shares, including above the safe Number range', () => {
  const equity = 900719925474099312345n;
  const p = plan({ scores: group([7000,3001,3000]), account: { cashWon: String(equity), positions: {} },
    marks: { [symbol]: mark(13) }, limits: { orderWon: String(equity) } });
  assert.equal(p.targetBp, 866n);
  assert.equal(p.orderShares, equity * 866n / 130000n);
  assert.equal(p.orderWon, 13n * p.orderShares);
});

test('zero equity, sub-share target or budget, and no shares to sell all explain zero size', () => {
  for (const inputs of [
    { account: { cashWon: 0, positions: {} } }, { account: { cashWon: 10000, positions: {} } },
    { limits: { orderWon: 79999 } }, { scores: group([-3000]), limits: { orderWon: 79999 } },
    { scores: group([-3000]), account: { cashWon: 1000000, positions: {} } }
  ]) {
    const p = plan(inputs);
    assert.deepEqual([p.action, p.orderShares, p.orderWon], ['HOLD', 0n, 0n]);
    assert.ok(p.reason);
  }
});

test('allocation produces buy, sell and hold from saved news scores', () => {
  const read = name => JSON.parse(readFileSync(new URL('../fixtures/'+name,import.meta.url)));
  const scores = read('preview-scores.json'), snapshot = read('preview-account.json');
  const plans = scores.map(({symbol})=>planAllocation({...snapshot,scores,symbol}));
  assert.deepEqual(plans.map(p=>[p.action,p.orderShares]),[['BUY',15n],['SELL',20n],['HOLD',0n]]);
});

test('reports every tied budget limit, and identifies the 12-share sale cap separately from valuation', () => {
  const p = plan({ limits: { orderWon: 80000, minCashBp: 9520, stocksBp: 480 } });
  assert.deepEqual(p.bindingLimits, ['주문당 한도', '최소 현금 비중', '전체 주식 한도']);
  assert.equal(p.orderShares, 1n);
  const sale = plan({ scores: group([-2000]), account: { cashWon: 0, positions: { [symbol]: 20, B: 1 } },
    marks: { [symbol]: mark('82000.00') }, limits: { orderWon: 1000000 } });
  assert.deepEqual(sale.bindingLimits, ['주문당 한도']);
  assert.match(sale.valuationReason, /미산출/);
  assert.equal(sale.orderShares, 12n);
});

test('replay preserves evidence order by event ID and never mutates supplied arrays', () => {
  const scores = group([8000,7000]);
  scores[0].evidence.reverse();
  Object.freeze(scores[0].evidence);
  assert.deepEqual(plan({ scores }).score.signalIds, ['1/1/005930', '2/1/005930']);
});

test('malformed account, policy and score files do not produce plausible previews', () => {
  assert.throws(() => plan({ limits: { orderWno: 100000 } }), /알 수 없는 한도/);
  assert.throws(() => plan({ account: { cashWon: 100, positions: [] } }), /보유 수량/);
  assert.throws(() => plan({ scores: [{symbol, count: 1, sum: '8000'}] }), /근거 배열/);
  assert.throws(() => plan({ symbol: 5930 }), /종목 코드/);
});
