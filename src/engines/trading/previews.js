import { randomUUID } from 'node:crypto';
import { planAllocation, markAt } from '../allocation/plan.js';
import { tradingDate } from '../../adapters/toss.js';

const encode = value => JSON.stringify(value,(_, item)=>typeof item === 'bigint' ? String(item) : item);
const orderable = plan => plan.action === 'BUY' || plan.action === 'SELL';

function table(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS paper_previews(
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, state TEXT NOT NULL,
    draft TEXT NOT NULL, deadline INTEGER, failure TEXT
  ); CREATE TABLE IF NOT EXISTS preview_quotes(id TEXT PRIMARY KEY REFERENCES paper_previews(id), snapshot TEXT NOT NULL)`);
}

function basis(engine, symbol, stocks, topics, limits) {
  const {store,now,db} = engine;
  const at = now();
  const scores = store.scores(at,stocks,topics);
  return { at,scores,account:store.paperAccount(),limits:limits ?? {},
    fills:db.prepare('SELECT COALESCE(MAX(seq),0) AS version FROM trade_events WHERE state IN (\'FILLED\',\'PARTIAL\',\'CANCELLED\')').get().version,
    signalIds:scores.find(row=>row.symbol === symbol)?.evidence.map(row=>row.signalId) ?? [] };
}

function sameBasis(a,b) {
  return a.fills === b.fills && encode(a.account) === encode(b.account) &&
    encode(a.limits) === encode(b.limits) && encode(a.signalIds) === encode(b.signalIds);
}

function needed(symbol, state) {
  const sale = state.scores.find(row=>row.symbol === symbol)?.band === 'NEGATIVE';
  return sale ? [symbol] : [...new Set([symbol,...Object.keys(state.account.positions)
    .filter(code=>BigInt(state.account.positions[code]) > 0n)])];
}

function inside(session, at) { return session && session.start <= at && at < session.end; }

export async function draftOrder(engine, symbol, {stocks,topics,limits,market}) {
  if (!Object.hasOwn(stocks,symbol)) throw new Error('상장법인 목록에 없는 종목 코드');
  const {store,db} = engine;
  table(db);
  const state = store.transaction(()=>basis(engine,symbol,stocks,topics,limits));
  const marks = await market.prices(needed(symbol,state),false);
  const plan = planAllocation({ ...state, marks,symbol,asOf:engine.now() });
  const id = randomUUID();
  const draft = { account:state.account,limits:state.limits,fills:state.fills,signalIds:state.signalIds,plan };
  const status = orderable(plan) ? 'READY' : 'HOLD';
  db.prepare('INSERT INTO paper_previews(id,symbol,state,draft) VALUES(?,?,?,?)').run(id,symbol,status,encode(draft));
  return { id,state:status,plan:JSON.parse(encode(plan)) };
}

export async function executeDraft(engine, id, {stocks,topics,limits,market,readLimits=()=>limits}) {
  const {store,db,now} = engine;
  table(db);
  const get = db.prepare('SELECT * FROM paper_previews WHERE id=?');
  if (get.get(id)?.state === 'ORDERED' && engine.get(id)) return engine.advance(id);
  const reject = db.prepare("UPDATE paper_previews SET state='REJECTED',failure=? WHERE id=? AND state IN ('READY','QUOTING','QUOTED')");
  const claimed = store.transaction(()=>{
    const row = get.get(id);
    if (!row) throw new Error('미리보기 ID 없음');
    if (row.state === 'QUOTED') {
      const saved = db.prepare('SELECT snapshot FROM preview_quotes WHERE id=?').get(id);
      return {draft:JSON.parse(row.draft),symbol:row.symbol,snapshot:JSON.parse(saved.snapshot)};
    }
    if (row.state === 'QUOTING' && row.deadline <= now()) reject.run('QUOTE_INTERRUPTED',id);
    if (row.state !== 'READY') return;
    const draft = JSON.parse(row.draft);
    const current = basis(engine,row.symbol,stocks,topics,readLimits());
    if (!sameBasis(draft,current) || engine.outstanding().length) {
      reject.run('STALE_PLAN',id);
      return;
    }
    db.prepare("UPDATE paper_previews SET state='QUOTING',deadline=? WHERE id=?").run(now()+60000,id);
    return {draft,current,symbol:row.symbol};
  });
  if (!claimed) return engine.get(id) ?? get.get(id);
  const {draft,current,symbol} = claimed;
  try {
    let snapshot = claimed.snapshot;
    if (!snapshot) {
      const session = await market.session(tradingDate(now()));
      if (!inside(session,now())) {
        reject.run('SESSION_UNAVAILABLE',id);
        return get.get(id);
      }
      const symbols = needed(symbol,current);
      if (symbols.length > 200) {
        reject.run('QUOTES_REQUIRE_ONE_RESPONSE',id);
        return get.get(id);
      }
      if (get.get(id).state !== 'QUOTING' || !sameBasis(draft,basis(engine,symbol,stocks,topics,readLimits()))) {
        reject.run('STALE_PLAN',id);
        return get.get(id);
      }
      const marks = await market.prices(symbols);
      snapshot = {session,marks,symbols,receivedAt:now()};
      store.transaction(()=>{
        if (get.get(id).state !== 'QUOTING') return;
        db.prepare('INSERT INTO preview_quotes VALUES(?,?)').run(id,encode(snapshot));
        db.prepare("UPDATE paper_previews SET state='QUOTED' WHERE id=?").run(id);
      });
    }
    const {session,marks,symbols,receivedAt} = snapshot;
    const order = store.transaction(()=>{
      const pending = get.get(id);
      if (pending.state !== 'QUOTED') return;
      const latest = basis(engine,symbol,stocks,topics,readLimits());
      if (pending.deadline <= latest.at || !inside(session,latest.at) || !inside(session,receivedAt) ||
          symbols.some(code=>markAt(marks[code],receivedAt).reason) ||
          symbols.some(code=>!inside(session,Date.parse(marks[code]?.timestamp))) ||
          !sameBasis(draft,latest) || engine.outstanding().length) {
        reject.run('STALE_OR_MISSING_QUOTE',id);
        return;
      }
      const plan = planAllocation({ ...latest,marks,symbol,asOf:latest.at });
      if (plan.action !== draft.plan.action || !plan.orderShares) {
        reject.run(plan.reason ?? 'DIRECTION_CHANGED',id);
        return;
      }
      const result = engine.insert({id,symbol,side:plan.action,shares:String(plan.orderShares),price:String(plan.priceWon)},
        {previewId:id,session,marks,receivedAt,account:latest.account,plan});
      db.prepare("UPDATE paper_previews SET state='ORDERED' WHERE id=?").run(id);
      return result;
    });
    return order ? engine.advance(id) : get.get(id);
  } catch (error) {
    reject.run(error.message,id);
    return get.get(id);
  }
}
