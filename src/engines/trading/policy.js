import { allocationLimits } from '../allocation/plan.js';

function normalize({limits = {}, buySectors = null}) {
  if (buySectors !== null && (!Array.isArray(buySectors) ||
      buySectors.some(id=>typeof id !== 'string' || !id.startsWith('sector:') || id.length > 200))) {
    throw new Error('매수 허용 섹터 설정을 확인하세요.');
  }
  return {
    limits:Object.fromEntries(Object.entries(allocationLimits(limits)).map(([key,value])=>[key,String(value)])),
    buySectors:buySectors === null ? null : [...new Set(buySectors)].sort()
  };
}

export function tradingPolicy(store, defaults) {
  const saved = store.db.prepare('SELECT policy FROM trading_policy WHERE id=1').get();
  return normalize(saved ? JSON.parse(saved.policy) : defaults);
}

export function saveTradingPolicy(store, value) {
  const policy = normalize(value);
  store.db.prepare('INSERT OR REPLACE INTO trading_policy VALUES(1,?)').run(JSON.stringify(policy));
  return policy;
}

export function buyableSectors(topics) {
  return topics.filter(topic=>topic.relation !== 'KIND_PRODUCT');
}
