import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { defaultSectors, listingSectors } from '../engines/analysis/sectors.js';

const exec = promisify(execFile);
const parser = fileURLToPath(new URL('../adapters/kind_list.py', import.meta.url));
const source = 'https://kind.krx.co.kr/corpgeneral/corpList.do?method=download&searchType=13';
const kstDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' });

export async function loadUniverse(store, config, { now = Date.now(), fetcher = fetch } = {}) {
  if (config.stocks) return { stocks: config.stocks, sectors: defaultSectors, source: 'NEWS_CONFIG' };
  const day = kstDay.format(now);
  let saved = store.marketList();
  let list = saved && JSON.parse(saved.list);
  if (!saved || saved.day < day || list[0]?.length < 5) {
    const response = await fetcher(source, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('KIND 상장법인목록 HTTP ' + response.status);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > 12 * 1024 * 1024) throw new Error('KIND 상장법인목록 크기 초과');
    const child = exec('python3', [parser], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
    child.child.stdin.on('error', () => {});
    child.child.stdin.end(body);
    const { stdout } = await child;
    saved = store.saveMarketList(day, stdout);
    list = JSON.parse(saved.list);
  }
  const stocks = {};
  const markets = {};
  for (const [code, name, market] of list) {
    stocks[code] = [...new Set([name, ...(config.aliases?.[code] ?? [])])];
    markets[market] = (markets[market] ?? 0) + 1;
  }
  return { stocks, sectors:listingSectors(list), markets, asOf: saved.day, source };
}
