import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { NewsStore } from '../adapters/store.js';

export const loadJSON = async path => JSON.parse(await readFile(path, 'utf8'));
export const loadNewsConfig = () => loadJSON(process.env.NEWS_CONFIG || new URL('../../config/news.json', import.meta.url));

export async function openNewsStore(path = process.env.NEWS_DB || join(homedir(), 'Library', 'Application Support', 'news-paper-trading', 'news.sqlite')) {
  if (path !== ':memory:') await mkdir(dirname(path), { recursive:true, mode:0o700 });
  return new NewsStore(path);
}
