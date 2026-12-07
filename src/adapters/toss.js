import {profile} from '../application/profile.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const exec = promisify(execFile);
const origin = 'https://openapi.tossinvest.com';
const tokenCache = new WeakMap();
const retryWindows = new WeakMap();

const keychainRead = async account => (await exec('/usr/bin/security',
  ['find-generic-password', '-s', 'news-paper-trading.toss', '-a', account, '-w'],{timeout:45000})).stdout.trim();

export async function tossCredentials(env = profile.getStore()?.auth ?? process.env, read = keychainRead) {
  if (env.TOSS_CLIENT_ID && env.TOSS_CLIENT_SECRET) {
    return { client_id:env.TOSS_CLIENT_ID, client_secret:env.TOSS_CLIENT_SECRET };
  }
  let saved;
  try {
    try { saved = await read('credentials-v1'); }
    catch (error) { if (error.code !== 44) throw error; } // security: errSecItemNotFound
    const pair = saved === undefined ? { client_id:env.TOSS_CLIENT_ID || await read('client_id'),
      client_secret:env.TOSS_CLIENT_SECRET || await read('client_secret') } : JSON.parse(saved);
    if (![pair.client_id,pair.client_secret].every(value => typeof value === 'string' && value.trim())) {
      throw new Error('인증키 형식 오류');
    }
    const client_id = env.TOSS_CLIENT_ID || pair.client_id;
    const client_secret = env.TOSS_CLIENT_SECRET || pair.client_secret;
    return { client_id, client_secret };
  } catch {
    throw new Error('토스증권 인증키를 읽을 수 없습니다. npm run settings에서 키를 저장하고 키체인 접근을 허용하세요.');
  }
}

async function keychainRevision() {
  try {
    return await readFile(join(homedir(),'Library','Application Support','news-paper-trading','key-revision'),'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export function savedKeyReader({load = () => tossCredentials({}), revision = keychainRevision} = {}) {
  let entry;
  return {
    async get() {
      const revisionBefore = await revision();
      if (entry?.revision === revisionBefore) return entry.credentials;
      const current = {revision:revisionBefore};
      entry = current;
      current.credentials = (async()=>{
        try {
          const keys = await load();
          const revisionAfter = await revision();
          if (entry !== current || revisionAfter !== revisionBefore) {
            throw new Error('토스 인증 정보가 변경되었습니다. 다시 확인하세요.');
          }
          return keys;
        } catch (error) {
          if (entry === current) entry = undefined;
          throw error;
        }
      })();
      return current.credentials;
    },
    clear() { entry = undefined; }
  };
}

const savedKeys = savedKeyReader();

async function request(fetcher, path, options) {
  const endpoint = path.split('?')[0];
  const group = { '/oauth2/token':'AUTH', '/api/v1/prices':'MARKET_DATA',
    '/api/v1/stocks':'STOCK', '/api/v1/market-calendar/KR':'MARKET_INFO' }[endpoint];
  const blockedUntil = retryWindows.get(fetcher)?.get(group);
  if (blockedUntil > Date.now()) throw new Error('토스증권 '+group+' 조회 제한 · '+new Date(blockedUntil).toISOString()+' 이후 재시도');
  const response = await fetcher(origin + path, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  const remaining = response.headers?.get('x-ratelimit-remaining');
  const reset = response.status === 429 ? response.headers?.get('retry-after') :
    remaining === '0' ? response.headers?.get('x-ratelimit-reset') : null;
  if (reset) {
    const until = /^\d+(?:\.\d+)?$/u.test(reset) ? Date.now()+Number(reset)*1000 : Date.parse(reset);
    if (Number.isFinite(until) && until > Date.now()) {
      const windows = retryWindows.get(fetcher) ?? new Map();
      windows.set(group,until);
      retryWindows.set(fetcher,windows);
    }
  }
  if (!response.ok) {
    const hint = {400:'입력값·요청 형식 확인',401:'인증키·토큰 확인',403:'허용 IP·접근 권한 확인',429:'조회 한도 도달'}[response.status];
    const cachedToken = tokenCache.get(fetcher)?.accessToken;
    if (response.status === 401 && cachedToken && options.headers?.Authorization === 'Bearer '+cachedToken) tokenCache.delete(fetcher);
    throw new Error('토스증권 ' + endpoint + ' HTTP ' + response.status + (hint ? ' · ' + hint : ''));
  }
  try { return await response.json(); }
  catch { throw new Error('토스증권 '+endpoint+' JSON 응답 형식 오류'); }
}

export async function tossAccessToken(fetcher = fetch) {
  const env = profile.getStore()?.auth ?? process.env;
  if (env.TOSS_ACCESS_TOKEN) return env.TOSS_ACCESS_TOKEN;
  const keys = env.TOSS_CLIENT_ID || env.TOSS_CLIENT_SECRET ? await tossCredentials(env) : await savedKeys.get();
  return tokenFor(keys,fetcher);
}

async function tokenFor({client_id,client_secret},fetcher) {
  const previous = tokenCache.get(fetcher);
  if (previous?.client_id === client_id && previous.client_secret === client_secret) {
    if (previous.pending) return previous.pending;
    if (previous.validUntil > Date.now()) return previous.accessToken;
  }
  const current = { client_id,client_secret };
  current.pending = (async()=>{
    const body = new URLSearchParams({ grant_type:'client_credentials', client_id, client_secret });
    const token = await request(fetcher, '/oauth2/token', { method:'POST', body });
    if (token.token_type !== 'Bearer' || typeof token.access_token !== 'string' || !token.access_token) {
      throw new Error('토스증권 토큰 응답 오류');
    }
    const ttl = Number(token.expires_in);
    current.validUntil = Date.now() + (Number.isFinite(ttl) && ttl > 0 ? ttl * 1000 - 5000 : 0);
    current.accessToken = token.access_token;
    if (tokenCache.get(fetcher) !== current) throw new Error('토스 인증 정보가 변경되었습니다. 다시 확인하세요.');
    return current.accessToken;
  })();
  tokenCache.set(fetcher,current);
  try { return await current.pending; }
  finally { current.pending = undefined; }
}

// Drain each market-data group in order, giving waiting execution requests priority.
const priceQueues = new WeakMap();
function schedulePrice(fetcher,execution,work) {
  let queue = priceQueues.get(fetcher);
  if (!queue) {
    queue = {orders:[],display:[],busy:false};
    priceQueues.set(fetcher,queue);
  }
  return new Promise((resolve,reject)=>{
    (execution ? queue.orders : queue.display).push({work,resolve,reject});
    if (queue.busy) return;
    queue.busy = true;
    void (async()=>{
      let task;
      while ((task = queue.orders.shift() ?? queue.display.shift())) {
        try { task.resolve(await task.work()); }
        catch (error) { task.reject(error); }
      }
      queue.busy = false;
    })();
  });
}

export async function tossPrices(symbols, { fetcher = fetch, getToken = tossAccessToken, execution = false } = {}) {
  const codes = [...new Set(symbols)];
  if (!codes.every(code => typeof code === 'string' && /^[0-9A-Z]{6}$/.test(code))) throw new Error('국내 종목 코드 오류');
  const marks = Object.create(null);
  if (!codes.length) return marks;
  const token = await getToken(fetcher);
  for (let offset = 0; offset < codes.length; offset += 200) {
    const batch = codes.slice(offset, offset + 200);
    const { result } = await schedulePrice(fetcher,execution,()=>request(fetcher, '/api/v1/prices?symbols=' + batch.join(','), {
      headers: { Authorization: 'Bearer ' + token }
    }));
    if (!Array.isArray(result)) throw new Error('토스증권 시세 응답 오류');
    for (const row of result) {
      if (!row || !batch.includes(row.symbol) || Object.hasOwn(marks, row.symbol)) {
        throw new Error('토스증권 시세 종목 불일치 또는 중복');
      }
      const { lastPrice, currency, timestamp } = row;
      marks[row.symbol] = { lastPrice, currency, timestamp: timestamp ?? null };
    }
  }
  return marks;
}

export const tradingDate = at => new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Seoul' }).format(at);

function sessionBounds(startTime,endTime,date) {
  const start = Date.parse(startTime), end = Date.parse(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end ||
      tradingDate(start) !== date || tradingDate(end) !== date) throw new Error('토스 장 일정 오류');
  return {start,end};
}

export async function tradingSession(date,token,at = Date.now(),fetcher = fetch) {
  const { result } = await request(fetcher,'/api/v1/market-calendar/KR?date='+date,{
    headers:{Authorization:'Bearer '+token}
  });
  if (result?.today?.date !== date) throw new Error('토스 장 일정 기준일 불일치');
  const {regularMarket,afterMarket} = result.today.integrated ?? {};
  if (regularMarket) {
    const regular = sessionBounds(regularMarket.startTime,regularMarket.endTime,date);
    if (regular.start <= at && at < regular.end) return {...regular,kind:'REGULAR'};
  }
  // Toss supplies the NXT auction end only on days with an NXT after-market.
  if (!afterMarket?.singlePriceAuctionEndTime) return null;
  const scheduled = sessionBounds(afterMarket.startTime,afterMarket.endTime,date);
  const start = Date.parse(afterMarket.singlePriceAuctionEndTime);
  if (!Number.isFinite(start) || start < scheduled.start || start >= scheduled.end) throw new Error('토스 장후 일정 오류');
  const end = Math.min(scheduled.end,Date.parse(date+'T20:00:00+09:00'));
  return start <= at && at < end ? {start,end,kind:'NXT_AFTER'} : null;
}

export async function tossNxtTradable(symbols,{fetcher=fetch,getToken=tossAccessToken}={}) {
  const result = new Set(), codes = [...new Set(symbols)];
  if (!codes.every(code=>typeof code === 'string' && /^[0-9A-Z]{6}$/u.test(code))) throw new Error('국내 종목 코드 오류');
  if (!codes.length) return result;
  const token = await getToken(fetcher);
  for (let offset=0; offset<codes.length; offset+=200) {
    const batch = codes.slice(offset,offset+200);
    const {result:stocks} = await request(fetcher,'/api/v1/stocks?symbols='+batch.join(','),{
      headers:{Authorization:'Bearer '+token}
    });
    if (!Array.isArray(stocks)) throw new Error('토스증권 종목 조회 응답 오류');
    const seen = new Set();
    for (const row of stocks) {
      if (!row || !batch.includes(row.symbol) || seen.has(row.symbol)) throw new Error('토스증권 종목 조회 불일치 또는 중복');
      seen.add(row.symbol);
      const detail = row.koreanMarketDetail;
      if (row.status === 'ACTIVE' && row.currency === 'KRW' && detail?.nxtSupported === true &&
          detail.nxtTradingSuspended === false && detail.liquidationTrading === false) result.add(row.symbol);
    }
  }
  return result;
}

export function invalidateToken(fetcher = fetch) {
  savedKeys.clear();
  tokenCache.delete(fetcher);
}

export async function checkConnection(pair, {fetcher=fetch, now=Date.now, session=tradingSession}={}) {
  const token = pair ? await tokenFor(pair,fetcher) : await tossAccessToken(fetcher);
  const marks = await tossPrices(['005930'],{fetcher,getToken:()=>token});
  const mark = marks['005930'];
  if (mark?.currency !== 'KRW' || typeof mark.lastPrice !== 'string' ||
      !/^\d+(?:\.0+)?$/u.test(mark.lastPrice) || BigInt(mark.lastPrice.split('.')[0]) <= 0n) {
    throw new Error('기준 종목의 원화 현재가를 확인할 수 없습니다.');
  }
  const at = now(), stamp = Date.parse(mark.timestamp);
  const hours = await session(tradingDate(at),token,at,fetcher);
  const ready = hours && hours.start <= at && at < hours.end &&
    hours.start <= stamp && stamp < hours.end && at-stamp >= -2000 && at-stamp <= 60000;
  return {connected:true, status:ready ? '연결됨 · 주문용 시세 확인' : '연결됨 · 주문용 시세 대기',
    checkedAt:new Date(at).toISOString(),symbol:'005930',priceWon:mark.lastPrice,priceAt:mark.timestamp};
}
