import { randomUUID } from 'node:crypto';
import { paperBroker } from '../../adapters/paper-broker.js';

const pending = "state IN ('READY','SUBMITTING','OPEN','PARTIAL')";
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v);
function integer(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('정수 문자열 필요');
  return BigInt(value);
}

async function callBroker(broker, method, order) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('broker timeout'), { publicCode:'BROKER_TIMEOUT' }));
    }, 12000);
  });
  try {
    return await Promise.race([broker[method](order,{ signal:controller.signal }),timeout]);
  } finally { clearTimeout(timer); }
}

export class OrderEngine {
  constructor(store, broker = paperBroker, now = Date.now) {
    this.store = store;
    this.db = store.db;
    this.broker = broker;
    this.now = now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trade_orders(
        id TEXT PRIMARY KEY,broker TEXT NOT NULL,symbol TEXT NOT NULL,side TEXT NOT NULL,
        shares TEXT NOT NULL,price TEXT NOT NULL,state TEXT NOT NULL,remote_id TEXT,
        filled TEXT NOT NULL DEFAULT '0',won TEXT NOT NULL DEFAULT '0',context TEXT,
        owner TEXT,lease INTEGER DEFAULT 0,due INTEGER DEFAULT 0,failures INTEGER DEFAULT 0,error TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS broker_order ON trade_orders(broker,remote_id);
      CREATE TABLE IF NOT EXISTS trade_events(seq INTEGER PRIMARY KEY,id TEXT NOT NULL REFERENCES trade_orders(id),
        at INTEGER NOT NULL,state TEXT NOT NULL,details TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS trade_costs(symbol TEXT PRIMARY KEY,cost TEXT NOT NULL,realized TEXT NOT NULL);`);
  }

  get(id) { return this.db.prepare('SELECT * FROM trade_orders WHERE id=?').get(id); }
  outstanding() { return this.db.prepare('SELECT * FROM trade_orders WHERE '+pending+' ORDER BY rowid').all(); }
  event(id, state, details) {
    this.db.prepare('INSERT INTO trade_events(id,at,state,details) VALUES(?,?,?,?)').run(id,this.now(),state,json(details));
  }

  enqueue(order, context = null) {
    return this.store.transaction(() => this.insert(order, context));
  }

  // Caller holds BEGIN IMMEDIATE, including when calculating an automatic order.
  insert({ id, symbol, side, shares, price }, context) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,36}$/.test(id) ||
        typeof symbol !== 'string' || !/^[A-Z0-9]{6}$/.test(symbol) ||
        !['BUY','SELL'].includes(side) || integer(shares) <= 0n || integer(price) <= 0n) throw new Error('주문 입력 오류');
    shares = String(BigInt(shares));
    price = String(BigInt(price));
    const existing = this.get(id);
    if (existing) {
      if (existing.broker !== this.broker.name || existing.symbol !== symbol || existing.side !== side ||
          existing.shares !== shares || existing.price !== price) throw new Error('동일 주문 ID의 내용 충돌');
      return existing;
    }
    const account = this.store.paperAccount();
    let available = side === 'BUY' ? BigInt(account.cashWon) : BigInt(account.positions[symbol] ?? 0);
    for (const other of this.outstanding()) {
      const left = BigInt(other.shares) - BigInt(other.filled);
      if (side === 'BUY' && other.side === 'BUY') available -= left * BigInt(other.price);
      if (side === 'SELL' && other.side === 'SELL' && other.symbol === symbol) available -= left;
    }
    if (available < BigInt(shares) * (side === 'BUY' ? BigInt(price) : 1n)) throw new Error('주문 가능 현금 또는 수량 부족');
    this.db.prepare("INSERT INTO trade_orders(id,broker,symbol,side,shares,price,state,context) VALUES(?,?,?,?,?,?,'READY',?)")
      .run(id,this.broker.name,symbol,side,shares,price,json(context));
    this.event(id,'READY',{ account });
    return this.get(id);
  }

  async advance(id) {
    const owner = randomUUID();
    const order = this.store.transaction(() => {
      const row = this.get(id);
      if (!row) throw new Error('주문 ID 없음');
      if (row.broker !== this.broker.name) throw new Error('다른 주문 어댑터의 요청');
      const now = this.now();
      const context = row.state === 'READY' && JSON.parse(row.context);
      if (context?.session && !this.#currentPlan(row,context,now)) {
        this.db.prepare("UPDATE trade_orders SET state='REJECTED',error='STALE_PLAN' WHERE id=?").run(id);
        this.event(id,'REJECTED',{reason:'STALE_PLAN'});
        return;
      }
      const changed = this.db.prepare("UPDATE trade_orders SET owner=?,lease=?,state=CASE WHEN state='READY' THEN 'SUBMITTING' ELSE state END WHERE id=? AND "+pending+' AND lease<=? AND due<=?')
        .run(owner,now+30000,id,now,now);
      if (!changed.changes) return;
      if (row.state === 'READY') this.event(id,'SUBMITTING',{});
      return row;
    });
    if (!order) return this.get(id);
    try {
      if (!order.remote_id) {
        const ack = await callBroker(this.broker,order.state === 'READY' ? 'submit' : 'recover',order);
        this.store.transaction(() => {
          if (this.get(id).owner !== owner) return;
          if (ack.status === 'REJECTED') {
            this.db.prepare("UPDATE trade_orders SET state='REJECTED',owner=NULL,lease=0,error=? WHERE id=?").run(ack.reason ?? '주문 거절',id);
            this.event(id,'REJECTED',{ reason:ack.reason });
            return;
          }
          if (typeof ack.orderId !== 'string' || !ack.orderId) throw new Error('주문 접수 결과 확인 필요');
          this.db.prepare("UPDATE trade_orders SET remote_id=?,state='OPEN',failures=0,error=NULL WHERE id=?").run(ack.orderId,id);
          this.event(id,'OPEN',{ orderId:ack.orderId });
        });
      }
      const open = this.get(id);
      if (open.owner !== owner) return open;
      const report = await callBroker(this.broker,'report',open);
      this.store.transaction(() => {
        const current = this.get(id);
        if (current.owner === owner) this.#applyReport(current,report);
      });
    } catch (error) {
      this.store.transaction(() => {
        const current = this.get(id);
        if (current.owner !== owner) return;
        const due = this.now() + Math.min(60000,1000 * 2 ** Math.min(6,current.failures));
        // Adapters may attach a public error code; never persist raw broker payloads.
        const code = /^[A-Z0-9_]{1,64}$/.test(error?.publicCode ?? '') ? error.publicCode : 'BROKER_RECONCILIATION_PENDING';
        this.db.prepare('UPDATE trade_orders SET owner=NULL,lease=0,failures=failures+1,error=?,due=? WHERE id=?').run(code,due,id);
        this.event(id,current.state,{error:code,retryAt:due});
      });
    }
    return this.get(id);
  }

  #currentPlan(order, context, at) {
    if (at < context.session.start || at >= context.session.end) return false;
    if (JSON.stringify(this.store.paperAccount()) !== JSON.stringify(context.account)) return false;
    const group = this.store.scores(at).find(row => row.symbol === order.symbol);
    if (JSON.stringify(group?.evidence.map(e=>e.signalId)) !== JSON.stringify(context.plan.score.signalIds)) return false;
    return Object.values(context.marks).every(mark => {
      const age = at - Date.parse(mark.timestamp);
      return age >= -2000 && age <= 60000;
    });
  }

  #applyReport(order, report) {
    const { status, orderId } = report;
    if (order.remote_id !== orderId || !['OPEN','PARTIAL','FILLED','CANCELLED','REJECTED'].includes(status)) throw new Error('체결 응답 오류');
    const qty = integer(report.shares), total = integer(report.won), requested = BigInt(order.shares);
    const delta = qty - BigInt(order.filled), amount = total - BigInt(order.won);
    if (delta < 0n || amount < 0n || qty > requested || (delta === 0n) !== (amount === 0n) ||
        (status === 'FILLED') !== (qty === requested) || (status === 'PARTIAL' && qty === 0n) ||
        (['OPEN','REJECTED'].includes(status) && qty > 0n)) throw new Error('누적 체결 수량 또는 금액 오류');
    const buy = order.side === 'BUY', limit = BigInt(order.price) * delta;
    if (buy ? amount > limit : amount < limit) throw new Error('지정가 범위 오류');
    if (delta) {
      const before = this.store.paperAccount();
      const held = BigInt(before.positions[order.symbol] ?? 0);
      const ledger = this.db.prepare('SELECT * FROM trade_costs WHERE symbol=?').get(order.symbol);
      const cost = BigInt(ledger?.cost ?? 0), realized = BigInt(ledger?.realized ?? 0);
      const cash = BigInt(before.cashWon) + (buy ? -amount : amount);
      const shares = held + (buy ? delta : -delta);
      if (cash < 0n || shares < 0n) throw new Error('잔고 불일치');
      const disposed = buy ? 0n : cost * delta / held;
      const nextCost = buy ? cost + amount : cost - disposed;
      const profit = buy ? 0n : amount - disposed;
      const after = { cashWon:String(cash), positions:{ ...before.positions, [order.symbol]:String(shares) } };
      this.db.prepare('UPDATE paper_account SET cash_won=?,positions=? WHERE id=1').run(after.cashWon,json(after.positions));
      this.db.prepare('INSERT INTO trade_costs VALUES(?,?,?) ON CONFLICT(symbol) DO UPDATE SET cost=excluded.cost,realized=excluded.realized')
        .run(order.symbol,String(nextCost),String(realized+profit));

      this.event(order.id,status,{delta,amount,before,after,costWon:nextCost,realizedWon:profit,
        averageCostWon:shares ? (nextCost+shares/2n)/shares : 0n,
        unrealizedWon:shares*amount/delta-nextCost,realizedTotalWon:realized+profit,
        costPolicy:'PAPER_ZERO_V1',feeWon:0n,taxWon:0n});
    } else if (status !== order.state) this.event(order.id,status,{reason:report.reason});
    this.db.prepare('UPDATE trade_orders SET state=?,filled=?,won=?,owner=NULL,lease=0,due=?,failures=0,error=? WHERE id=?')
      .run(status,String(qty),String(total),this.now()+1000,report.reason ?? null,order.id);
  }

  async resume() {
    const rows = [];
    for (const order of this.outstanding()) {
      if (order.broker === this.broker.name) rows.push(await this.advance(order.id));
    }
    return rows;
  }
}
