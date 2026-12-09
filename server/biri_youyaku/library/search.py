"""Lightweight FTS5 library search over job_search_fts + jobs."""

from __future__ import annotations

import re
from typing import Any

from biri_youyaku.db import connect
from biri_youyaku.jobs.model import JobStatus
from biri_youyaku.library.util import (
    CursorError,
    bvid_exact_match,
    cues_from_transcript_json,
    decode_cursor,
    encode_cursor,
    extract_tldr,
    like_contains,
    parse_tags,
)
from biri_youyaku.modules.storage import summary as summary_storage

SCOPES = frozenset({"all", "notes", "subs"})
_DEFAULT_LIMIT = 20
_MAX_LIMIT = 50
_SNIPPET_MAX = 160
_MAX_SUB_HITS = 2
_QUERY_TOKEN_RE = re.compile(
    r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[^\W_\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+",
    re.UNICODE,
)
_MATCH_SEPARATOR = r"[\W_]*"
_FTS_OPERATORS = frozenset({"AND", "OR", "NOT", "NEAR"})


class SearchError(Exception):
    def __init__(self, message: str, *, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _safe_token(token: str) -> str:
    return token.replace('"', '""')


def _query_token_groups(query: str) -> list[list[str]]:
    raw = (query or "").strip()
    if not raw:
        return []
    parts = re.split(r"\s+", raw) if re.search(r"\s", raw) else [raw]
    groups: list[list[str]] = []
    for part in parts:
        tokens = [token for token in _QUERY_TOKEN_RE.findall(part) if token not in _FTS_OPERATORS]
        if tokens:
            groups.append(tokens)
    return groups


def _query_match_patterns(query: str) -> list[re.Pattern[str]]:
    return [
        re.compile(_MATCH_SEPARATOR.join(re.escape(token) for token in group), re.IGNORECASE)
        for group in _query_token_groups(query)
    ]


def escape_fts_query(query: str) -> str:
    """Build a safe FTS5 MATCH expression from user text."""
    raw = (query or "").strip()
    groups = _query_token_groups(raw)
    if not groups:
        return ""
    return " ".join(f'"{" ".join(_safe_token(token) for token in group)}"' for group in groups)


def make_snippet(
    text: str,
    *,
    query: str = "",
    max_len: int = _SNIPPET_MAX,
    patterns: list[re.Pattern[str]] | None = None,
) -> str:
    body = (text or "").strip()
    if len(body) <= max_len:
        return body
    compiled = patterns if patterns is not None else _query_match_patterns(query)
    matches = [match.start() for pattern in compiled if (match := pattern.search(body))]
    if not matches:
        return body[: max_len - 1].rstrip() + "…"
    match_at = min(matches)
    start = max(0, match_at - max_len // 3)
    end = min(len(body), start + max_len)
    start = max(0, end - max_len)
    snippet = body[start:end].strip()
    return f"{'…' if start else ''}{snippet}{'…' if end < len(body) else ''}"


def _scoped_fts_expr(match_expr: str, scope: str) -> str:
    if scope == "notes":
        return f"{{title author summary}} : ({match_expr})"
    if scope == "subs":
        return f"transcript : ({match_expr})"
    return match_expr


def _contains(haystack: str | None, needle: str) -> bool:
    if not haystack:
        return False
    return needle.casefold() in haystack.casefold()


def _matches_any_pattern(text: str, patterns: list[re.Pattern[str]]) -> bool:
    if not text or not patterns:
        return False
    return all(pattern.search(text) is not None for pattern in patterns)


def _summary_file_exists(summary_path: str | None) -> bool:
    if not summary_path:
        return False
    path = summary_storage.resolve_stored_path(summary_path)
    try:
        return path.is_file()
    except OSError:
        return False


def _read_summary_markdown(summary_path: str | None) -> str | None:
    if not summary_path:
        return None
    path = summary_storage.resolve_stored_path(summary_path)
    try:
        if not path.is_file():
            return None
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def _build_hits(
    *,
    query: str,
    scope: str,
    markdown: str,
    transcript_json: Any,
    patterns: list[re.Pattern[str]] | None = None,
) -> list[dict[str, Any]]:
    compiled = patterns if patterns is not None else _query_match_patterns(query)
    hits: list[dict[str, Any]] = []

    if scope in {"all", "notes"} and markdown and _matches_any_pattern(markdown, compiled):
        hits.append(
            {
                "kind": "note",
                "snippet": make_snippet(markdown, query=query, patterns=compiled),
            }
        )

    if scope in {"all", "subs"}:
        cues = cues_from_transcript_json(transcript_json)
        sub_hits: list[dict[str, Any]] = []
        for cue in cues:
            text = cue["text"]
            if _matches_any_pattern(text, compiled) or _contains(text, query):
                sub_hits.append(
                    {
                        "kind": "sub",
                        "snippet": make_snippet(text, query=query, patterns=compiled),
                        "start_sec": cue["start"],
                        "end_sec": cue["end"],
                    }
                )
                if len(sub_hits) >= _MAX_SUB_HITS:
                    break
        if not sub_hits and cues:
            # Multi-word query may span adjacent cues.
            joined = " ".join(cue["text"] for cue in cues)
            if _matches_any_pattern(joined, compiled):
                first_start = None
                for cue in cues:
                    if any(p.search(cue["text"]) for p in compiled):
                        first_start = cue["start"]
                        break
                sub_hits.append(
                    {
                        "kind": "sub",
                        "snippet": make_snippet(joined, query=query, patterns=compiled),
                        "start_sec": first_start,
                    }
                )
        hits.extend(sub_hits)

    return hits


def search_library(
    *,
    q: str,
    scope: str = "all",
    cursor: str | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    query = (q or "").strip()
    if not query:
        raise SearchError("q 不能为空", status_code=400)
    scope_key = (scope or "all").strip() or "all"
    if scope_key not in SCOPES:
        raise SearchError("scope 必须是 all、notes 或 subs", status_code=400)
    page_size = _DEFAULT_LIMIT if limit is None else max(1, min(int(limit), _MAX_LIMIT))

    try:
        cursor_payload = decode_cursor(cursor)
    except CursorError as exc:
        raise SearchError("cursor 无效", status_code=400) from exc

    cursor_at: int | None = None
    cursor_id: str | None = None
    if cursor_payload is not None:
        try:
            cursor_at = int(cursor_payload["at"])
            cursor_id = str(cursor_payload["id"])
        except (KeyError, TypeError, ValueError) as exc:
            raise SearchError("cursor 无效", status_code=400) from exc

    matched_ids: set[str] = set()
    match_expr = escape_fts_query(query)
    if match_expr:
        scoped_expr = _scoped_fts_expr(match_expr, scope_key)
        try:
            with connect() as connection:
                fts_rows = connection.execute(
                    """
                    SELECT f.job_id
                    FROM job_search_fts f
                    JOIN jobs j ON j.id = f.job_id
                    WHERE job_search_fts MATCH ?
                      AND j.status = ?
                      AND IFNULL(j.summary_path, '') != ''
                    """,
                    (scoped_expr, JobStatus.COMPLETED.value),
                ).fetchall()
            matched_ids.update(row["job_id"] for row in fts_rows)
        except Exception:
            pass

    if scope_key != "subs":
        pattern = like_contains(query)
        with connect() as connection:
            meta_rows = connection.execute(
                """
                SELECT j.id
                FROM jobs j
                WHERE j.status = ?
                  AND IFNULL(j.summary_path, '') != ''
                  AND (
                    IFNULL(j.title, '') LIKE ? ESCAPE '\\'
                    OR IFNULL(j.author, '') LIKE ? ESCAPE '\\'
                    OR IFNULL(j.bvid, '') LIKE ? ESCAPE '\\'
                    OR IFNULL(j.source_id, '') LIKE ? ESCAPE '\\'
                    OR IFNULL(j.tags_json, '') LIKE ? ESCAPE '\\'
                  )
                """,
                (JobStatus.COMPLETED.value, pattern, pattern, pattern, pattern, pattern),
            ).fetchall()
        matched_ids.update(row["id"] for row in meta_rows)

    if not matched_ids:
        return {
            "ok": True,
            "query": query,
            "scope": scope_key,
            "next_cursor": None,
            "has_more": False,
            "groups": [],
        }

    # 两阶段拉取：先只取轻量排序键，完成排序与游标过滤后再按页批量拉取详情与 transcript_json，
    # 避免命中上百篇时把所有大字幕 JSON 一次性读入内存。
    candidate_rows: list[Any] = []
    id_list = list(matched_ids)
    with connect() as connection:
        for offset in range(0, len(id_list), 500):
            batch = id_list[offset : offset + 500]
            placeholders = ",".join("?" for _ in batch)
            candidate_rows.extend(
                connection.execute(
                    f"""
                    SELECT id, updated_at
                    FROM jobs
                    WHERE id IN ({placeholders})
                      AND status = ?
                      AND IFNULL(summary_path, '') != ''
                    """,
                    [*batch, JobStatus.COMPLETED.value],
                ).fetchall()
            )

    # Order by updated_at DESC, id DESC
    candidate_rows.sort(key=lambda r: (r["updated_at"] or 0, r["id"]), reverse=True)

    if cursor_at is not None and cursor_id is not None:
        candidate_rows = [
            row
            for row in candidate_rows
            if (row["updated_at"] or 0) < cursor_at
            or ((row["updated_at"] or 0) == cursor_at and row["id"] < cursor_id)
        ]

    compiled_patterns = _query_match_patterns(query)
    need_transcript = scope_key in {"all", "subs"}
    transcript_col = "transcript_json" if need_transcript else "NULL AS transcript_json"
    batch_size = max(page_size + 1, page_size * 2)
    groups: list[dict[str, Any]] = []

    for start in range(0, len(candidate_rows), batch_size):
        slice_ids = [row["id"] for row in candidate_rows[start : start + batch_size]]
        if not slice_ids:
            break
        placeholders = ",".join("?" for _ in slice_ids)
        with connect() as connection:
            detail_rows = connection.execute(
                f"""
                SELECT
                  id, url, source_provider, source_id, source_part,
                  bvid, cid, mid, title, author, duration,
                  {transcript_col}, summary_path, tldr, tags_json,
                  created_at, updated_at, completed_at
                FROM jobs
                WHERE id IN ({placeholders})
                """,
                slice_ids,
            ).fetchall()
        row_by_id = {row["id"]: row for row in detail_rows}
        for job_id in slice_ids:
            row = row_by_id.get(job_id)
            if row is None:
                continue
            stored_tldr = row["tldr"]
            if scope_key == "subs" and stored_tldr is not None:
                if not _summary_file_exists(row["summary_path"]):
                    continue
                markdown = ""
                tldr_value: str | None = stored_tldr or None
            else:
                loaded_md = _read_summary_markdown(row["summary_path"])
                if loaded_md is None:
                    continue
                markdown = loaded_md
                tldr_value = (stored_tldr or None) if stored_tldr is not None else extract_tldr(markdown)
            tags = parse_tags(row["tags_json"])
            hits = _build_hits(
                query=query,
                scope=scope_key,
                markdown=markdown,
                transcript_json=row["transcript_json"],
                patterns=compiled_patterns,
            )
            saved_at = row["completed_at"] or row["created_at"]
            groups.append(
                {
                    "document_id": job_id,
                    "job_id": job_id,
                    "title": row["title"],
                    "author": row["author"],
                    "mid": row["mid"],
                    "provider": row["source_provider"] or "bilibili",
                    "source_id": row["source_id"],
                    "source_part": row["source_part"] or "",
                    "bvid": row["bvid"],
                    "cid": row["cid"],
                    "source_url": row["url"],
                    "duration": row["duration"],
                    "tags": tags,
                    "tldr": tldr_value,
                    "saved_at": saved_at,
                    "updated_at": row["updated_at"],
                    "match": {
                        "title": _contains(row["title"], query),
                        "author": _contains(row["author"], query),
                        "bvid": bvid_exact_match(query, row["bvid"]),
                        "source_id": bool(
                            (row["source_provider"] or "bilibili") != "bilibili"
                            and row["source_id"]
                            and query.casefold() == str(row["source_id"]).casefold()
                        ),
                        "tags": [t for t in tags if _contains(t, query)],
                    },
                    "hits": hits,
                }
            )
            if len(groups) > page_size:
                break
        if len(groups) > page_size:
            break

    has_more = len(groups) > page_size
    next_cursor = None
    if has_more:
        groups = groups[:page_size]
        last = groups[-1]
        next_cursor = encode_cursor({"at": last["updated_at"] or 0, "id": last["job_id"]})

    return {
        "ok": True,
        "query": query,
        "scope": scope_key,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "groups": groups,
    }
