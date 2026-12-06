"""Read company, representative stock code and market from the KIND Excel HTML export."""
import json
import re
import sys
from html.parser import HTMLParser


class CompanyTable(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.row = None
        self.cell = None
        self.complete = False

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row = []
        elif tag in ("th", "td") and self.row is not None:
            self.cell = []

    def handle_data(self, data):
        if self.cell is not None:
            self.cell.append(data)

    def handle_endtag(self, tag):
        if tag in ("th", "td") and self.cell is not None:
            self.row.append(" ".join("".join(self.cell).split()))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.rows.append(self.row)
            self.row = None
        elif tag == "table":
            self.complete = True


def companies(data):
    table = CompanyTable()
    table.feed(data.decode("cp949"))
    table.close()
    if not table.complete or len(table.rows) < 2:
        raise ValueError("상장법인 표 누락")
    header, *rows = table.rows
    code, name, market = (header.index(field) for field in ("종목코드", "회사명", "시장구분"))
    industry = header.index("업종") if "업종" in header else None
    products = header.index("주요제품") if "주요제품" in header else None
    result = []
    seen = set()
    markets = {"유가": "KOSPI", "코스닥": "KOSDAQ", "코넥스": "KONEX"}
    for row in rows:
        symbol = row[code]
        if not re.fullmatch(r"[0-9A-Z]{6}", symbol) or symbol in seen or not row[name]:
            raise ValueError("상장법인 행 오류")
        seen.add(symbol)
        result.append((symbol, row[name], markets[row[market]],
                       row[industry] if industry is not None else "", row[products] if products is not None else ""))
    if {r[2] for r in result} != set(markets.values()):
        raise ValueError("전체 시장 목록 누락")
    return sorted(result)


if __name__ == "__main__":
    try:
        print(json.dumps(companies(sys.stdin.buffer.read()), ensure_ascii=False))
    except (ValueError, IndexError, KeyError) as err:
        sys.exit(f"KIND 상장법인목록 형식 오류: {err}")
