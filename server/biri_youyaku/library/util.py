"""Shared helpers for library list/search/index."""

from __future__ import annotations

import base64
import json
import re
from typing import Any

_TLDR_HEADING_RE = re.compile(r"^##\s+TL;DR\s*$", re.IGNORECASE)
_HEADING_RE = re.compile(r"^#{1,6}\s+")
_CJK_CHAR_RE = re.compile(r"([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])")


class CursorError(ValueError):
    pass


def encode_cursor(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def decode_cursor(token: str | None) -> dict[str, Any] | None:
    if token is None or token == "":
        return None
    pad = "=" * (-len(token) % 4)
    try:
        data = json.loads(base64.urlsafe_b64decode(token + pad).decode("utf-8"))
    except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise CursorError("invalid cursor") from exc
    if not isinstance(data, dict):
        raise CursorError("invalid cursor")
    return data


def parse_tags(raw: Any) -> list[str]:
    if raw is None or raw == "":
        return []
    if isinstance(raw, list):
        return [str(item) for item in raw if str(item)]
    if not isinstance(raw, str):
        return []
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []
    return [str(item) for item in data if str(item)]


def like_contains(query: str) -> str:
    escaped = (query or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def bvid_lookup_key(value: str | None) -> str:
    text = (value or "").strip()
    if len(text) >= 2 and text[:2].upper() == "BV":
        text = text[2:]
    return text.casefold()


def bvid_exact_match(query: str, stored: str | None) -> bool:
    q_key = bvid_lookup_key(query)
    s_key = bvid_lookup_key(stored)
    return bool(q_key) and q_key == s_key


def etag_matches(header: str | None, content_hash: str | None) -> bool:
    if not header or not content_hash:
        return False
    if header.strip() == "*":
        return True
    wanted = content_hash.strip().strip('"')
    for part in header.split(","):
        token = part.strip()
        if token.startswith("W/"):
            token = token[2:].strip()
        if token.strip('"') == wanted:
            return True
    return False


def normalize_for_fts(text: str | None) -> str:
    """Space-separate CJK characters so SQLite FTS5 unicode61 indexes them per character."""
    if not text:
        return ""
    return _CJK_CHAR_RE.sub(r" \1 ", text)


def extract_tldr(markdown: str) -> str | None:
    """New format: first blockquote before any heading. Legacy: paragraph after ``## TL;DR``."""
    body = (markdown or "").replace("\r\n", "\n").replace("\r", "\n")
    quote = _first_quote_before_heading(body)
    if quote:
        return quote
    return _legacy_tldr_paragraph(body)


def _first_quote_before_heading(body: str) -> str | None:
    for line in body.split("\n"):
        stripped = line.strip()
        if not stripped:
            continue
        if _HEADING_RE.match(stripped):
            return None
        if stripped.startswith(">"):
            text = stripped.lstrip(">").strip()
            if text:
                return text
    return None


def _legacy_tldr_paragraph(body: str) -> str | None:
    lines = body.split("\n")
    in_section = False
    collected: list[str] = []
    for line in lines:
        stripped = line.strip()
        if _TLDR_HEADING_RE.match(stripped):
            in_section = True
            continue
        if not in_section:
            continue
        if stripped.startswith("## "):
            break
        if stripped:
            collected.append(stripped)
        elif collected:
            break
    if not collected:
        return None
    return " ".join(collected)


def cues_from_transcript_json(raw: Any) -> list[dict[str, Any]]:
    if raw is None or raw == "":
        return []
    if isinstance(raw, str):
        try:
            items = json.loads(raw)
        except json.JSONDecodeError:
            return []
    elif isinstance(raw, list):
        items = raw
    else:
        return []
    if not isinstance(items, list):
        return []
    cues: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        text = str(item.get("raw_text") or item.get("text") or "").strip()
        if not text:
            continue
        cues.append(
            {
                "start": float(item.get("start") or 0.0),
                "end": float(item.get("end") or 0.0),
                "text": text,
            }
        )
    return cues


def transcript_text_from_cues(cues: list[dict[str, Any]]) -> str:
    return "\n".join(cue["text"] for cue in cues if cue.get("text"))
