import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { NewsStore } from '../adapters/store.js';

export const loadJSON = async path => JSON.parse(await readFile(path, 'utf8'));
import {profile} from '../application/profile.js';
export {profile};
const defaultConfig = new URL('../../config/news.json', import.meta.url);
export function newsConfigPaths() {
  const custom = profile.getStore() ? profile.getStore().config : process.env.NEWS_CONFIG;
  return { base: custom || defaultConfig, editable: custom || join(homedir(), 'Library', 'Application Support', 'news-paper-trading', 'feeds.json') };
}

export async function loadNewsConfig({ base, editable } = newsConfigPaths()) {
  const config = await loadJSON(base);
  if (base === editable) return config;
  let overrides;
  try { overrides = await loadJSON(editable); }
  catch (error) { if (error.code === 'ENOENT') return config; throw error; }
  if (!Array.isArray(overrides.feeds)) throw new Error('저장된 RSS 목록 형식 오류');
  return { ...config, feeds: overrides.feeds };
}

export async function openNewsStore(path = process.env.NEWS_DB || join(homedir(), 'Library', 'Application Support', 'news-paper-trading', 'news.sqlite')) {
  if (path !== ':memory:') await mkdir(dirname(path), { recursive:true, mode:0o700 });
  return new NewsStore(path);
}
