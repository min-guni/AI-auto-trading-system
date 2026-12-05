// Compare editorial title variations only when both representatives contain the same facts.
const labels = new Set(['공시', '발표', '보도', '종합', '속보']);
function words(title) {
  return new Set(title.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}
export function sameReport(candidate, incoming) {
  if (!incoming.text || candidate.text !== incoming.text) return false;
  if (candidate.title === incoming.title) return true;
  const first = words(candidate.title), second = words(incoming.title);
  const union = new Set([...first,...second]);
  const shared = [...first].filter(word => second.has(word)).length;
  if (!shared || 4 * shared < 3 * union.size) return false;
  return [...union].every(word => (first.has(word) && second.has(word)) || labels.has(word));
}
