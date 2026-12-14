#!/usr/bin/env python3
"""reading.py - ingest articles, markdown/text files, EPUBs, or Folio items into Bento's reading library.

Examples:
  reading.py list
  reading.py add-url https://example.com/post --tag ai
  reading.py add-file ~/books/book.epub --tag books
  reading.py add-file ~/notes/paper.md --kind paper
  reading.py import-folio ~/workspace/folio/data/folio.sqlite --limit 30

Server:  --server, else $BENTO_SYNC_SERVER, else notes.sync.server in ~/.config/bento/config.json
Token:   $BENTO_SYNC_TOKEN or --token-file (default ~/.config/bento/sync-token)
"""

import argparse
import html
from html.parser import HTMLParser
import json
import os
import posixpath
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
import zipfile

MAX_CONTENT_BYTES = 950_000  # below bento-sync's 1 MB body limit
WORDS_PER_MINUTE = 220


def now_ms() -> int:
    return int(time.time() * 1000)


def die(msg: str, code: int = 1) -> None:
    print(f"reading: {msg}", file=sys.stderr)
    sys.exit(code)


def configured_server() -> str | None:
    if os.environ.get("BENTO_SYNC_SERVER"):
        return os.environ["BENTO_SYNC_SERVER"]
    try:
        with open(os.path.expanduser("~/.config/bento/config.json")) as f:
            return json.load(f)["notes"]["sync"]["server"].strip() or None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


def load_token(token_file: str) -> str:
    env = os.environ.get("BENTO_SYNC_TOKEN", "").strip()
    if env:
        return env
    path = os.path.expanduser(token_file)
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError as e:
        die(f"cannot read token file {path}: {e}")
    return ""


def rest(server: str, token: str, method: str, path: str, body: dict | None = None, timeout: float = 15.0):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(server.rstrip("/") + path, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, raw.decode(errors="replace")


class _HtmlExtractor(HTMLParser):
    SKIP_TAGS = {"script", "style", "noscript", "svg", "nav", "footer", "header", "aside", "form", "button"}
    BLOCK_TAGS = {"p", "div", "section", "article", "li", "blockquote", "pre", "br", "hr", "tr"}
    HEADING_TAGS = {"h1", "h2", "h3", "h4"}

    def __init__(self):
        super().__init__()
        self.title_parts: list[str] = []
        self.meta: dict[str, str] = {}
        self.blocks: list[str] = []
        self._buf: list[str] = []
        self._skip = 0
        self._in_title = False
        self._heading: str | None = None
        self._in_quote = False
        self._in_li = False

    def _flush(self):
        text = re.sub(r"\s+", " ", "".join(self._buf)).strip()
        self._buf.clear()
        if not text:
            return
        if self._heading:
            prefix = "# " if self._heading == "h1" else "## "
            self.blocks.append(prefix + text)
        elif self._in_quote:
            self.blocks.append("> " + text)
        elif self._in_li:
            self.blocks.append("- " + text)
        else:
            self.blocks.append(text)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]):
        t = tag.lower()
        attr = {k.lower(): (v or "") for k, v in attrs}
        if t == "meta":
            key = (attr.get("property") or attr.get("name") or "").lower()
            if key and attr.get("content"):
                self.meta.setdefault(key, html.unescape(attr["content"]).strip())
            return
        if t == "title":
            self._in_title = True
            return
        if t in self.SKIP_TAGS:
            self._skip += 1
            return
        if self._skip:
            return
        if t in self.HEADING_TAGS:
            self._flush()
            self._heading = t
        elif t == "blockquote":
            self._flush()
            self._in_quote = True
        elif t == "li":
            self._flush()
            self._in_li = True
        elif t in self.BLOCK_TAGS:
            self._flush()

    def handle_endtag(self, tag: str):
        t = tag.lower()
        if t == "title":
            self._in_title = False
            return
        if t in self.SKIP_TAGS:
            self._skip = max(0, self._skip - 1)
            return
        if self._skip:
            return
        if t in self.HEADING_TAGS:
            self._flush()
            self._heading = None
        elif t == "blockquote":
            self._flush()
            self._in_quote = False
        elif t == "li":
            self._flush()
            self._in_li = False
        elif t in self.BLOCK_TAGS:
            self._flush()

    def handle_data(self, data: str):
        if self._in_title:
            self.title_parts.append(data)
        elif not self._skip:
            self._buf.append(data)

    def finish(self) -> tuple[str, str | None, str]:
        self._flush()
        title = (
            self.meta.get("og:title")
            or re.sub(r"\s+", " ", "".join(self.title_parts)).strip()
            or "Untitled"
        )
        author = self.meta.get("author") or self.meta.get("article:author") or None
        content = "\n\n".join(self.blocks)
        return title, author, content


def extract_html(raw_html: str) -> tuple[str, str | None, str, str]:
    p = _HtmlExtractor()
    p.feed(raw_html)
    title, author, content = p.finish()
    excerpt = p.meta.get("og:description") or p.meta.get("description") or make_excerpt(content)
    return title, author, content, excerpt


def make_excerpt(content: str, max_len: int = 220) -> str:
    for para in re.split(r"\n\s*\n", content):
        clean = re.sub(r"^[#>\-*•\s]+", "", para).strip()
        clean = re.sub(r"\s+", " ", clean)
        if len(clean) >= 25:
            return clean[: max_len - 1].rstrip() + "…" if len(clean) > max_len else clean
    flat = re.sub(r"\s+", " ", content).strip()
    return flat[: max_len - 1].rstrip() + "…" if len(flat) > max_len else flat


def word_stats(content: str) -> tuple[int, int]:
    words = len(re.findall(r"\S+", content))
    minutes = max(1, round(words / WORDS_PER_MINUTE))
    return words, minutes


def trim_content(content: str) -> str:
    raw = content.encode("utf-8")
    if len(raw) <= MAX_CONTENT_BYTES:
        return content
    return raw[:MAX_CONTENT_BYTES].decode("utf-8", errors="ignore") + "\n\n[Truncated at 950 KB]"


def parse_epub(path: str) -> tuple[str, str | None, str]:
    with zipfile.ZipFile(path) as z:
        container = ET.fromstring(z.read("META-INF/container.xml"))
        rootfile = None
        for elem in container.iter():
            if elem.tag.endswith("rootfile") and elem.attrib.get("full-path"):
                rootfile = elem.attrib["full-path"]
                break
        if not rootfile:
            die(f"{path}: missing OPF rootfile in META-INF/container.xml")
        opf_dir = posixpath.dirname(rootfile)
        opf = ET.fromstring(z.read(rootfile))
        title = None
        author = None
        manifest: dict[str, str] = {}
        spine_ids: list[str] = []
        for elem in opf.iter():
            tag = elem.tag.rsplit("}", 1)[-1]
            if tag == "title" and not title and (elem.text or "").strip():
                title = elem.text.strip()
            elif tag == "creator" and not author and (elem.text or "").strip():
                author = elem.text.strip()
            elif tag == "item" and elem.attrib.get("id") and elem.attrib.get("href"):
                manifest[elem.attrib["id"]] = elem.attrib["href"]
            elif tag == "itemref" and elem.attrib.get("idref"):
                spine_ids.append(elem.attrib["idref"])
        chapters: list[str] = []
        for idref in spine_ids:
            href = manifest.get(idref)
            if not href:
                continue
            member = posixpath.normpath(posixpath.join(opf_dir, urllib.parse.unquote(href)))
            if member not in z.namelist():
                continue
            raw = z.read(member).decode("utf-8", errors="replace")
            _, _, body, _ = extract_html(raw)
            if body.strip():
                chapters.append(body.strip())
        fallback_title = os.path.splitext(os.path.basename(path))[0]
        return title or fallback_title, author, "\n\n".join(chapters)


def field_doc_body(fields: dict, ts: int) -> str:
    clocks = {k: ts for k in fields}
    return json.dumps({"type": "item", "fields": fields, "clocks": clocks}, ensure_ascii=False)


def push_item(
    server: str,
    token: str,
    device: str,
    *,
    item_id: str | None = None,
    title: str,
    author: str | None,
    source: str,
    kind: str,
    url: str | None,
    excerpt: str,
    tags: list[str],
    content: str,
    saved: bool = False,
    read: bool = False,
    archived: bool = False,
    progress: float = 0.0,
    position: int = 0,
    published_at: int | None = None,
) -> dict:
    ts = now_ms()
    doc_id = item_id or str(uuid.uuid4()).upper()
    content_id = f"{doc_id}-body"
    trimmed = trim_content(content)
    words, minutes = word_stats(trimmed)

    st, res = rest(
        server,
        token,
        "PUT",
        f"/v1/c/reading-content/{content_id}",
        {
            "id": content_id,
            "collection": "reading-content",
            "body": trimmed,
            "created_at": ts,
            "updated_at": ts,
            "deleted": False,
            "device": device,
            "meta": {},
        },
    )
    if st != 200:
        die(f"failed to upload content ({st}): {res}")

    fields = {
        "title": title.strip() or "Untitled",
        "author": author,
        "source": source.strip(),
        "kind": kind,
        "url": url,
        "excerpt": excerpt.strip(),
        "tags": tags,
        "wordCount": words,
        "minutes": minutes,
        "progress": max(0.0, min(1.0, float(progress))),
        "position": max(0, int(position)),
        "saved": bool(saved),
        "read": bool(read),
        "archived": bool(archived),
        "publishedAt": published_at if published_at is not None else ts,
        "lastReadAt": ts if progress > 0 else None,
        "contentId": content_id,
    }
    st, res = rest(
        server,
        token,
        "PUT",
        f"/v1/c/reading/{doc_id}",
        {
            "id": doc_id,
            "collection": "reading",
            "body": field_doc_body(fields, ts),
            "created_at": ts,
            "updated_at": ts,
            "deleted": False,
            "device": device,
            "meta": {},
        },
    )
    if st != 200:
        die(f"failed to save reading item ({st}): {res}")
    return {"id": doc_id, "title": fields["title"], "minutes": minutes, "words": words}


def cmd_list(args, server: str, token: str):
    st, body = rest(server, token, "GET", "/v1/c/reading?since=0")
    if st != 200:
        die(f"list failed ({st}): {body}")
    docs = [d for d in body.get("docs", []) if not d.get("deleted")]
    for d in docs:
        try:
            fields = json.loads(d["body"]).get("fields", {})
        except (ValueError, KeyError):
            continue
        pct = int(round(float(fields.get("progress", 0.0)) * 100))
        kind = fields.get("kind", "article")
        mins = fields.get("minutes", 1)
        src = fields.get("source", "")
        title = fields.get("title", "Untitled")
        print(f"{d['id']:<38}  {kind:<7}  {pct:>3}%  {mins:>3}m  {src:<22}  {title}")
    print(f"({len(docs)} items, seq={body.get('seq')})")


def cmd_add_url(args, server: str, token: str):
    req = urllib.request.Request(args.url, headers={"User-Agent": "BentoReading/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            raw = r.read(2_000_000).decode("utf-8", errors="replace")
    except Exception as e:
        die(f"fetch failed: {e}")
    title, author, content, excerpt = extract_html(raw)
    host = urllib.parse.urlsplit(args.url).hostname or ""
    source = args.source or host.removeprefix("www.")
    res = push_item(
        server,
        token,
        args.device,
        title=args.title or title,
        author=args.author or author,
        source=source,
        kind=args.kind,
        url=args.url,
        excerpt=excerpt,
        tags=args.tag or [],
        content=content,
        saved=args.saved,
    )
    print(json.dumps(res, indent=2, ensure_ascii=False))


def cmd_add_file(args, server: str, token: str):
    path = os.path.expanduser(args.path)
    if not os.path.isfile(path):
        die(f"file not found: {path}")
    ext = os.path.splitext(path)[1].lower()
    if ext == ".epub":
        title, author, content = parse_epub(path)
        kind = args.kind or "ebook"
    else:
        with open(path, encoding="utf-8", errors="replace") as f:
            content = f.read()
        first_heading = next((ln.lstrip("#").strip() for ln in content.splitlines() if ln.strip()), "")
        title = first_heading[:120] or os.path.splitext(os.path.basename(path))[0]
        author = None
        kind = args.kind or ("article" if ext == ".md" else "ebook")
    res = push_item(
        server,
        token,
        args.device,
        title=args.title or title,
        author=args.author or author,
        source=args.source or os.path.basename(os.path.dirname(os.path.abspath(path))),
        kind=kind,
        url=None,
        excerpt=make_excerpt(content),
        tags=args.tag or [],
        content=content,
        saved=args.saved,
    )
    print(json.dumps(res, indent=2, ensure_ascii=False))


def cmd_import_folio(args, server: str, token: str):
    db_path = os.path.expanduser(args.db)
    if not os.path.isfile(db_path):
        die(f"Folio database not found: {db_path}")
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    raw_rows = conn.execute("SELECT id, url, data FROM articles").fetchall()
    conn.close()

    parsed = []
    for row_id, row_url, raw_json in raw_rows:
        try:
            a = json.loads(raw_json)
        except ValueError:
            continue
        if a.get("archived") or a.get("status") != "ready":
            continue
        content = (a.get("contentText") or "").strip()
        if len(content) <= 80:
            continue
        a.setdefault("id", row_id)
        a.setdefault("url", row_url)
        parsed.append(a)

    parsed.sort(
        key=lambda a: (
            bool(a.get("saved")),
            float(a.get("score") or 0.0),
            str(a.get("publishedAt") or ""),
        ),
        reverse=True,
    )

    from datetime import datetime

    imported = 0
    for r in parsed[: args.limit]:
        tags = r.get("tags") if isinstance(r.get("tags"), list) else []
        pub_ms = None
        if r.get("publishedAt"):
            try:
                pub_ms = int(datetime.fromisoformat(str(r["publishedAt"]).replace("Z", "+00:00")).timestamp() * 1000)
            except ValueError:
                pub_ms = None
        item_id = "folio-" + re.sub(r"[^A-Za-z0-9._:-]", "_", str(r["id"]))[:90]
        push_item(
            server,
            token,
            args.device,
            item_id=item_id,
            title=r.get("title") or "Untitled",
            author=r.get("author"),
            source=r.get("source") or "",
            kind="article",
            url=r.get("url"),
            excerpt=r.get("excerpt") or make_excerpt(r.get("contentText") or ""),
            tags=[str(t) for t in tags[:6]],
            content=r.get("contentText") or "",
            saved=bool(r.get("saved")),
            read=bool(r.get("read")),
            archived=bool(r.get("archived")),
            progress=float(r.get("progress") or 0.0),
            published_at=pub_ms,
        )
        imported += 1
    print(json.dumps({"imported": imported, "available": len(parsed)}, indent=2))


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--server", default=configured_server())
    p.add_argument("--token-file", default="~/.config/bento/sync-token")
    p.add_argument("--device", default="reading-cli")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list")

    s = sub.add_parser("add-url")
    s.add_argument("url")
    s.add_argument("--title")
    s.add_argument("--author")
    s.add_argument("--source")
    s.add_argument("--kind", default="article", choices=["article", "ebook", "paper", "feed"])
    s.add_argument("--tag", action="append")
    s.add_argument("--saved", action="store_true")

    s = sub.add_parser("add-file")
    s.add_argument("path")
    s.add_argument("--title")
    s.add_argument("--author")
    s.add_argument("--source")
    s.add_argument("--kind", choices=["article", "ebook", "paper", "feed"])
    s.add_argument("--tag", action="append")
    s.add_argument("--saved", action="store_true")

    s = sub.add_parser("import-folio")
    s.add_argument("db", nargs="?", default="~/workspace/folio/data/folio.sqlite")
    s.add_argument("--limit", type=int, default=25)

    args = p.parse_args()
    if not args.server:
        p.error("no server: pass --server, set $BENTO_SYNC_SERVER, or configure Bento")
    token = load_token(args.token_file)
    {"list": cmd_list, "add-url": cmd_add_url, "add-file": cmd_add_file, "import-folio": cmd_import_folio}[args.cmd](
        args, args.server, token
    )


if __name__ == "__main__":
    main()
