import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const origin = 'https://openapi.tossinvest.com';

const keychainRead = async account => (await exec('/usr/bin/security',
  ['find-generic-password', '-s', 'news-paper-trading.toss', '-a', account, '-w'])).stdout.trim();

export async function tossCredentials(env = process.env, read = keychainRead) {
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

async function request(fetcher, path, options) {
  const response = await fetcher(origin + path, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const hint = {401:'인증키·토큰 확인',403:'허용 IP·접근 권한 확인',429:'조회 한도 도달'}[response.status];
    throw new Error('토스증권 ' + path.split('?')[0] + ' HTTP ' + response.status + (hint ? ' · ' + hint : ''));
  }
  return response.json();
}

export async function tossAccessToken(fetcher = fetch) {
  if (process.env.TOSS_ACCESS_TOKEN) return process.env.TOSS_ACCESS_TOKEN;
  const { client_id, client_secret } = await tossCredentials();
  const body = new URLSearchParams({ grant_type:'client_credentials', client_id, client_secret });
  const token = await request(fetcher, '/oauth2/token', { method:'POST', body });
  if (token.token_type !== 'Bearer' || typeof token.access_token !== 'string' || !token.access_token) {
    throw new Error('토스증권 토큰 응답 오류');
  }
  return token.access_token;
}

export async function tossPrices(symbols, { fetcher = fetch, getToken = tossAccessToken } = {}) {
  const codes = [...new Set(symbols)];
  if (!codes.every(code => typeof code === 'string' && /^[0-9A-Z]{6}$/.test(code))) throw new Error('국내 종목 코드 오류');
  const marks = Object.create(null);
  if (!codes.length) return marks;
  const token = await getToken(fetcher);
  for (let offset = 0; offset < codes.length; offset += 200) {
    const batch = codes.slice(offset, offset + 200);
    const { result } = await request(fetcher, '/api/v1/prices?symbols=' + batch.join(','), {
      headers: { Authorization: 'Bearer ' + token }
    });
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

export async function regularSession(date, token) {
  const { result } = await request(fetch, '/api/v1/market-calendar/KR?date=' + date, {
    headers:{ Authorization:'Bearer ' + token }
  });
  if (result?.today?.date !== date) throw new Error('토스 장 일정 기준일 불일치');
  const regular = result.today.integrated?.regularMarket;
  if (!regular) return null;
  const start = Date.parse(regular.startTime), end = Date.parse(regular.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end ||
      tradingDate(start) !== date || tradingDate(end) !== date) throw new Error('토스 장 일정 오류');
  return { start, end };
}
