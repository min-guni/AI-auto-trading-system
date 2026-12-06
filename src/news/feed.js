import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(value).digest('hex');
const maxBytes = 2 * 1024 * 1024;
const parser = fileURLToPath(new URL('../adapters/feed_parser.py', import.meta.url));

export function canonicalUrl(raw, base) {
  if (!raw) return null;
  try {
    const url = new URL(raw, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.*|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.href;
  } catch { return null; }
}

export function parseFeed(bytes, base) {
  if (bytes.length > maxBytes) throw new Error('RSS_SIZE_LIMIT');
  const result = spawnSync('python3', [parser], { input: bytes, timeout: 10000, maxBuffer: 12 * maxBytes });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('RSS_PARSE_FAILED');
  const rows = [];
  for (const item of JSON.parse(result.stdout)) {
    const url = canonicalUrl(item.url, base);
    if (!url || !item.title) continue;
    const hasZone = /(?:Z|UTC|GMT|[+-]\d{2}:?\d{2})$/i.test(item.published);
    const timestamp = hasZone ? Date.parse(item.published) : NaN;
    const text = (item.body || item.excerpt).normalize('NFC').slice(0, 12000);
    const kind = item.body ? 'BODY' : 'EXCERPT';
    rows.push({ title: item.title.normalize('NFC'), url, guid: item.guid,
      published: Number.isFinite(timestamp) ? timestamp : null, text, kind });
  }
  return rows;
}

export async function readFeed(store, feed, { fetcher = fetch, now = Date.now } = {}) {
  const previous = store.checkpoint(feed.url);
  const headers = { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' };
  if (previous?.etag) headers['if-none-match'] = previous.etag;
  if (previous?.modified) headers['if-modified-since'] = previous.modified;
  // Only fetch configuration-owned feed URLs. Links supplied by articles are display data.
  const response = await fetcher(feed.url, { headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (response.status === 304 && previous) return { unchanged: true, articles: 0 };
  if (response.status !== 200 || !response.body) throw new Error('RSS_HTTP_' + response.status);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('RSS_SIZE_LIMIT');
    chunks.push(chunk);
  }
  const items = parseFeed(Buffer.concat(chunks), feed.url);
  return { feed, items, validators:{ etag: response.headers.get('etag'), modified: response.headers.get('last-modified') },
    revision:previous?.revision ?? 0, at:now() };
}

export async function pollFeed(store, feed, options) {
  const batch = await readFeed(store, feed, options);
  return batch.unchanged ? batch : store.ingest(feed,batch.items,batch.validators,batch.revision,batch.at);
}
