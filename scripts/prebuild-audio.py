#!/usr/bin/env python3
"""Pre-build Kokoro-82M 48 kbps 24 kHz mono MP3s for recent Fight Back! News stories.

Uses the repository's own ONNX model, voice style vectors, and piper_phonemize
WASM (via Node.js, with espeak-ng fallback) so spoken output matches the browser
app's on-device Kokoro synthesizer.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html as html_lib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path

import numpy as np
import onnxruntime as ort

REPO_ROOT = Path(__file__).resolve().parent.parent

WRITEAS_URL = "https://write.as/api/collections/fightbacknews/posts?page="
FEED_URL = "https://fightbacknews.org/feed/"
USER_AGENT = "FightBackDigestPrebuild/1.0"

SAMPLE_RATE = 24000
KBPS = 48
MAX_CHARS = 320
KOKORO_MAX_TOKENS = 510

VOICES = {
    "kokoro-af_heart": ("af_heart", REPO_ROOT / "voice" / "kokoro" / "af_heart.bin"),
    "kokoro-am_michael": ("am_michael", REPO_ROOT / "voice" / "kokoro" / "am_michael.bin"),
}
SPANISH_VOICES = {
    "kokoro-af_heart": ("ef_dora", REPO_ROOT / "voice" / "kokoro" / "ef_dora.bin"),
    "kokoro-am_michael": ("em_alex", REPO_ROOT / "voice" / "kokoro" / "em_alex.bin"),
}
SPANISH_ESPEAK = "es-419"
KOKORO_MODEL = REPO_ROOT / "voice" / "kokoro" / "kokoro-v1.0-q8.onnx"
PIPER_DIR = REPO_ROOT / "vendor" / "piper"

# Exact 114-token vocabulary from tts-worker.js / Kokoro-82M-v1.0-ONNX
KOKORO_VOCAB = {
    "$": 0, ";": 1, ":": 2, ",": 3, ".": 4, "!": 5, "?": 6,
    "\u2014": 9, "\u2026": 10, '"': 11, "(": 12, ")": 13, "\u201c": 14, "\u201d": 15, " ": 16,
    "\u0303": 17, "\u02a3": 18, "\u02a5": 19, "\u02a6": 20, "\u02a8": 21, "\u1d5d": 22, "\uab67": 23,
    "A": 24, "I": 25, "O": 31, "Q": 33, "S": 35, "T": 36, "W": 39, "Y": 41, "\u1d4a": 42,
    "a": 43, "b": 44, "c": 45, "d": 46, "e": 47, "f": 48, "h": 50, "i": 51, "j": 52, "k": 53,
    "l": 54, "m": 55, "n": 56, "o": 57, "p": 58, "q": 59, "r": 60, "s": 61, "t": 62, "u": 63,
    "v": 64, "w": 65, "x": 66, "y": 67, "z": 68,
    "\u0251": 69, "\u0250": 70, "\u0252": 71, "\u00e6": 72, "\u03b2": 75, "\u0254": 76,
    "\u0255": 77, "\u00e7": 78, "\u0256": 80, "\u00f0": 81, "\u02a4": 82, "\u0259": 83,
    "\u025a": 85, "\u025b": 86, "\u025c": 87, "\u025f": 90, "\u0261": 92, "\u0265": 99,
    "\u0268": 101, "\u026a": 102, "\u029d": 103, "\u026f": 110, "\u0270": 111, "\u014b": 112,
    "\u0273": 113, "\u0272": 114, "\u0274": 115, "\u00f8": 116, "\u0278": 118, "\u03b8": 119,
    "\u0153": 120, "\u0279": 123, "\u027e": 125, "\u027b": 126, "\u0281": 128, "\u027d": 129,
    "\u0282": 130, "\u0283": 131, "\u0288": 132, "\u02a7": 133, "\u028a": 135, "\u028b": 136,
    "\u028c": 138, "\u0263": 139, "\u0264": 140, "\u03c7": 142, "\u028e": 143, "\u0292": 147,
    "\u0294": 148, "\u02c8": 156, "\u02cc": 157, "\u02d0": 158, "\u02b0": 162, "\u02b2": 164,
    "\u2193": 169, "\u2192": 171, "\u2197": 172, "\u2198": 173, "\u1d7b": 177,
}

KOKORO_PUNCT_RE = re.compile(r"(\s*[;:,.!?\u00a1\u00bf\u2014\u2026\"\u00ab\u00bb\u201c\u201d(){}[\]]+\s*)+")

# ---------- Text cleanup (mirrors app.js) ----------

DROP_TAGS = {
    "script", "style", "noscript", "iframe", "object", "embed", "video", "audio",
    "img", "picture", "svg", "figure", "figcaption", "form", "button", "input",
    "select", "textarea", "canvas", "map",
}
DROP_EXACT_CLASSES = {
    "wp-caption", "wp-caption-text", "sharedaddy", "sd-sharing",
    "jp-relatedposts", "share", "sharing", "social",
}
DROP_CLASS_SUBSTR = ("share", "related", "caption")
BLOCK_TAGS = {"p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "pre"}
NESTED_BLOCK_TAGS = {"p", "li", "blockquote"}
VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}

BOILER_RE = re.compile(
    r"^(read more|continue reading|share this|share:|tweet|like this|related|see also|"
    r"click here|subscribe|donate|follow us|the post .* appeared first on)",
    re.I,
)

ABBR = [
    (re.compile(r"\bU\.\s?S\.(?:\s?A\.)?"), "United States"),
    (re.compile(r"\bFRSO\b"), "Freedom Road Socialist Organization"),
    (re.compile(r"\be\.g\.", re.I), "for example"),
    (re.compile(r"\bi\.e\.", re.I), "that is"),
    (re.compile(r"\bvs\.?(?=\s)", re.I), "versus"),
    (re.compile(r"\bapprox\.", re.I), "approximately"),
    (re.compile(r"\bDept\."), "Department"),
    (re.compile(r"\bGov\.(?=\s+[A-Z])"), "Governor"),
    (re.compile(r"\bSen\.(?=\s+[A-Z])"), "Senator"),
    (re.compile(r"\bRep\.(?=\s+[A-Z])"), "Representative"),
    (re.compile(r"\bSt\.(?=\s+[A-Z])"), "Saint"),
    (re.compile(r"\bNo\.\s?(?=\d)"), "number "),
    (re.compile(r"&"), " and "),
    (re.compile(r"(\d)\s?%"), r"\1 percent"),
    (re.compile(r"\s*[\u2014\u2013]\s*"), ", "),
    (re.compile(r"[\u201c\u201d\u201e]"), '"'),
    (re.compile(r"[\u2018\u2019]"), "'"),
    (re.compile(r"\[\s*\.\.\.\s*\]|\u2026"), "..."),
]


def plain(s: str) -> str:
    s = re.sub(r"<[^>]*>", " ", str(s or ""))
    s = s.replace("&nbsp;", " ")
    s = html_lib.unescape(s)
    return re.sub(r"\s+", " ", s).strip()


def speakable(s: str, preserve_acronyms: bool = False) -> str:
    t = re.sub(r"https?://\S+|www\.\S+", "", s, flags=re.I)
    t = re.sub(r"\S+@\S+\.\S+", "", t)
    for pat, rep in ABBR:
        if preserve_acronyms and pat.pattern == r"\bFRSO\b":
            continue
        t = pat.sub(rep, t)
    t = re.sub(r"[#*_|<>{}\\^~\x60=+]", " ", t)
    t = re.sub(r"\s+([,.;:!?])", r"\1", t)
    t = re.sub(r"\s+", " ", t).strip()
    if t and not re.search(r"[.!?:;\"')]$", t):
        t += "."
    return t


def md_to_html(md: str) -> str:
    if not md:
        return ""
    s = str(md).replace("\r\n", "\n")
    s = re.sub(r"<!--[\s\S]*?-->", "", s)
    s = re.sub(r"<div[^>]*sharingbuttons[^>]*>[\s\S]*?</div>", "", s, flags=re.I)
    s = re.sub(r"!\[[^\]]*]\([^)]+\)", "", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    s = re.sub(r"^\s*#[A-Za-z][\w-]*(?:\s+#[A-Za-z][\w-]*)*\s*$", "", s, flags=re.M)
    if re.search(r"<(p|div|h[1-6]|li|article|blockquote)\b", s, re.I) and re.search(
        r"</(p|div|h[1-6]|li|article|blockquote)>", s, re.I
    ):
        return s
    s = re.sub(r"^#{1,6}\s+(.+)$", r"<h3>\1</h3>", s, flags=re.M)
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    s = re.sub(r"__([^_]+)__", r"\1", s)
    s = re.sub(r"\*([^*]+)\*", r"\1", s)
    s = re.sub(r"^>\s?(.+)$", r"<blockquote>\1</blockquote>", s, flags=re.M)
    s = re.sub(r"^\s*[-*+]\s+(.+)$", r"<li>\1</li>", s, flags=re.M)
    s = re.sub(r"^\s*\d+\.\s+(.+)$", r"<li>\1</li>", s, flags=re.M)
    out = []
    for block in re.split(r"\n{2,}", s):
        t = block.strip()
        if not t:
            continue
        if re.match(r"^<(h\d|li|blockquote|p|ul|ol)\b", t, re.I):
            out.append(t)
        else:
            out.append("<p>" + t.replace("\n", " ") + "</p>")
    return "".join(out)


class _Node:
    __slots__ = ("tag", "attrs", "children", "text")

    def __init__(self, tag: str | None, attrs: dict[str, str] | None = None, text: str = ""):
        self.tag = tag
        self.attrs = attrs or {}
        self.children: list[_Node] = []
        self.text = text


class _MiniDom(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node("div")
        self.stack = [self.root]

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        ad = {k.lower(): (v or "") for k, v in attrs}
        node = _Node(t, ad)
        self.stack[-1].children.append(node)
        if t not in VOID_TAGS:
            self.stack.append(node)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == t:
                del self.stack[i:]
                break

    def handle_data(self, data: str) -> None:
        self.stack[-1].children.append(_Node(None, text=data))


def _is_dropped(node: _Node) -> bool:
    if node.tag in DROP_TAGS:
        return True
    cls = node.attrs.get("class", "")
    if cls:
        cls_lower = cls.lower()
        parts = set(cls_lower.split())
        if parts & DROP_EXACT_CLASSES:
            return True
        if any(sub in cls_lower for sub in DROP_CLASS_SUBSTR):
            return True
    return False


def _node_text(node: _Node) -> str:
    if node.tag is None:
        return node.text
    return "".join(_node_text(c) for c in node.children)


def _prune(node: _Node) -> None:
    kept: list[_Node] = []
    for c in node.children:
        if c.tag is not None:
            if _is_dropped(c):
                continue
            _prune(c)
            if c.tag == "a" and re.match(r"^\s*(https?://|www\.)", _node_text(c), re.I):
                continue
        kept.append(c)
    node.children = kept


def _has_nested_block(node: _Node) -> bool:
    for c in node.children:
        if c.tag in NESTED_BLOCK_TAGS:
            return True
        if c.tag is not None and _has_nested_block(c):
            return True
    return False


def _collect_blocks(node: _Node, out: list[str]) -> None:
    if node.tag in BLOCK_TAGS and not _has_nested_block(node):
        out.append(re.sub(r"\s+", " ", _node_text(node)).strip())
        return
    for c in node.children:
        if c.tag is not None:
            _collect_blocks(c, out)


def article_text(html_str: str, preserve_acronyms: bool = False) -> str:
    parser = _MiniDom()
    parser.feed(html_str or "")
    parser.close()
    _prune(parser.root)

    raw_blocks: list[str] = []
    _collect_blocks(parser.root, raw_blocks)

    def words(t: str) -> int:
        return len(re.findall(r"[a-z0-9']+", t, re.I))

    blocks = [
        t for t in raw_blocks
        if words(t) >= 4
        or (re.search(r"[.!?][\"')]?$", t) and words(t) >= 2 and not re.match(r"^(more|via|source|photo|credit)\b", t, re.I))
    ]
    if not blocks:
        blocks = [re.sub(r"\s+", " ", _node_text(parser.root)).strip()]

    cleaned = [
        speakable(b, preserve_acronyms=preserve_acronyms) for b in blocks
        if b and not BOILER_RE.match(b) and re.search(r"[a-z]", b, re.I)
    ]
    return " ".join(c for c in cleaned if c)


def is_spanish(lang: str, title: str) -> bool:
    low = str(lang or "").lower()
    if low == "es" or low.startswith("es-") or low.startswith("es_"):
        return True
    return bool(re.search(r"[\u00a1\u00bf]", title or ""))


def take_byline(body: str, author: str) -> tuple[str, str]:
    html_s = body or ""
    who = author or ""
    m = re.search(r"^\s*By\s+([^\n<]+)\s*$", html_s, re.M)
    if m:
        name = re.sub(r"\s+", " ", m.group(1)).strip()
        if not who or re.match(r"^staff$", who, re.I):
            who = name
        html_s = re.sub(r"^\s*By\s+[^\n<]+\s*$", "", html_s, count=1, flags=re.M)
    if re.match(r"^staff$", who, re.I):
        who = ""
    return html_s, who


def long_date_no_year(d: dt.datetime) -> str:
    return f"{d.strftime('%A')}, {d.strftime('%B')} {d.day}"


def parse_iso_date(s: str) -> dt.datetime | None:
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def parse_rss_date(s: str) -> dt.datetime | None:
    if not s:
        return None
    from email.utils import parsedate_to_datetime
    try:
        return parsedate_to_datetime(s)
    except Exception:
        return None


# ---------- Feed fetching ----------

def http_get(url: str, timeout: int = 20) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status} for {url}")
        return resp.read()


def fetch_articles(limit: int) -> list[dict]:
    articles: list[dict] = []
    seen: set[str] = set()
    try:
        for page in range(1, 5):
            raw = http_get(f"{WRITEAS_URL}{page}")
            data = json.loads(raw.decode("utf-8"))
            posts = (data.get("data") or {}).get("posts") or []
            if not posts:
                break
            for p in posts:
                title = plain(p.get("title") or "")
                aid = str(p.get("id") or p.get("slug") or title)
                if aid in seen:
                    continue
                seen.add(aid)
                date = parse_iso_date(p.get("created") or "")
                authors = p.get("authors") or []
                raw_author = (authors[0].get("name") or "") if authors and isinstance(authors[0], dict) else ""
                body_md, author = take_byline(p.get("body") or "", raw_author)
                articles.append({
                    "id": aid,
                    "title": title,
                    "date": date,
                    "author": author,
                    "html": md_to_html(body_md),
                    "lang": p.get("language") or "",
                })
                if len(articles) >= limit:
                    break
            if len(articles) >= limit:
                break
    except Exception as exc:
        print(f"Write.as fetch failed ({exc}); falling back to RSS...", file=sys.stderr)
        articles = []
        seen = set()

    if not articles:
        raw = http_get(FEED_URL)
        root = ET.fromstring(raw)
        ns_content = "{http://purl.org/rss/1.0/modules/content/}encoded"
        ns_dc = "{http://purl.org/dc/elements/1.1/}creator"
        for idx, item in enumerate(root.findall(".//item")):
            title = plain(item.findtext("title") or "")
            guid = (item.findtext("guid") or item.findtext("link") or f"rss-{idx}").strip()
            if guid in seen:
                continue
            seen.add(guid)
            raw_body = item.findtext(ns_content) or item.findtext("description") or ""
            raw_author = (item.findtext(ns_dc) or "").strip()
            body_html, author = take_byline(raw_body, raw_author)
            articles.append({
                "id": guid,
                "title": title,
                "date": parse_rss_date(item.findtext("pubDate") or ""),
                "author": author,
                "html": body_html,
                "lang": "",
            })
            if len(articles) >= limit:
                break

    articles.sort(key=lambda a: a["date"].timestamp() if a["date"] else 0.0, reverse=True)
    return articles[:limit]


# ---------- Kokoro text normalization & phonemization (mirrors tts-worker.js) ----------

def split_text(text: str) -> list[str]:
    clean = re.sub(r"\s+", " ", text).strip()
    if not clean:
        return []
    sentences = re.findall(r"[^.!?]+(?:[.!?]+[\"')\]]*|$)\s*", clean) or [clean]
    out: list[str] = []
    cur = ""

    def flush() -> None:
        nonlocal cur
        c = cur.strip()
        if c:
            out.append(c)
        cur = ""

    for s in sentences:
        if len(s) > MAX_CHARS:
            flush()
            piece = ""
            for w in s.split():
                if len(piece + " " + w) > MAX_CHARS:
                    if piece.strip():
                        out.append(piece.strip())
                    piece = w
                else:
                    piece = (piece + " " + w) if piece else w
            cur = piece
            continue
        if len(cur + s) > MAX_CHARS:
            flush()
        cur += s
    flush()
    return out


def _split_num(m: re.Match) -> str:
    num = m.group(0)
    if "." in num:
        return num
    if ":" in num:
        h, mn = [int(x) for x in num.split(":")]
        if mn == 0:
            return f"{h} o'clock"
        if mn < 10:
            return f"{h} oh {mn}"
        return f"{h} {mn}"
    year = int(num[:4])
    if year < 1100 or year % 1000 < 10:
        return num
    left = num[:2]
    right = int(num[2:4])
    s = "s" if num.endswith("s") else ""
    if 100 <= year % 1000 <= 999:
        if right == 0:
            return f"{left} hundred{s}"
        if right < 10:
            return f"{left} oh {right}{s}"
    return f"{left} {right}{s}"


def _flip_money(m: re.Match) -> str:
    s = m.group(0)
    bill = "dollar" if s[0] == "$" else "pound"
    rest = s[1:]
    try:
        float(rest)
    except ValueError:
        return f"{rest} {bill}s"
    if "." not in s:
        return f"{rest} {bill}{'' if rest == '1' else 's'}"
    b, c_str = rest.split(".", 1)
    c = int(c_str.ljust(2, "0"))
    coins = ("cent" if c == 1 else "cents") if s[0] == "$" else ("penny" if c == 1 else "pence")
    return f"{b} {bill}{'' if b == '1' else 's'} and {c} {coins}"


def _point_num(m: re.Match) -> str:
    parts = m.group(0).split(".")
    return f"{parts[0]} point {' '.join(list(parts[1]))}"


def normalize_kokoro_text(text: str) -> str:
    s = re.sub(r"[\u2018\u2019]", "'", text)
    s = s.replace("\u00ab", "\u201c").replace("\u00bb", "\u201d")
    s = re.sub(r"[\u201c\u201d]", '"', s)
    s = s.replace("(", "\u00ab").replace(")", "\u00bb")
    s = re.sub(r"[^\S \n]", " ", s)
    s = re.sub(r"  +", " ", s)
    s = re.sub(r"\bD[Rr]\.(?= [A-Z])", "Doctor", s)
    s = re.sub(r"\b(?:Mr\.|MR\.(?= [A-Z]))", "Mister", s)
    s = re.sub(r"\b(?:Ms\.|MS\.(?= [A-Z]))", "Miss", s)
    s = re.sub(r"\b(?:Mrs\.|MRS\.(?= [A-Z]))", "Mrs", s)
    s = re.sub(r"\betc\.(?! [A-Z])", "etc", s, flags=re.I)
    s = re.sub(r"\b(y)eah?\b", r"\1e'a", s, flags=re.I)
    s = re.sub(r"\d*\.\d+|\b\d{4}s?\b|\b(?:[1-9]|1[0-2]):[0-5]\d\b(?!:)", _split_num, s)
    s = re.sub(r"(\d),(\d)", r"\1\2", s)
    s = re.sub(r"(\d),(\d)", r"\1\2", s)
    s = re.sub(
        r"[$\u00a3]\d+(?:\.\d+)?(?: hundred| thousand| (?:[bm]|tr)illion)*\b|[$\u00a3]\d+\.\d\d?\b",
        _flip_money,
        s,
        flags=re.I,
    )
    s = re.sub(r"\d*\.\d+", _point_num, s)
    s = re.sub(r"(\d)-(\d)", r"\1 to \2", s)
    s = re.sub(r"(\d)S", r"\1 S", s)
    s = re.sub(r"([BCDFGHJ-NP-TV-Z])'?s\b", r"\1'S", s)
    s = re.sub(r"(X')S\b", r"\1s", s)
    s = re.sub(r"(?:[A-Za-z]\.){2,} [a-z]", lambda m: m.group(0).replace(".", "-"), s)
    s = re.sub(r"([A-Z])\.(?=[A-Z])", r"\1-", s, flags=re.I)
    return s.strip()


def split_punct(text: str) -> list[tuple[bool, str]]:
    parts: list[tuple[bool, str]] = []
    last = 0
    for m in KOKORO_PUNCT_RE.finditer(text):
        if m.start() > last:
            parts.append((False, text[last:m.start()]))
        if m.group(0):
            parts.append((True, m.group(0)))
        last = m.end()
    if last < len(text):
        parts.append((False, text[last:]))
    return parts


def post_process_kokoro_ipa(ipa: str) -> str:
    s = ipa.replace("k\u0259k\u02c8o\u02d0\u0279o\u028a", "k\u02c8o\u028ak\u0259\u0279o\u028a")
    s = s.replace("k\u0259k\u02c8\u0254\u02d0\u0279\u0259\u028a", "k\u02c8\u0259\u028ak\u0259\u0279o\u028a")
    s = s.replace("\u02b2", "j").replace("r", "\u0279").replace("x", "k").replace("\u026c", "l")
    s = re.sub(r"([a-z\u0279\u02d0])(h\u02c8\u028cnd\u0279\u026ad)", r"\1 \2", s)
    s = re.sub(r" z(?=[;:,.!?\u00a1\u00bf\u2014\u2026\"\u00ab\u00bb\u201c\u201d ]|$)", "z", s)
    s = re.sub(r"(n\u02c8a\u026an)ti(?!\u02d0)", r"\1di", s)
    return s.strip()


def ipa_to_kokoro_tokens(ipa: str) -> list[int]:
    return [KOKORO_VOCAB[ch] for ch in ipa if ch in KOKORO_VOCAB]


def split_long_tokens(tokens: list[int]) -> list[list[int]]:
    if len(tokens) <= KOKORO_MAX_TOKENS:
        return [tokens]
    out: list[list[int]] = []
    start = 0
    while start < len(tokens):
        end = min(start + KOKORO_MAX_TOKENS, len(tokens))
        if end < len(tokens):
            cut = end
            while cut > start + 100 and tokens[cut - 1] != 16 and tokens[cut - 1] > 6:
                cut -= 1
            if cut > start + 100:
                end = cut
        sl = tokens[start:end]
        if sl:
            out.append(sl)
        start = end
    return out


_NODE_PHONEMIZE = r"""
const fs = require('fs');
const path = require('path');
const dir = process.argv[1];
const code = fs.readFileSync(path.join(dir, 'piper_phonemize.js'), 'utf8');
const createPiperPhonemize = new Function(
  'require', 'process', '__dirname', '__filename',
  code + '; return createPiperPhonemize;'
)(require, process, dir, path.join(dir, 'piper_phonemize.js'));
const wasm = fs.readFileSync(path.join(dir, 'piper_phonemize.wasm'));
const data = fs.readFileSync(path.join(dir, 'piper_phonemize.data'));
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
(async () => {
  const out = [];
  const mod = await createPiperPhonemize({
    print: (line) => out.push(line),
    printErr: () => {},
    wasmBinary: wasm,
    getPreloadedPackage: () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    locateFile: (name) => path.join(dir, name),
  });
  const lang = process.argv[2] || 'en-us';
  mod.callMain([
    '-l', lang,
    '--input', JSON.stringify(input.map((text) => ({ text }))),
    '--espeak_data', '/espeak-ng-data',
  ]);
  const res = out.map((line) => (JSON.parse(line).phonemes || []).join(''));
  process.stdout.write(JSON.stringify(res));
})().catch((err) => { console.error(err); process.exit(1); });
"""


def run_espeak_batch(texts: list[str], lang: str = "en-us") -> list[str]:
    if not texts:
        return []
    if shutil.which("node") and (PIPER_DIR / "piper_phonemize.js").exists():
        proc = subprocess.run(
            ["node", "-e", _NODE_PHONEMIZE, str(PIPER_DIR), lang],
            input=json.dumps(texts).encode("utf-8"),
            capture_output=True,
            check=True,
        )
        return json.loads(proc.stdout.decode("utf-8"))
    if shutil.which("espeak-ng"):
        out: list[str] = []
        for t in texts:
            proc = subprocess.run(
                ["espeak-ng", "-v", lang, "-q", "--ipa=3", t],
                capture_output=True,
                text=True,
                check=True,
            )
            out.append(" ".join(proc.stdout.split()))
        return out
    raise RuntimeError("Neither node (with vendor/piper) nor espeak-ng is available for phonemization.")


def phonemize_kokoro(chunks: list[str], spanish: bool = False) -> list[list[int]]:
    parsed: list[list[tuple[bool, str, int | None]]] = []
    flat_texts: list[str] = []
    for c in chunks:
        norm = normalize_kokoro_text(c)
        row: list[tuple[bool, str, int | None]] = []
        for is_punct, txt in split_punct(norm):
            if not is_punct and txt.strip():
                idx = len(flat_texts)
                flat_texts.append(txt)
                row.append((False, txt, idx))
            else:
                row.append((is_punct, txt, None))
        parsed.append(row)

    ipa_lines = run_espeak_batch(flat_texts, SPANISH_ESPEAK if spanish else "en-us")
    results: list[list[int]] = []
    for row in parsed:
        combined = []
        for is_punct, txt, idx in row:
            if is_punct:
                combined.append(txt)
            elif idx is not None and idx < len(ipa_lines):
                combined.append(ipa_lines[idx])
        ipa = "".join(combined)
        # English-only substitutions (r -> ɹ, x -> k) would destroy Spanish phonemes.
        if not spanish:
            ipa = post_process_kokoro_ipa(ipa)
        tokens = ipa_to_kokoro_tokens(ipa)
        if tokens:
            results.extend(split_long_tokens(tokens))
    return results


# ---------- Kokoro synthesis & MP3 encoding ----------

def synth_article_pcm(
    session: ort.InferenceSession,
    voice_table: np.ndarray,
    head_tokens: list[list[int]],
    body_tokens: list[list[int]],
) -> np.ndarray:
    speed = np.array([1.0], dtype=np.float32)

    def run_tokens(tok_lists: list[list[int]]) -> list[np.ndarray]:
        waves: list[np.ndarray] = []
        for toks in tok_lists:
            ids = np.zeros((1, len(toks) + 2), dtype=np.int64)
            ids[0, 1:-1] = toks
            style_idx = min(max(len(toks), 0), 509)
            style = voice_table[style_idx:style_idx + 1, :]
            out = session.run(None, {"input_ids": ids, "style": style, "speed": speed})
            waves.append(np.asarray(out[0], dtype=np.float32).reshape(-1))
        return waves

    parts: list[np.ndarray] = []
    parts.extend(run_tokens(head_tokens))
    parts.append(np.zeros(int(round(0.7 * SAMPLE_RATE)), dtype=np.float32))
    parts.extend(run_tokens(body_tokens))
    if not parts:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(parts)


def encode_mp3(pcm_f32: np.ndarray, out_path: Path) -> None:
    clipped = np.clip(pcm_f32, -1.0, 1.0)
    pcm_i16 = (clipped * 32767.0).astype("<i2")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".mp3.tmp")
    cmd = [
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "pipe:0",
        "-c:a", "libmp3lame", "-b:a", f"{KBPS}k", "-ar", str(SAMPLE_RATE), "-ac", "1",
        "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", str(tmp_path),
    ]
    subprocess.run(cmd, input=pcm_i16.tobytes(), check=True)
    os.replace(tmp_path, out_path)


def safe_id(article_id: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_-]", "_", str(article_id)).strip("_")
    return (s or "item")[:48]


ES_WEEKDAYS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]
ES_MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"]


def spanish_long_date(d: dt.datetime) -> str:
    return f"{ES_WEEKDAYS[d.weekday()]}, {d.day} de {ES_MONTHS[d.month - 1]}"


def article_is_spanish(a: dict) -> bool:
    return is_spanish(a.get("lang") or "", a.get("title") or "")


def article_head_and_body(a: dict) -> tuple[str, str]:
    spanish = article_is_spanish(a)
    head = speakable(a["title"] or "Untitled")
    if a["date"]:
        if spanish:
            head += f" Publicado {spanish_long_date(a['date'])}."
        else:
            head += f" Published {long_date_no_year(a['date'])}."
    if a["author"]:
        head += (" Por " if spanish else " By ") + speakable(a["author"])
    body = article_text(a["html"])
    return head, body


def content_hash_for(head: str, body: str, voice_id: str, spanish: bool) -> str:
    payload = head + chr(10) + body
    if spanish:
        payload += chr(10) + "es:" + SPANISH_VOICES[voice_id][0]
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]


# ---------- Spanish Learner Mode (prebuilt bilingual lessons) ----------

LEARNER_VERSION = "learner-v5"
LEARNER_MAX_UNITS = 12
LEARNER_DIRS = {
    "kokoro-af_heart": "learner-af_heart",
    "kokoro-am_michael": "learner-am_michael",
}
LEARNER_SLOW_ES = 0.82
LEARNER_VOCAB_ES = 0.85
LEARNER_INTRO = "Spanish learner mode."
LEARNER_VOCAB_INTRO = "Key vocabulary from this story."
LEARNER_MAX_SENTENCE = 300
LEARNER_MIN_SENTENCE = 25

_SENT_ABBR = {
    "mr", "mrs", "ms", "dr", "st", "jr", "sr", "inc", "ltd", "co", "corp", "prof", "gen",
    "gov", "sen", "rep", "sgt", "lt", "capt", "col", "rev", "hon", "mt", "ft", "ave", "blvd",
    "vs", "etc", "no", "approx", "dept", "u.s", "u.s.a", "e.g", "i.e", "a.m", "p.m", "ph.d",
}


def split_sentences(text: str) -> list[str]:
    """Split article text into sentences, keeping abbreviations like U.S., Dr., St. intact."""
    clean = re.sub(r"\s+", " ", text or "").strip()
    if not clean:
        return []
    raw: list[str] = []
    start = 0
    for m in re.finditer(r"[.!?]+[\"')\]\u201d\u2019]*(?=\s|$)", clean):
        end = m.end()
        before = clean[start:m.start()]
        word_m = re.search(r"([A-Za-z][A-Za-z.]*)$", before)
        word = word_m.group(1).lower().rstrip(".") if word_m else ""
        rest = clean[end:].lstrip()
        if m.group(0).startswith("."):
            if word in _SENT_ABBR:
                continue
            # Single capital initial, e.g. "John F. Kennedy"
            if word_m and len(word_m.group(1)) == 1 and word_m.group(1).isupper():
                continue
            # Next piece starts lowercase: not a real sentence boundary.
            if rest and rest[0].islower():
                continue
        if m.group(0) == "!" and re.search(r"Fight Back$", clean[start:m.start()], re.I) and re.match(r"News\b", rest, re.I):
            continue
        raw.append(clean[start:end].strip())
        start = end
    tail = clean[start:].strip()
    if tail:
        raw.append(tail)

    # Split very long sentences at clause boundaries.
    sized: list[str] = []
    for s in raw:
        if len(s) <= LEARNER_MAX_SENTENCE:
            sized.append(s)
            continue
        pieces = re.split(r"(?<=[;:])\s+|,\s+(?=(?:and|but|or|which|who|while|because|although|so)\b)", s)
        cur = ""
        for p in pieces:
            if cur and len(cur) + 1 + len(p) > LEARNER_MAX_SENTENCE:
                sized.append(cur)
                cur = p
            else:
                cur = (cur + " " + p) if cur else p
            while len(cur) > LEARNER_MAX_SENTENCE * 1.5:
                cut = cur.rfind(" ", 0, LEARNER_MAX_SENTENCE)
                if cut <= 0:
                    break
                sized.append(cur[:cut].strip())
                cur = cur[cut:].strip()
        if cur:
            sized.append(cur)

    # Merge tiny fragments (e.g. "Chicago, IL." datelines) into the next sentence.
    merged: list[str] = []
    pending = ""
    for s in sized:
        s = (pending + " " + s).strip() if pending else s
        pending = ""
        if len(s) < LEARNER_MIN_SENTENCE:
            pending = s
            continue
        merged.append(s)
    if pending:
        if merged:
            merged[-1] = merged[-1] + " " + pending
        else:
            merged.append(pending)
    return [s for s in merged if re.search(r"[A-Za-z]", s)]


LEARNER_STOPWORDS = set("""
about above after again against also although always among another around because been before being
below between both came come could does doing done down during each either else enough even ever
every from further have having here herself himself itself into just like made make many more most
much must myself only other others ought ours ourselves over said same says shall should since some
such than that their theirs them themselves then there these they this those though through thus
under until upon very were what when where which while whom whose will with within without would
your yours yourself year years published circulating following week weeks month months time times today yesterday people told says
according still also back well went going gets getting take takes took want wants know knows
monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december published author organization organisation
""".split())


SPANISH_STOPWORDS = set("""
para pero como esta este estos estas esto ese esa esos esas
desde hasta sobre entre cuando donde porque aunque tambien también
todo toda todos todas otro otra otros otras mismo misma sido siendo estar
tiene tienen habia había fueron sera será son sus del las los una unos unas
por con sin tras ante bajo contra segun según durante mediante
ellos ellas nosotros ustedes usted ella dice dijo dicen haber
lunes martes miercoles miércoles jueves viernes sabado sábado domingo enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre publicado publicada
""".split())


ORGANIZING_WORDS = set("""
strike strikes striker strikers worker workers union unions organize organizer organizers organizing organisation organization
protest protests protester protesters march marches rally rallies picket pickets solidarity community communities
demand demands fight fights struggle struggles campaign campaigns boycott boycotts tenant tenants housing wages wage
contract contracts layoff layoffs budget austerity police immigrant immigrants rights justice liberation
huelga huelgas trabajador trabajadores sindicato sindicatos organizar organizador organizadores protesta protestas
marcha marchas manifestacion manifestación manifestantes solidaridad comunidad comunidades demanda demandas
lucha luchas campana campaña vivienda salario salarios contrato policia policía inmigrante inmigrantes derechos justicia
""".split())


def extract_vocab_candidates(sentences: list[str], limit: int = 14, spanish: bool = False) -> list[str]:
    counts: dict[str, int] = {}
    first_seen: dict[str, int] = {}
    pos = 0
    for sent in glossary_pattern_sub(sentences):
        tokens = re.findall(r"[^\W\d_](?:[^\W\d_]|['\u2019-])*", sent)
        for i, tok in enumerate(tokens):
            pos += 1
            word = tok.replace("\u2019", "'")
            low = word.lower()
            if low.endswith("'s"):
                low = low[:-2]
            low = low.strip("'-")
            if len(low) < 4 or not low.isalpha():
                continue
            if low in LEARNER_STOPWORDS or (spanish and low in SPANISH_STOPWORDS):
                continue
            if word.isupper():
                continue  # acronyms
            if word[0].isupper():
                continue  # proper noun, including author and organization names
            if low not in counts:
                counts[low] = 0
                first_seen[low] = pos
            counts[low] += 1
    def rank_key(w: str):
        boost = 0 if w in ORGANIZING_WORDS else 1
        return (boost, -counts[w], first_seen[w])
    ranked = sorted(counts, key=rank_key)
    return ranked[:limit]



_TRANSLATOR = None
_TRANSLATOR_KIND = None
_OPUS = {}


_NAME_CONNECTORS = {"de", "del", "la", "las", "los", "el", "of", "the", "and", "y", "da", "do", "on", "para", "for"}
_ORG_CUE = re.compile(r"\b(Organization|Organisation|Organización|Coalition|Coalición|Network|Red|Campaign|Campaña|Union|Unión|Committee|Comité|Party|Partido|Association|Asociación|Council|Consejo|Movement|Movimiento|Front|Frente|News|Noticiero|Action)\b", re.I)
_NAME_SKIP_START = {"the", "a", "an", "la", "el", "los", "las", "un", "una", "on", "in", "at", "for", "and", "de", "del"}


def opus_model_root() -> Path:
    env = os.environ.get("DIGEST_OPUS_DIR")
    if env:
        return Path(env).expanduser()
    cached = Path.home() / ".cache" / "digest-opus-ct2"
    if (cached / "opus-mt-es-en-ct2-int8" / "model.bin").exists():
        return cached
    local = Path("/workspace/digest-v3-verify/translators")
    if (local / "opus-mt-es-en-ct2-int8" / "model.bin").exists():
        return local
    return cached


def _load_opus(direction: str):
    if direction in _OPUS:
        return _OPUS[direction]
    import ctranslate2
    import sentencepiece as spm
    d = opus_model_root() / f"opus-mt-{direction}-ct2-int8"
    needed = ["model.bin", "source.spm", "target.spm"]
    missing = [name for name in needed if not (d / name).exists()]
    if missing:
        raise FileNotFoundError(f"Opus model missing in {d}: {', '.join(missing)}")
    # int8 inference occasionally produced corrupted text; int16 uses the same
    # stored model and was consistent in repeated runs.
    translator = ctranslate2.Translator(
        str(d), device="cpu", inter_threads=1, intra_threads=4, compute_type="int16",
    )
    source = spm.SentencePieceProcessor(model_file=str(d / "source.spm"))
    target = spm.SentencePieceProcessor(model_file=str(d / "target.spm"))
    _OPUS[direction] = (translator, source, target)
    return _OPUS[direction]


def get_translator():
    """Lazily load Opus-MT. Fall back to Argos only if Opus cannot load."""
    global _TRANSLATOR, _TRANSLATOR_KIND
    if _TRANSLATOR is not None:
        return _TRANSLATOR
    try:
        _load_opus("en-es")
        _load_opus("es-en")
        _TRANSLATOR = "opus"
        _TRANSLATOR_KIND = "opus"
        print("Spanish Learner translator: Opus-MT CTranslate2 int8 (CPU)")
        return _TRANSLATOR
    except Exception as exc:
        print(f"Opus-MT failed to load ({exc}); falling back to Argos", file=sys.stderr)
    os.environ.setdefault("ARGOS_CHUNK_TYPE", "MINISBD")
    os.environ.setdefault("ARGOS_DEVICE_TYPE", "cpu")
    from argostranslate import translate as argos_translate  # noqa: WPS433
    _TRANSLATOR = argos_translate
    _TRANSLATOR_KIND = "argos"
    return _TRANSLATOR


def _opus_translate(text: str, direction: str) -> str:
    translator, source, target = _load_opus(direction)
    tokens = source.encode(text, out_type=str) + ["</s>"]
    result = translator.translate_batch([tokens], beam_size=4, max_decoding_length=256)
    return target.decode(result[0].hypotheses[0]).strip()


def _raw_translate(text: str, src: str, dst: str) -> str:
    get_translator()
    if _TRANSLATOR_KIND == "opus":
        out = _opus_translate(text, f"{src}-{dst}")
    else:
        out = _TRANSLATOR.translate(text, src, dst)
    return re.sub(r"\s+", " ", str(out or "")).strip()


# Official names used in learner lessons. Add new English/Spanish pairs here.
# Matching is case-insensitive; aliases are other spellings of the same name.
PROTECTED_TERM_GLOSSARY = {
    "Freedom Road Socialist Organization": {
        "es": "Organización Socialista Camino de la Libertad",
        "aliases": ["Organización Socialista Camino para la Libertad"],
        "es_article": "la",
        "use_article": True,
        "es_requires_article": True,
    },
    "FRSO": {
        "es": "OSCL",
        "aliases": [],
        "es_article": "la",
        "use_article": True,
    },
    "Fight Back! News": {
        "es": "Noticiero ¡Lucha y Resiste!",
        "aliases": ["Fight Back News Service", "Fight Back News", "Fight Back! News Service", "Noticiero Lucha y Resiste"],
        "es_article": "el",
        "use_article": False,
    },
    "Fight Back!": {
        "es": "¡Lucha y Resiste!",
        "aliases": ["Lucha y Resiste"],
        "es_article": "el",
        "use_article": False,
    },
}


def _glossary_name_regex() -> tuple:
    lookup = {}
    for en, entry in PROTECTED_TERM_GLOSSARY.items():
        for name in [en, entry["es"], *entry.get("aliases", [])]:
            lookup[name.lower()] = en
    keys = sorted(lookup, key=len, reverse=True)
    # Don't let the exclamation mark of "Fight Back!" hide a longer name.
    alternatives = "|".join(re.escape(k).replace(r"\ ", r"\s+") for k in keys)
    rx = re.compile(r"(?<!\w)(?:" + alternatives + r")(?!\w)", re.I)
    return rx, lookup


_GLOSSARY_FORMS, _GLOSSARY_LOOKUP = _glossary_name_regex()
_GLOSSARY_WITH_ARTICLE = re.compile(
    r"(?:(?<!\w)(?P<article>the|la|el|del|al)\s+)?(?P<name>" + _GLOSSARY_FORMS.pattern + r")",
    re.I,
)


class _RestoredTerm(str):
    def __new__(cls, value, en_key, dst):
        obj = super().__new__(cls, value)
        obj.en_key = en_key
        obj.dst = dst
        return obj


def glossary_pattern_sub(sentences: list[str]) -> list[str]:
    return [_GLOSSARY_FORMS.sub(" ", sent) for sent in sentences]


def _at_sentence_start(text: str, index: int) -> bool:
    before = text[:index].rstrip()
    return not before or before[-1] in '.!?¡¿"“:'


def _placeholder(i: int) -> str:
    return f"XNAME{i}X"


def protect_names(text: str, src: str, dst: str) -> tuple[str, list[str]]:
    """Replace known org names and capitalized multi-word names with placeholders."""
    restores: list[str] = []
    protected = text

    def replace_glossary(m: re.Match) -> str:
        name = m.group("name")
        article = m.group("article")
        en_key = _GLOSSARY_LOOKUP[re.sub(r"\s+", " ", name.lower())]
        entry = PROTECTED_TERM_GLOSSARY[en_key]
        official = entry["es"] if dst == "es" else en_key

        prefix = ""
        consumed_article = bool(article)
        if consumed_article and not entry.get("use_article"):
            # Keep contractions meaningful: "del Noticiero" -> "de <name>".
            prefix = {"del": "de ", "al": "a "}.get(article.lower(), "")
        value = official
        if consumed_article and entry.get("use_article"):
            if dst == "es":
                art = entry["es_article"]
                if article.lower() == "del" and art == "el":
                    value = "del " + official
                elif article.lower() == "al" and art == "el":
                    value = "al " + official
                else:
                    prefix = {"del": "de ", "al": "a "}.get(article.lower(), "")
                    value = art + " " + official
            elif en_key == "Freedom Road Socialist Organization":
                prefix = {"del": "de ", "al": "a "}.get(article.lower(), "")
                value = "the " + official
            else:
                # "la OSCL" -> "FRSO"
                prefix = {"del": "de ", "al": "a "}.get(article.lower(), "")

            if value != official and _at_sentence_start(m.string, m.start()):
                value = value[0].upper() + value[1:]

        # Reuse one placeholder for identical restorations.
        for idx, existing in enumerate(restores):
            if isinstance(existing, _RestoredTerm) and existing == value and existing.en_key == en_key:
                return prefix + _placeholder(idx)
        idx = len(restores)
        restores.append(_RestoredTerm(value, en_key, dst))
        return prefix + _placeholder(idx)

    protected = _GLOSSARY_WITH_ARTICLE.sub(replace_glossary, protected)

    token_re = re.compile(r"[^\W\d_](?:[^\W\d_]|['\u2019-])*")
    matches = list(token_re.finditer(protected))
    spans: list[tuple[int, int]] = []
    i = 0
    while i < len(matches):
        word = matches[i].group(0)
        if (not word[0].isupper()) or word.startswith("XNAME") or word.lower() in _NAME_SKIP_START:
            i += 1
            continue
        j = i
        caps = 1
        k = i + 1
        while k < len(matches):
            nxt = matches[k].group(0)
            between = protected[matches[k - 1].end():matches[k].start()]
            if between.strip() and not between.isspace():
                break
            if nxt[0].isupper() and not nxt.startswith("XNAME"):
                caps += 1
                j = k
                k += 1
                continue
            if nxt.lower() in _NAME_CONNECTORS and nxt[:1].islower() and k + 1 < len(matches):
                after = matches[k + 1].group(0)
                gap = protected[matches[k].end():matches[k + 1].start()]
                if after[0].isupper() and (not gap.strip() or gap.isspace()):
                    k += 1
                    continue
            break
        span_text = protected[matches[i].start():matches[j].end()]
        if caps >= 2 and _ORG_CUE.search(span_text):
            spans.append((matches[i].start(), matches[j].end()))
            i = j + 1
        else:
            i += 1
    for start, end in reversed(spans):
        original = protected[start:end]
        if original.startswith("XNAME"):
            continue
        ph = _placeholder(len(restores))
        restores.append(original)
        protected = protected[:start] + ph + protected[end:]
    return protected, restores


def restore_names(text: str, restores: list[str]) -> str:
    out = text
    for i, name in enumerate(restores):
        ph = _placeholder(i)
        if not isinstance(name, _RestoredTerm):
            out = re.sub(re.escape(ph), lambda m, name=name: str(name), out, flags=re.I)
            continue
        entry = PROTECTED_TERM_GLOSSARY[name.en_key]
        official = entry["es"] if name.dst == "es" else name.en_key
        rx = re.compile(r"(?:(?<!\w)(?P<article>the|la|el|del|al)\s+)?(?<!\w)" + re.escape(ph) + r"(?!\w)", re.I)

        def put(m: re.Match, name=name, entry=entry, official=official) -> str:
            article = m.group("article") or ""
            low = article.lower()
            if name != official:
                # The source article was included, so use the target-language article.
                value = str(name)
                if low in ("del", "al"):
                    conn = "de" if low == "del" else "a"
                    if name.dst == "es":
                        bare = value.split(" ", 1)[-1]
                        fem = entry["es_article"] == "la"
                        value = f"{conn} la {bare}" if fem else ("del " if conn == "de" else "al ") + bare
                    else:
                        value = conn + " " + value[0].lower() + value[1:]
                return value
            if not article:
                if name.dst == "es" and entry.get("es_requires_article"):
                    art = entry["es_article"]
                    if _at_sentence_start(m.string, m.start()):
                        art = art.capitalize()
                    return art + " " + official
                return official
            if name.dst == "es":
                if not entry.get("use_article") and official.startswith("¡"):
                    return official
                fem = entry["es_article"] == "la"
                if fem:
                    fixed = {"del": "de la", "al": "a la"}.get(low, "la")
                else:
                    fixed = {"del": "del", "al": "al"}.get(low, "el")
                if article[0].isupper():
                    fixed = fixed[0].upper() + fixed[1:]
                return fixed + " " + official
            if name.en_key == "FRSO" or not entry.get("use_article"):
                return official
            return article + " " + official

        out = rx.sub(put, out)
    # Avoid duplicate punctuation after names that already end in !.
    out = re.sub(r"(Resiste!|Fight Back!)(?:!|\.)(?=\s|$)", r"\1", out)
    return re.sub(r"\s+", " ", out).strip()


def _translate_with_names(text: str, src: str, dst: str) -> str:
    protected, restores = protect_names(text, src, dst)
    required = [_placeholder(i) for i, name in enumerate(restores) if isinstance(name, _RestoredTerm)]
    for attempt in range(3):
        out = _raw_translate(protected, src, dst)
        missing = [ph for ph in required if ph.lower() not in out.lower()]
        if not missing and "▁" not in out:
            break
        if attempt == 2 and (missing or "▁" in out):
            raise RuntimeError("Translation dropped a protected name or produced invalid text")
    return restore_names(out, restores)


def translate_en_es(text: str) -> str:
    return _translate_with_names(text, "en", "es")


def translate_es_en(text: str) -> str:
    return _translate_with_names(text, "es", "en")


def clean_vocab_translation(en: str, es: str) -> str:
    t = (es or "").strip().strip(".!?,;:\"'\u00bf\u00a1").strip()
    while True:
        nxt = re.sub(r"^(el|la|los|las|un|una|y)\s+", "", t, flags=re.I)
        if nxt == t:
            break
        t = nxt
    if not t or len(t) > 40 or len(t.split()) > 3:
        return ""
    if t.lower() == en.lower():
        return ""
    if re.search(r"\d", t):
        return ""
    if not re.fullmatch(r"[^\W\d_]+(?:[ '\u2019-][^\W\d_]+)*", t, flags=re.I):
        return ""
    return t.lower()


def clean_vocab_english(es: str, en: str) -> str:
    t = (en or "").strip()
    t = t.strip(".!?,;:")
    t = t.strip(chr(34) + chr(39)).strip()
    t = re.sub(r"^(the|a|an)\s+", "", t, flags=re.I)
    if not t or len(t) > 40 or len(t.split()) > 3:
        return ""
    if t.lower() == es.lower():
        return ""
    if re.search(r"\d", t):
        return ""
    if not re.fullmatch(r"[^\W\d_]+(?:[ '\u2019-][^\W\d_]+)*", t, flags=re.I):
        return ""
    return t.lower()


def _fold(text: str) -> str:
    import unicodedata
    decomposed = unicodedata.normalize("NFD", (text or "").lower())
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    return re.sub(r"[^a-z]", "", stripped)


def _similar_word(a: str, b: str) -> bool:
    fa, fb = _fold(a), _fold(b)
    if not fa or not fb:
        return False
    if fa == fb:
        return True
    if fa.rstrip("s") == fb.rstrip("s") and min(len(fa), len(fb)) >= 4:
        return True
    if fa.endswith("es") and fa[:-2] == fb:
        return True
    if fb.endswith("es") and fb[:-2] == fa:
        return True
    return False


def _gloss_in_text(haystack: str, gloss: str) -> bool:
    folded_hay = _fold(haystack)
    parts = [p for p in re.split(r"\s+", gloss.strip()) if p]
    if not parts:
        return False
    for part in parts:
        stem = _fold(part)
        if len(stem) < 3:
            continue
        if stem.endswith("s") and len(stem) > 4:
            stem = stem[:-1]
        if stem not in folded_hay:
            return False
    return True


def _sentence_for_word(sentences: list[str], word: str) -> str:
    needle = word.lower()
    for sent in sentences:
        if re.search(r"(?<!\w)" + re.escape(needle) + r"(?!\w)", sent.lower()):
            return sent
    return sentences[0] if sentences else word


def is_glossary_vocab(en: str, es: str) -> bool:
    for value in (en, es):
        v = (value or "").strip().lower()
        if v in _GLOSSARY_LOOKUP or _GLOSSARY_FORMS.search(value or ""):
            return True
    return False


def build_vocab(sentences: list[str], want_min: int = 6, want_max: int = 8, spanish_source: bool = False) -> list[tuple[str, str]]:
    """Pick vocab, translate in sentence context, and drop pairs that fail a back-translation check."""
    out: list[tuple[str, str]] = []
    seen: set[str] = set()
    context_cache: dict[str, str] = {}
    for word in extract_vocab_candidates(sentences, spanish=spanish_source):
        context = _sentence_for_word(sentences, word)
        if context not in context_cache:
            context_cache[context] = translate_es_en(context) if spanish_source else translate_en_es(context)
        translated_context = context_cache[context]
        if spanish_source:
            es = word.lower()
            en = clean_vocab_english(es, _raw_translate(word, "es", "en"))
            if is_glossary_vocab(en, es):
                continue
            if not en or es in seen:
                continue
            back = clean_vocab_translation(en, _raw_translate(en, "en", "es"))
            if not back or not _similar_word(back, es):
                continue
            if not _gloss_in_text(translated_context, en):
                continue
            seen.add(es)
            out.append((en, es))
        else:
            en = word.lower()
            es = clean_vocab_translation(en, _raw_translate(word, "en", "es"))
            if is_glossary_vocab(en, es):
                continue
            if not es or es in seen:
                continue
            back = clean_vocab_english(es, _raw_translate(es, "es", "en"))
            if not back or not _similar_word(back, en):
                continue
            if not _gloss_in_text(translated_context, es):
                continue
            seen.add(es)
            out.append((en, es))
        if len(out) >= want_max:
            break
    return out


def normalize_spanish_lesson_names(text: str) -> str:
    """Use official Spanish glossary names on the original Spanish side as well."""
    def change(m: re.Match) -> str:
        name = m.group("name")
        article = m.group("article") or ""
        key = _GLOSSARY_LOOKUP[re.sub(r"\s+", " ", name.lower())]
        entry = PROTECTED_TERM_GLOSSARY[key]
        official = entry["es"]
        if not article:
            return official
        low = article.lower()
        if low == "the":
            low = entry["es_article"]
        fem = entry["es_article"] == "la"
        if low in ("del", "al"):
            fixed = (("de la" if low == "del" else "a la") if fem else low)
        else:
            fixed = entry["es_article"]
        if article[0].isupper() and fixed[:1].islower():
            fixed = fixed[0].upper() + fixed[1:]
        return fixed + " " + official

    return _GLOSSARY_WITH_ARTICLE.sub(change, text)


def learner_hash_for(head: str, body: str, voice_id: str, spanish_source: bool = False, max_units: int = LEARNER_MAX_UNITS) -> str:
    payload = "\n".join([
        LEARNER_VERSION,
        f"units:{max_units}",
        "source:" + ("es" if spanish_source else "en"),
        voice_id,
        VOICES[voice_id][0],
        SPANISH_VOICES[voice_id][0],
        SPANISH_ESPEAK,
        f"sent:en1.0|0.55|es{LEARNER_SLOW_ES}|0.65|es1.0|1.0",
        f"vocab:es{LEARNER_VOCAB_ES}|0.45|en1.0|0.45|es1.0|0.85",
        "opus-mt-ct2-int8:en-es+es-en:official-names+vocab-check",
        head,
        body,
    ])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]


def synth_segment_pcm(
    session: ort.InferenceSession,
    voice_table: np.ndarray,
    text: str,
    spanish: bool,
    speed: float,
) -> np.ndarray:
    # Learner audio only: Spanish eSpeak otherwise reads OSCL as one word.
    if spanish:
        text = re.sub(r"\bOSCL\b", "O S C L", text)
    tok_lists = phonemize_kokoro(split_text(text), spanish=spanish)
    spd = np.array([speed], dtype=np.float32)
    waves: list[np.ndarray] = []
    for toks in tok_lists:
        ids = np.zeros((1, len(toks) + 2), dtype=np.int64)
        ids[0, 1:-1] = toks
        style_idx = min(max(len(toks), 0), 509)
        style = voice_table[style_idx:style_idx + 1, :]
        out = session.run(None, {"input_ids": ids, "style": style, "speed": spd})
        waves.append(np.asarray(out[0], dtype=np.float32).reshape(-1))
    if not waves:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(waves)


def learner_silence(sec: float) -> np.ndarray:
    return np.zeros(int(round(sec * SAMPLE_RATE)), dtype=np.float32)


def synth_learner_pcm(
    session: ort.InferenceSession,
    en_voice: np.ndarray,
    es_voice: np.ndarray,
    pairs: list[tuple[str, str]],
    vocab: list[tuple[str, str]],
    excerpt_note: str = "",
    timings_out: list | None = None,
) -> np.ndarray:
    parts: list[np.ndarray] = []

    def add(pcm: np.ndarray) -> None:
        parts.append(pcm)

    def elapsed() -> float:
        return sum(len(p) for p in parts) / float(SAMPLE_RATE)

    add(synth_segment_pcm(session, en_voice, LEARNER_INTRO, False, 1.0))
    add(learner_silence(0.7))
    if excerpt_note:
        add(synth_segment_pcm(session, en_voice, excerpt_note, False, 1.0))
        add(learner_silence(0.6))
    for en, es in pairs:
        en_start = elapsed()
        add(synth_segment_pcm(session, en_voice, en, False, 1.0))
        add(learner_silence(0.55))
        slow_start = elapsed()
        add(synth_segment_pcm(session, es_voice, es, True, LEARNER_SLOW_ES))
        add(learner_silence(0.65))
        normal_start = elapsed()
        add(synth_segment_pcm(session, es_voice, es, True, 1.0))
        add(learner_silence(1.0))
        if timings_out is not None:
            timings_out.append({
                "enStartSec": round(en_start, 2),
                "slowEsStartSec": round(slow_start, 2),
                "normalEsStartSec": round(normal_start, 2),
                "endSec": round(elapsed(), 2),
            })
    if vocab:
        parts.append(synth_segment_pcm(session, en_voice, LEARNER_VOCAB_INTRO, False, 1.0))
        parts.append(learner_silence(0.8))
        for en, es in vocab:
            parts.append(synth_segment_pcm(session, es_voice, es, True, LEARNER_VOCAB_ES))
            parts.append(learner_silence(0.45))
            parts.append(synth_segment_pcm(session, en_voice, en, False, 1.0))
            parts.append(learner_silence(0.45))
            parts.append(synth_segment_pcm(session, es_voice, es, True, 1.0))
            parts.append(learner_silence(0.85))
    return np.concatenate(parts)


def learner_units(head: str, body: str, title: str = "") -> list[str]:
    """Lesson sentences: the title, then body sentences. Drop date and byline lines."""
    title_text = speakable(title or "", preserve_acronyms=True)
    if not title_text:
        # Fall back to the spoken head, minus Published/Publicado and By/Por tails.
        title_text = re.split(r"\s+(?:Published|Publicado|By|Por)\s+", head or "", maxsplit=1)[0].strip()
    units = split_sentences(title_text)
    for sent in split_sentences(body):
        if re.match(r"^(Published|Publicado|By|Por)\b", sent.strip(), flags=re.I):
            continue
        # "Noticiero ¡Lucha y Resiste!" ends with !, but the next clause continues in lowercase.
        if units and sent[:1].islower():
            units[-1] = (units[-1] + " " + sent).strip()
            continue
        units.append(sent)
    return units


def main() -> int:
    ap = argparse.ArgumentParser(description="Pre-build Kokoro-82M MP3s for Fight Back! Digest.")
    ap.add_argument("--limit", type=int, default=20, help="Number of latest English articles (default: 20)")
    ap.add_argument("--out-dir", type=Path, default=REPO_ROOT / "audio", help="Output directory (default: audio/)")
    ap.add_argument(
        "--voices",
        default="kokoro-af_heart,kokoro-am_michael",
        help="Comma-separated Kokoro voice IDs",
    )
    ap.add_argument(
        "--learner-limit",
        type=int,
        default=5,
        help="Number of latest stories, English and Spanish, to prebuild as Spanish Learner Mode lessons (default: 5, 0 disables)",
    )
    ap.add_argument(
        "--learner-sentences",
        type=int,
        default=LEARNER_MAX_UNITS,
        help="Maximum sentences per lesson, counting the title line (default: 12)",
    )
    ap.add_argument(
        "--max-minutes",
        type=float,
        default=0,
        help="Stop starting new synthesis after this many minutes (0 = unlimited)",
    )
    args = ap.parse_args()
    if args.max_minutes < 0:
        print("--max-minutes must be >= 0", file=sys.stderr)
        return 2
    if args.learner_limit < 0:
        print("--learner-limit must be >= 0", file=sys.stderr)
        return 2
    if args.learner_sentences < 1:
        print("--learner-sentences must be >= 1", file=sys.stderr)
        return 2

    selected_voices = [v.strip() for v in args.voices.split(",") if v.strip()]
    for v in selected_voices:
        if v not in VOICES:
            print(f"Unknown voice: {v}", file=sys.stderr)
            return 2

    out_dir: Path = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = out_dir / "manifest.json"

    prev_voices: dict[str, dict[str, dict]] = {}
    prev_learner: dict[str, dict[str, dict]] = {}
    if manifest_path.exists():
        try:
            prev = json.loads(manifest_path.read_text("utf-8"))
            if isinstance(prev.get("voices"), dict):
                prev_voices = prev["voices"]
            if isinstance(prev.get("learner"), dict):
                prev_learner = prev["learner"]
        except Exception:
            prev_voices = {}
            prev_learner = {}

    t_start = time.monotonic()
    articles = fetch_articles(args.limit)
    print(f"Fetched {len(articles)} articles in {time.monotonic() - t_start:.2f}s")

    prepared = []
    need_synth = False
    for a in articles:
        head, body = article_head_and_body(a)
        if not body:
            continue
        spanish = article_is_spanish(a)
        hashes = {v: content_hash_for(head, body, v, spanish) for v in selected_voices}
        sid = safe_id(a["id"])
        prepared.append((a, head, body, hashes, sid, spanish))
        for v in selected_voices:
            short = VOICES[v][0]
            abs_file = out_dir / short / f"{sid}.mp3"
            old_entry = (prev_voices.get(v) or {}).get(a["id"])
            if not (old_entry and old_entry.get("hash") == hashes[v] and abs_file.exists() and abs_file.stat().st_size > 0):
                need_synth = True

    session: ort.InferenceSession | None = None
    voice_tables: dict[str, np.ndarray] = {}

    def ensure_session() -> ort.InferenceSession:
        nonlocal session
        if session is None:
            t_load = time.monotonic()
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = os.cpu_count() or 4
            opts.inter_op_num_threads = 1
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            session = ort.InferenceSession(str(KOKORO_MODEL), sess_options=opts, providers=["CPUExecutionProvider"])
            for vv in selected_voices:
                voice_tables[vv] = np.fromfile(VOICES[vv][1], dtype=np.float32).reshape(-1, 256)
                voice_tables["es:" + vv] = np.fromfile(SPANISH_VOICES[vv][1], dtype=np.float32).reshape(-1, 256)
            print(f"Loaded Kokoro ONNX in {time.monotonic() - t_load:.2f}s")
        return session

    if need_synth:
        ensure_session()

    new_voices: dict[str, dict[str, dict]] = {v: {} for v in selected_voices}
    referenced_abs: set[Path] = set()
    built_count = 0
    skipped_count = 0
    deferred_count = 0
    time_capped = False
    budget_sec = args.max_minutes * 60.0 if args.max_minutes > 0 else 0.0

    def over_budget() -> bool:
        return budget_sec > 0 and (time.monotonic() - t_start) >= budget_sec

    for idx, (a, head, body, hashes, sid, spanish) in enumerate(prepared, 1):
        aid = a["id"]
        missing_voices = []
        for v in selected_voices:
            short = VOICES[v][0]
            abs_file = out_dir / short / f"{sid}.mp3"
            rel_file = f"{out_dir.name}/{short}/{sid}.mp3"
            old_entry = (prev_voices.get(v) or {}).get(aid)
            content_hash = hashes[v]
            if old_entry and old_entry.get("hash") == content_hash and abs_file.exists() and abs_file.stat().st_size > 0:
                new_voices[v][aid] = {
                    "file": rel_file,
                    "hash": content_hash,
                    "bytes": abs_file.stat().st_size,
                    "durationSec": old_entry.get("durationSec", 0),
                }
                referenced_abs.add(abs_file.resolve())
                skipped_count += 1
            else:
                missing_voices.append(v)

        if not missing_voices:
            print(f"[{idx}/{len(prepared)}] skip (cached) {aid}: {a['title'][:60]}")
            continue

        if time_capped or over_budget():
            time_capped = True
            deferred_count += len(missing_voices)
            print(f"[{idx}/{len(prepared)}] defer {len(missing_voices)} voice(s) {aid}: {a['title'][:60]}")
            continue

        t_ph = time.monotonic()
        head_tokens = phonemize_kokoro(split_text(head), spanish=spanish)
        body_tokens = phonemize_kokoro(split_text(body), spanish=spanish)
        ph_s = time.monotonic() - t_ph

        for v in missing_voices:
            if time_capped or over_budget():
                time_capped = True
                deferred_count += 1
                print(f"[{idx}/{len(prepared)}] defer {VOICES[v][0]} {aid}: {a['title'][:50]}")
                continue
            short = VOICES[v][0]
            abs_file = out_dir / short / f"{sid}.mp3"
            rel_file = f"{out_dir.name}/{short}/{sid}.mp3"
            t_v = time.monotonic()
            assert session is not None
            style = voice_tables["es:" + v] if spanish else voice_tables[v]
            pcm = synth_article_pcm(session, style, head_tokens, body_tokens)
            encode_mp3(pcm, abs_file)
            dur = round(len(pcm) / float(SAMPLE_RATE), 2)
            size = abs_file.stat().st_size
            elapsed = time.monotonic() - t_v
            new_voices[v][aid] = {
                "file": rel_file,
                "hash": hashes[v],
                "bytes": size,
                "durationSec": dur,
            }
            referenced_abs.add(abs_file.resolve())
            built_count += 1
            print(
                f"[{idx}/{len(prepared)}] {short} {aid}: {dur:.1f}s audio, "
                f"{size / 1024:.0f} KB in {elapsed:.2f}s (phon {ph_s:.2f}s) — {a['title'][:50]}"
            )

    # Keep already-completed MP3s that belong to the current article window,
    # even when this run deferred them, so a later run can reuse them.
    regular_dirs = {VOICES[v][0] for v in VOICES}
    learner_dir_names = set(LEARNER_DIRS.values())
    if time_capped:
        window_sids = {sid for _, _, _, _, sid, _ in prepared}
        for mp3_file in out_dir.rglob("*.mp3"):
            if mp3_file.parent.name in regular_dirs and mp3_file.stem in window_sids:
                referenced_abs.add(mp3_file.resolve())

    # ---------- Spanish Learner Mode lessons (latest N stories, English and Spanish) ----------
    new_learner: dict[str, dict[str, dict]] = {v: {} for v in selected_voices}
    learner_built = 0
    learner_skipped = 0
    learner_deferred = 0
    learner_window_sids: set[str] = set()
    learner_voices = [v for v in selected_voices if v in LEARNER_DIRS]

    def learner_paths(v: str, sid: str) -> tuple[Path, str]:
        d = LEARNER_DIRS[v]
        return out_dir / d / f"{sid}.mp3", f"{out_dir.name}/{d}/{sid}.mp3"

    def keep_prev_learner(v: str, aid: str, sid: str, require_hash: str | None) -> bool:
        abs_file, rel_file = learner_paths(v, sid)
        old = (prev_learner.get(v) or {}).get(aid)
        if not (old and abs_file.exists() and abs_file.stat().st_size > 0):
            return False
        if require_hash is not None and old.get("hash") != require_hash:
            return False
        entry = dict(old)
        entry["file"] = rel_file
        new_learner[v][aid] = entry
        referenced_abs.add(abs_file.resolve())
        return True

    if args.learner_limit > 0 and learner_voices:
        # Latest N stories, English and Spanish. Regular Instant MP3s are already finished above.
        learner_items = prepared[: args.learner_limit]
        learner_window_sids = {sid for _, _, _, _, sid, _ in learner_items}
        n_es = sum(1 for item in learner_items if item[5])
        print(
            f"Spanish Learner Mode: {len(learner_items)} stor{'y' if len(learner_items) == 1 else 'ies'} in window"
            f" ({n_es} Spanish), first {args.learner_sentences} sentences"
        )
        lesson_cache: dict[str, tuple[list[tuple[str, str]], list[tuple[str, str]]]] = {}
        for lidx, (a, head, body, _h, sid, spanish_source) in enumerate(learner_items, 1):
            aid = a["id"]
            lhash = {v: learner_hash_for(head, body, v, spanish_source, args.learner_sentences) for v in learner_voices}
            missing = []
            for v in learner_voices:
                if keep_prev_learner(v, aid, sid, lhash[v]):
                    learner_skipped += 1
                else:
                    missing.append(v)
            if not missing:
                print(f"[learner {lidx}/{len(learner_items)}] skip (cached) {aid}: {a['title'][:60]}")
                continue
            if time_capped or over_budget():
                time_capped = True
                for v in missing:
                    learner_deferred += 1
                    keep_prev_learner(v, aid, sid, None)
                print(f"[learner {lidx}/{len(learner_items)}] defer {len(missing)} lesson(s) {aid}: {a['title'][:60]}")
                continue
            try:
                if aid not in lesson_cache:
                    lesson_body = article_text(a["html"], preserve_acronyms=True) if a.get("html") else body
                    units = learner_units(head, lesson_body, a.get("title") or "")
                    excerpt = len(units) > args.learner_sentences
                    units = units[: args.learner_sentences]
                    pairs = []
                    for u in units:
                        if spanish_source:
                            es = normalize_spanish_lesson_names(u)
                            en = translate_es_en(u)
                        else:
                            en = u
                            es = translate_en_es(u)
                        if en and es:
                            pairs.append((en, es))
                    vocab = build_vocab(units, spanish_source=spanish_source)
                    note = ""
                    if excerpt:
                        note = f"This lesson covers the first {args.learner_sentences} sentences."
                    lesson_cache[aid] = (pairs, vocab, note)
                    print(
                        f"[learner {lidx}/{len(learner_items)}] {aid}: {len(pairs)} sentences"
                        + (" (excerpt)" if excerpt else "")
                        + (", Spanish source" if spanish_source else "")
                        + ", vocab: "
                        + ", ".join(f"{en}={es}" for en, es in vocab)
                    )
                    for en, es in pairs:
                        print(f"    EN: {en}")
                        print(f"    ES: {es}")
                pairs, vocab, note = lesson_cache[aid]
                if not pairs:
                    raise RuntimeError("no sentences to translate")
            except Exception as exc:
                for v in missing:
                    learner_deferred += 1
                    keep_prev_learner(v, aid, sid, None)
                print(f"[learner {lidx}/{len(learner_items)}] translation failed for {aid}: {exc}", file=sys.stderr)
                continue
            for v in missing:
                if time_capped or over_budget():
                    time_capped = True
                    learner_deferred += 1
                    keep_prev_learner(v, aid, sid, None)
                    print(f"[learner {lidx}/{len(learner_items)}] defer {LEARNER_DIRS[v]} {aid}: {a['title'][:50]}")
                    continue
                abs_file, rel_file = learner_paths(v, sid)
                t_v = time.monotonic()
                sess = ensure_session()
                timings: list = []
                pcm = synth_learner_pcm(sess, voice_tables[v], voice_tables["es:" + v], pairs, vocab, note, timings)
                encode_mp3(pcm, abs_file)
                dur = round(len(pcm) / float(SAMPLE_RATE), 2)
                size = abs_file.stat().st_size
                new_learner[v][aid] = {
                    "file": rel_file,
                    "hash": lhash[v],
                    "bytes": size,
                    "durationSec": dur,
                    "sentences": len(pairs),
                    "vocab": [{"en": en, "es": es} for en, es in vocab],
                    "sentenceTimings": timings,
                }
                referenced_abs.add(abs_file.resolve())
                learner_built += 1
                print(
                    f"[learner {lidx}/{len(learner_items)}] {LEARNER_DIRS[v]} {aid}: {dur:.1f}s audio, "
                    f"{size / 1024:.0f} KB in {time.monotonic() - t_v:.2f}s — {a['title'][:50]}"
                )
        # Never prune cached learner MP3s inside the current English learner window.
        for mp3_file in out_dir.rglob("*.mp3"):
            if mp3_file.parent.name in learner_dir_names and mp3_file.stem in learner_window_sids:
                referenced_abs.add(mp3_file.resolve())
    else:
        # Learner prebuild disabled: leave any existing learner MP3s and manifest entries alone.
        for v in learner_voices:
            for aid, old in (prev_learner.get(v) or {}).items():
                if not isinstance(old, dict) or not isinstance(old.get("file"), str):
                    continue
                abs_file = out_dir / LEARNER_DIRS[v] / Path(old["file"]).name
                if abs_file.exists():
                    new_learner[v][aid] = old
                    referenced_abs.add(abs_file.resolve())

    pruned = 0
    for mp3_file in out_dir.rglob("*.mp3"):
        if mp3_file.resolve() not in referenced_abs:
            mp3_file.unlink()
            pruned += 1
    for d in learner_dir_names:
        dd = out_dir / d
        if dd.is_dir() and not any(dd.iterdir()):
            dd.rmdir()

    manifest = {
        "version": 1,
        "updatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sampleRate": SAMPLE_RATE,
        "kbps": KBPS,
        "voices": new_voices,
        "learner": new_learner,
    }
    tmp_manifest = manifest_path.with_suffix(".json.tmp")
    tmp_manifest.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp_manifest, manifest_path)

    total_bytes = sum(p.stat().st_size for p in referenced_abs if p.exists())
    print(
        f"Done in {time.monotonic() - t_start:.2f}s: built={built_count}, skipped={skipped_count}, "
        f"deferred={deferred_count}, pruned={pruned}, total={total_bytes / 1048576:.2f} MB"
    )
    if args.learner_limit > 0:
        print(f"Learner lessons: built={learner_built}, skipped={learner_skipped}, deferred={learner_deferred}")
    if deferred_count or learner_deferred:
        print(
            f"Time cap reached: built {built_count}, deferred {deferred_count} to the next run"
            f" (learner deferred {learner_deferred})."
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
