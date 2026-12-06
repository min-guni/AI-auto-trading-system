const labels = new Set(['공시', '발표', '보도', '종합', '속보']);
function words(title) {
  return new Set(title.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}
function overlap(first, second) {
  const shared = [...first].filter(word => second.has(word)).length;
  return shared > 0 && 4 * shared >= 3 * new Set([...first,...second]).size;
}

// Similar words alone are insufficient. Require a concrete shared subject and
// the same reported facts before merging different wording from two sources.
function reportFacts({title,text}) {
  const input = title+' '+text;
  const subject = /^\s*([\p{L}\p{N}&.-]+?)(?:은|는|이|가)\s/u.exec(text)?.[1];
  const kinds = new Set(input.match(/공급\s*계약|수주|발주|영업\s*이익|흑자|적자|배당|인허가|유상증자|자사주/gu) ?? []);
  const assertions = new Set(input.match(/체결|해지|취소|확정|잠정|증가|감소|상승|하락|부인|검토|예정|전망|승인|불허|연기|정정|무산|않|못했|아닌/gu) ?? []);
  const numbers = new Set(input.match(/\d[\d,.]*(?:\s*(?:만|억|조)?\s*(?:원|달러|%|년|월|일|분기|주))?/gu)?.map(n=>n.replace(/[,\s]/gu,'')) ?? []);
  const counterparties = new Set([...input.matchAll(/(?:^|\s)([\p{L}\p{N}&.-]+?)(?:와|과|에|에게|으로부터)\s/gu)].map(match=>match[1]));
  return { subject, key:JSON.stringify([kinds,assertions,numbers,counterparties].map(items=>[...items].sort())),
    specific:kinds.size > 0 && assertions.size > 0 && numbers.size > 0 };
}

export function sameReport(candidate, incoming) {
  if (!incoming.text || !candidate.text) return false;
  const first = words(candidate.title), second = words(incoming.title);
  if (candidate.text === incoming.text) {
    if (candidate.title === incoming.title) return true;
    return overlap(first,second) && [...first,...second]
      .every(word => (first.has(word) && second.has(word)) || labels.has(word));
  }
  const a = reportFacts(candidate), b = reportFacts(incoming);
  return a.subject && a.subject === b.subject && a.specific && b.specific && a.key === b.key &&
    overlap(words(candidate.title+' '+candidate.text),words(incoming.title+' '+incoming.text));
}
