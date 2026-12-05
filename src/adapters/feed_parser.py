"""Convert bounded RSS 2.0 and Atom XML into plain-text field records."""
import json
import sys
from html.parser import HTMLParser
from xml.etree import ElementTree as ET


class PlainText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self.hidden += 1
        if tag in ("br", "p", "div", "li"):
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self.hidden:
            self.hidden -= 1
        if tag in ("p", "div", "li"):
            self.parts.append(" ")

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def plain(value):
    parser = PlainText()
    parser.feed(value)
    parser.close()
    return " ".join("".join(parser.parts).split())


def field(element, key):
    child = element.find(key)
    return "" if child is None else " ".join(child.itertext()).strip()


def parse(data):
    # Only UTF-8 feeds are supported. Reject DTDs before invoking the XML parser.
    xml = data.decode("utf-8-sig")
    if "<!DOCTYPE" in xml or "\x00" in xml:
        raise ValueError("unsupported XML")
    root = ET.fromstring(xml)
    atom = "{http://www.w3.org/2005/Atom}"
    rows = []
    if root.tag == "rss" and root.find("channel") is not None:
        for item in root.findall("channel/item"):
            rows.append(dict(title=plain(field(item, "title")), url=field(item, "link"),
                             guid=field(item, "guid"), published=field(item, "pubDate") or
                             field(item, "{http://purl.org/dc/elements/1.1/}date"),
                             body=plain(field(item, "{http://purl.org/rss/1.0/modules/content/}encoded")),
                             excerpt=plain(field(item, "description"))))
    elif root.tag == atom + "feed":
        for item in root.findall(atom + "entry"):
            link = next((link.get("href", "") for link in item.findall(atom + "link")
                         if link.get("rel", "alternate") == "alternate"), "")
            rows.append(dict(title=plain(field(item, atom+"title")), url=link,
                             guid=field(item, atom+"id"), published=field(item, atom+"published"),
                             body=plain(field(item, atom+"content")), excerpt=plain(field(item, atom+"summary"))))
    else:
        raise ValueError("unsupported feed")
    return rows


class StructuredArticle(HTMLParser):
    def __init__(self):
        super().__init__()
        self.capture = False
        self.fragments = []
        self.articles = []

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.capture = dict(attrs).get("type", "").lower() == "application/ld+json"
            self.fragments = []

    def handle_data(self, data):
        if self.capture:
            self.fragments.append(data)

    def handle_endtag(self, tag):
        if tag != "script" or not self.capture:
            return
        self.capture = False
        try:
            data = json.loads("".join(self.fragments))
        except ValueError:
            return
        nodes = data if isinstance(data, list) else [data]
        for node in nodes:
            if not isinstance(node, dict):
                continue
            if isinstance(node.get("@graph"), list):
                nodes.extend(node["@graph"])
            types = node.get("@type", [])
            if isinstance(types, str):
                types = [types]
            body = node.get("articleBody")
            if isinstance(types, list) and any(t in ("NewsArticle", "Article", "ReportageNewsArticle") for t in types) and isinstance(body, str):
                self.articles.append(plain(body))


class MicrodataBody(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = []
        self.parts = []
        self.articles = []

    def handle_starttag(self, tag, attrs):
        if not self.stack and "articleBody" not in dict(attrs).get("itemprop", "").split():
            return
        if tag in ("br", "p", "div", "li"):
            self.parts.append(" ")
        if tag not in ("area", "base", "br", "col", "embed", "hr", "img", "input",
                       "link", "meta", "param", "source", "track", "wbr"):
            self.stack.append(tag)

    def handle_endtag(self, tag):
        if tag in self.stack:
            index = len(self.stack) - 1 - self.stack[::-1].index(tag)
            del self.stack[index:]
            self.parts.append(" ")
            if not self.stack:
                self.articles.append(" ".join("".join(self.parts).split()))
                self.parts = []

    def handle_data(self, data):
        if self.stack and not any(tag in self.stack for tag in ("script", "style", "figure", "aside", "iframe")):
            self.parts.append(data)


def article_body(data):
    html = data.decode("utf-8")
    parser = StructuredArticle()
    parser.feed(html)
    parser.close()
    bodies = set(filter(None, parser.articles))
    if not bodies:
        microdata = MicrodataBody()
        microdata.feed(html)
        microdata.close()
        bodies = set(filter(None, microdata.articles))
    return next(iter(bodies))[:12000] if len(bodies) == 1 else ""


if __name__ == "__main__":
    try:
        data = sys.stdin.buffer.read()
        result = article_body(data) if sys.argv[1:] == ["article"] else parse(data)
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, ET.ParseError):
        sys.exit("Invalid or unsupported feed")
