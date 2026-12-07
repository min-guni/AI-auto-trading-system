import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { digest } from '../news/feed.js';
import { sameReport } from '../news/cluster.js';
import { dictionaryVersion } from '../engines/analysis/sectors.js';
import { aggregate } from '../engines/analysis/score.js';

const day = 86400000;
export class NewsStore {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS krx_universe(id INTEGER PRIMARY KEY CHECK(id=1), day TEXT NOT NULL, list TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS trading_policy(id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_account(id INTEGER PRIMARY KEY CHECK(id=1), cash_won TEXT NOT NULL, positions TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS feeds(url TEXT PRIMARY KEY, etag TEXT, modified TEXT, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, version INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS articles(id INTEGER PRIMARY KEY, event INTEGER NOT NULL REFERENCES events,
        url TEXT NOT NULL UNIQUE, last_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS identities(key TEXT PRIMARY KEY, article INTEGER NOT NULL REFERENCES articles);
      CREATE TABLE IF NOT EXISTS sources(feed TEXT, article INTEGER REFERENCES articles, PRIMARY KEY(feed,article));
      CREATE TABLE IF NOT EXISTS seen(article INTEGER REFERENCES articles, hash TEXT, PRIMARY KEY(article,hash));
      CREATE TABLE IF NOT EXISTS source_changes(article INTEGER REFERENCES articles, hash TEXT, content TEXT, PRIMARY KEY(article,hash));
      CREATE TABLE IF NOT EXISTS inputs(event INTEGER, version INTEGER, kind TEXT, text TEXT, status TEXT,
        PRIMARY KEY(event,version), FOREIGN KEY(event,version) REFERENCES versions(event,version));
      CREATE TABLE IF NOT EXISTS conflicts(feed TEXT, guid TEXT, url TEXT, UNIQUE(feed,guid,url));
      CREATE TABLE IF NOT EXISTS versions(event INTEGER REFERENCES events, version INTEGER, title TEXT NOT NULL,
        text TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL, published INTEGER, signature TEXT NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, ready INTEGER NOT NULL DEFAULT 0,
        owner TEXT, lease INTEGER, analysis TEXT, error TEXT, PRIMARY KEY(event,version));
      CREATE TABLE IF NOT EXISTS feed_health(url TEXT PRIMARY KEY,last_success INTEGER,attempted INTEGER,retry INTEGER,error TEXT);
      CREATE TABLE IF NOT EXISTS analysis_attempts(event INTEGER,version INTEGER,owner TEXT PRIMARY KEY,
        started INTEGER NOT NULL,finished INTEGER,state TEXT,error TEXT);
      CREATE TABLE IF NOT EXISTS retention(id INTEGER PRIMARY KEY CHECK(id=1), days INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS by_created ON events(created);
    `);
  }
  close() { this.db.close(); }
  paperAccount() {
    this.db.prepare("INSERT OR IGNORE INTO paper_account VALUES(1,'10000000','{}')").run();
    const row = this.db.prepare('SELECT cash_won,positions FROM paper_account WHERE id=1').get();
    return { cashWon: row.cash_won, positions: JSON.parse(row.positions) };
  }
  marketList() {
    return this.db.prepare('SELECT day,list FROM krx_universe WHERE id=1').get();
  }
  saveMarketList(day, list) {
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO krx_universe VALUES(1,?,?) ON CONFLICT(id) DO UPDATE
        SET day=excluded.day,list=excluded.list WHERE excluded.day>krx_universe.day
        OR (excluded.day=krx_universe.day AND json_array_length(krx_universe.list,'$[0]')<5)`).run(day, list);
      return this.marketList();
    });
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  checkpoint(url) { return this.db.prepare('SELECT * FROM feeds WHERE url=?').get(url); }
  ingest(feed, items, validators, revision, now) {
    return this.transaction(()=>this.registerBatch({feed,items,validators,revision,at:now}, new Set()));
  }
  registerBatch({feed,items,validators,revision,at}, newEvents) {
    if ((this.checkpoint(feed.url)?.revision ?? 0) !== revision) return { superseded:true,articles:0 };
    let articles = 0;
    for (const item of items) articles += this.register(feed,item,at,newEvents);
    this.db.prepare('INSERT OR REPLACE INTO feeds VALUES(?,?,?,?)')
      .run(feed.url,validators.etag,validators.modified,revision+1);
    return { articles };
  }
  register(feed, item, now, newEvents = new Set()) {
    const db = this.db;
    const keys = ['url:' + item.url];
    if (item.guid) keys.push(JSON.stringify([feed.publisher, item.guid]));
    const ids = new Set(keys.map(key => db.prepare('SELECT article FROM identities WHERE key=?').get(key)?.article)
      .filter(id => id !== undefined));
    if (ids.size > 1) {
      db.prepare('INSERT OR IGNORE INTO conflicts VALUES(?,?,?)').run(feed.url, item.guid, item.url);
      return 0;
    }
    const signature = digest(JSON.stringify([item.title, item.text]));
    const hash = digest(JSON.stringify([signature, item.published, item.kind]));
    let article = [...ids][0];
    let event, version;
    if (article !== undefined) {
      event = db.prepare('SELECT event FROM articles WHERE id=?').get(article).event;
    } else {
      // Historical versions identify late reprints of material already corrected.
      const candidates = item.text ? db.prepare(`SELECT e.id,v.title,v.text FROM events e JOIN versions v ON v.event=e.id
        WHERE e.created>? AND v.text<>'' ORDER BY e.id,v.version DESC`).all(now-3*day) : [];
      const match = candidates.find(candidate => sameReport(candidate,item));
      event = match?.id ?? Number(db.prepare('INSERT INTO events(version,created) VALUES(0,?)').run(now).lastInsertRowid);
      article = Number(db.prepare('INSERT INTO articles(event,url,last_hash) VALUES(?,?,?)').run(event,item.url,hash).lastInsertRowid);
      if (!match) newEvents.add(event);
      if (match && newEvents.has(event)) {
        const first = db.prepare('SELECT * FROM versions WHERE event=? AND version=1').get(event);
        const quality = row => [Number(row.published !== null),Number(row.kind === 'BODY'),row.text.trim().length];
        const a = quality(item), b = quality(first);
        const difference = a.map((value,i)=>value-b[i]).find(value=>value !== 0);
        if (difference > 0 && db.prepare('SELECT version FROM events WHERE id=?').get(event).version === 1) {
          db.prepare('UPDATE versions SET title=?,text=?,kind=?,url=?,published=?,signature=?,state=? WHERE event=? AND version=1')
            .run(item.title,item.text,item.kind,item.url,item.published,signature,item.published === null ? 'READ_ONLY' : 'PENDING',event);
        }
      }
      if (match) db.prepare('INSERT INTO seen VALUES(?,?)').run(article, hash);
    }
    for (const key of keys) db.prepare('INSERT OR IGNORE INTO identities VALUES(?,?)').run(key,article);
    db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?)').run(feed.url,article);
    if (!db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?)').run(article, hash).changes) return 0;
    const representative = db.prepare(`SELECT a.id FROM versions v JOIN identities i ON i.key=('url:'||v.url) JOIN articles a ON a.id=i.article WHERE v.event=? ORDER BY v.version DESC LIMIT 1`).get(event)?.id ?? article;
    if (article !== representative) {
      db.prepare('INSERT INTO source_changes VALUES(?,?,?)').run(article,hash,JSON.stringify(item));
      // A syndicated source can flag a correction for review, but cannot replace the representative.
      if (/정정|바로잡/.test(item.title)) {
        db.prepare("UPDATE versions SET state='NEEDS_REVIEW',owner=NULL,lease=NULL WHERE event=? AND version=(SELECT version FROM events WHERE id=?)")
          .run(event,event);
      }
      return 0;
    }
    const current = db.prepare(`SELECT v.* FROM events e JOIN versions v ON e.id=v.event AND e.version=v.version
      WHERE e.id=?`).get(event);
    // A publisher re-stamping identical content does not restart its 24-hour signal window.
    if (current?.signature === signature && current.kind === item.kind && current.published !== null) return 0;
    db.prepare("UPDATE versions SET state='SUPERSEDED' WHERE event=? AND state IN ('PENDING','RETRY_WAIT','BLOCKED')")
      .run(event);
    version = db.prepare('UPDATE events SET version=version+1 WHERE id=? RETURNING version').get(event).version;
    db.prepare('UPDATE articles SET last_hash=? WHERE id=?').run(hash,article);
    const canReadBody = feed.articleHosts?.includes(new URL(item.url).hostname);
    const state = (item.text || canReadBody) && item.published !== null ? 'PENDING' : 'READ_ONLY';
    db.prepare(`INSERT INTO versions(event,version,title,text,kind,url,published,signature,state)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(event,version,item.title,item.text,item.kind,item.url,item.published,signature,state);
    return 1;
  }
  claim(now) {
    return this.transaction(() => {
      this.db.prepare("UPDATE versions SET state='DEAD',error='LEASE_EXHAUSTED',owner=NULL,lease=NULL WHERE state='RUNNING' AND lease<=? AND attempts>=3")
        .run(now);
      this.db.prepare("UPDATE versions SET state='EXPIRED' WHERE state IN ('PENDING','RETRY_WAIT','BLOCKED') AND published<=?")
        .run(now-day);
      const active = this.db.prepare("SELECT 1 FROM versions WHERE state='RUNNING' AND lease>? LIMIT 1").get(now);
      if (active) return;
      const job = this.db.prepare(`SELECT v.* FROM versions v JOIN events e ON v.event=e.id AND v.version=e.version
        WHERE v.published>? AND v.published<=? AND
        ((v.state IN ('PENDING','RETRY_WAIT') AND v.ready<=?) OR (v.state='RUNNING' AND v.lease<=?))
        ORDER BY v.published DESC,v.event LIMIT 1`).get(now-day,now,now,now);
      if (!job) return;
      this.db.prepare("UPDATE analysis_attempts SET state='LEASE_EXPIRED',finished=? WHERE finished IS NULL AND event=? AND version=?")
        .run(now,job.event,job.version);
      job.owner = randomUUID();
      this.db.prepare("INSERT INTO analysis_attempts(event,version,owner,started,state) VALUES(?,?,?,?,'RUNNING')")
        .run(job.event,job.version,job.owner,now);
      this.db.prepare("UPDATE versions SET state='RUNNING',owner=?,lease=?,attempts=attempts+1 WHERE event=? AND version=?")
        .run(job.owner,now+180000,job.event,job.version);
      return job;
    });
  }
  sourceUrls(url) {
    return this.db.prepare("SELECT feed FROM sources JOIN identities ON identities.article=sources.article WHERE key=?")
      .all('url:'+url).map(row=>row.feed);
  }
  savedInput(job) {
    return this.db.prepare('SELECT kind,text,status FROM inputs WHERE event=? AND version=?').get(job.event,job.version);
  }
  renew(job, now) {
    return this.db.prepare("UPDATE versions SET lease=? WHERE event=? AND version=? AND state='RUNNING' AND owner=? AND lease>? AND version=(SELECT version FROM events WHERE id=?)")
      .run(now+180000,job.event,job.version,job.owner,now,job.event).changes === 1;
  }
  saveInput(job, input, now) {
    return this.transaction(() => {
      const valid = this.db.prepare("SELECT 1 FROM versions WHERE event=? AND version=? AND state='RUNNING' AND owner=? AND lease>?")
        .get(job.event,job.version,job.owner,now);
      if (!valid) throw new Error('LEASE_LOST');
      this.db.prepare('INSERT OR IGNORE INTO inputs VALUES(?,?,?,?,?)')
        .run(job.event,job.version,input.kind,input.text,input.status);
      return this.savedInput(job);
    });
  }
  finish(job, analysis, failure, now) {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT e.version AS current,v.attempts FROM versions v JOIN events e ON e.id=v.event
        WHERE v.event=? AND v.version=? AND v.owner=? AND v.lease>? AND v.state='RUNNING'`)
        .get(job.event,job.version,job.owner,now);
      if (!row) return 'LEASE_LOST';
      let state = 'DONE';
      if (row.current !== job.version) state = 'SUPERSEDED';
      else if (analysis?.scope === 'TITLE_ONLY') state = 'READ_ONLY';
      else if (failure) state = failure.blocked ? 'BLOCKED' : row.attempts >= 3 ? 'DEAD' : 'RETRY_WAIT';
      const ready = now + 30000 * 2 ** Math.min(row.attempts - 1, 2) + Math.floor(Math.random()*1000);
      this.db.prepare('UPDATE versions SET state=?,analysis=?,error=?,owner=NULL,lease=NULL,ready=? WHERE event=? AND version=?')
        .run(state,analysis ? JSON.stringify(analysis) : null,failure?.message ?? null,ready,job.event,job.version);
      this.db.prepare('UPDATE analysis_attempts SET finished=?,state=?,error=? WHERE owner=?')
        .run(now,state,failure?.message ?? null,job.owner);
      return state;
    });
  }
  scores(now, stocks, topics) {
    const rows = this.db.prepare(`SELECT v.*, COALESCE(i.kind,v.kind) AS input_kind FROM events e
      JOIN versions v ON v.event=e.id AND v.version=e.version LEFT JOIN inputs i ON i.event=v.event AND i.version=v.version
      WHERE v.state='DONE' AND v.published>? AND v.published<=? ORDER BY v.event`).all(now-day,now);
    const dictionary = stocks && dictionaryVersion(stocks,topics);
    return aggregate(rows.map(row => ({ ...row, kind:row.input_kind, analysis: JSON.parse(row.analysis) })).filter(row => !dictionary || row.analysis.dictionary === dictionary));
  }
  orderSignalIds(evidence, symbol) {
    const statement = this.db.prepare(`SELECT MIN(v.version) AS version FROM versions v
      WHERE v.event=? AND json_extract(v.analysis,'$.inputHash')=? AND EXISTS (
        SELECT 1 FROM json_each(v.analysis,'$.signals')
        WHERE json_extract(value,'$.symbol')=? AND json_extract(value,'$.status')='VERIFIED'
      )`);
    return evidence.map(item=>{
      const previous = item.inputHash && statement.get(item.event,item.inputHash,symbol).version;
      return previous ? [item.event,previous,symbol].join('/') : item.signalId;
    });
  }
  history(limit = -1) {
    return this.db.prepare('SELECT v.event,v.version,v.title,v.url,v.published,COALESCE(i.kind,v.kind) AS kind,v.state,v.error,v.analysis FROM versions v LEFT JOIN inputs i ON v.event=i.event AND v.version=i.version ORDER BY v.event DESC,v.version DESC LIMIT ?')
      .all(limit).map(row => ({ ...row, analysis: JSON.parse(row.analysis) }));
  }
  reanalyze(event) {
    return this.transaction(() => this.#newVersion(event));
  }
  #newVersion(event) {
    const updated = this.db.prepare('UPDATE events SET version=version+1 WHERE id=? RETURNING version').get(event);
    if (!updated) throw new Error('UNKNOWN_EVENT');
    this.db.prepare(`INSERT INTO versions(event,version,title,text,kind,url,published,signature,state)
      SELECT event,?,title,text,kind,url,published,signature,'PENDING' FROM versions WHERE event=? AND version=?`)
      .run(updated.version,event,updated.version-1);
    return updated.version;
  }
  queueForDictionary(dictionary, now) {
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT v.event FROM versions v JOIN events e ON e.id=v.event AND e.version=v.version
        WHERE v.state='DONE' AND v.published>? AND v.published<=? AND (
          json_extract(v.analysis,'$.dictionary') IS NOT ? OR
          (COALESCE(json_extract(v.analysis,'$.contract'),0)<3 AND NOT EXISTS (
            SELECT 1 FROM json_each(v.analysis,'$.signals') WHERE json_extract(value,'$.status')='VERIFIED'
          ))
        )`)
        .all(now-day,now,dictionary);
      for (const row of rows) this.#newVersion(row.event);
    });
  }
  feedResult(url, at, error) {
    this.db.prepare(`INSERT INTO feed_health VALUES(?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET
      last_success=COALESCE(excluded.last_success,last_success),attempted=excluded.attempted,
      retry=excluded.retry,error=excluded.error`).run(url,error ? null : at,at,at+300000,error ?? null);
  }
  retentionDays() {
    return this.db.prepare('SELECT days FROM retention WHERE id=1').get()?.days ?? 0;
  }
  applyRetention(days = this.retentionDays(), now = Date.now()) {
    if (!Number.isSafeInteger(days) || days < 0 || days > 3650) throw new Error('보관 기간은 0~3650일입니다.');
    return this.transaction(()=>{
      this.db.prepare('INSERT OR REPLACE INTO retention VALUES(1,?)').run(days);
      if (!days) return {days,removed:0};
      const cutoff = now - days * day;
      // Keep the whole event while a correction or a retry can still use its source.
      const expired = `SELECT e.id FROM events e WHERE e.created<=? AND NOT EXISTS
        (SELECT 1 FROM versions v WHERE v.event=e.id AND
        (v.published>? OR v.state IN ('PENDING','RUNNING','RETRY_WAIT','BLOCKED')))`;
      this.db.prepare(`DELETE FROM inputs WHERE event IN (${expired})`).run(cutoff,cutoff);
      this.db.prepare(`DELETE FROM source_changes WHERE article IN
        (SELECT id FROM articles WHERE event IN (${expired}))`).run(cutoff,cutoff);
      const {changes} = this.db.prepare(`UPDATE versions SET text='' WHERE text<>'' AND event IN (${expired})`).run(cutoff,cutoff);
      return {days,removed:changes};
    });
  }
  unblock() {
    return this.db.prepare("UPDATE versions SET state='PENDING',attempts=0,ready=0 WHERE state='BLOCKED'").run().changes;
  }
}
