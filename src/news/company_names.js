// A group name such as SK must not also match inside SK하이닉스.
export function companyMatcher(stocks) {
  const symbolsByName = new Map();
  for (const [symbol, names] of Object.entries(stocks)) {
    for (const alias of names) {
      const name = alias.toUpperCase();
      if (!name) throw new Error('빈 종목 별칭');
      if (!symbolsByName.has(name)) symbolsByName.set(name, new Set());
      symbolsByName.get(name).add(symbol);
    }
  }
  const names = [...symbolsByName.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'));
  const word = '[\\p{L}\\p{N}_]';
  const particle = '은|는|이|가|을|를|와|과|의|도|만|에|에서|에게|에는|로|으로|보다|부터|까지';
  const pattern = new RegExp('(?<!' + word + ')(' + names.join('|') + ')(?=(?:' + particle + ')?(?!' + word + '))', 'gu');
  return text => {
    const found = new Set();
    if (names.length) {
      for (const match of text.toUpperCase().matchAll(pattern)) {
        for (const symbol of symbolsByName.get(match[1])) found.add(symbol);
      }
    }
    return Object.fromEntries([...found].map(symbol => [symbol, stocks[symbol]]));
  };
}
