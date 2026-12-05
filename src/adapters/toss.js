import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const origin = 'https://openapi.tossinvest.com';

async function keychainValue(account) {
  try {
    const { stdout } = await exec('/usr/bin/security', ['find-generic-password', '-s', 'news-paper-trading.toss', '-a', account, '-w']);
    return stdout.trim();
  } catch {
    throw new Error('토스증권 인증키 필요: 로그인 키체인의 news-paper-trading.toss 항목에 client_id와 client_secret을 등록하세요.');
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
  const client_id = process.env.TOSS_CLIENT_ID || await keychainValue('client_id');
  const client_secret = process.env.TOSS_CLIENT_SECRET || await keychainValue('client_secret');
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
