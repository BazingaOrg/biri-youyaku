"""Library list, reading, and delete over jobs + summary files (single source of truth)."""

from __future__ import annotations

import hashlib
from typing import Any

from biri_youyaku.db import connect
from biri_youyaku.jobs import repo as jobs_repo
from biri_youyaku.jobs.cleanup import delete_job_files
from biri_youyaku.jobs.model import JobStatus, RETENTION_DELETE_JOB_STATUSES
from biri_youyaku.jobs.runner import clear_job_state
from biri_youyaku.library.index import delete_job_index
from biri_youyaku.library.util import (
    CursorError,
    cues_from_transcript_json,
    decode_cursor,
    encode_cursor,
    extract_tldr,
    parse_tags,
)
from biri_youyaku.modules.storage import summary as summary_storage

_DEFAULT_LIMIT = 20
_MAX_LIMIT = 50


class LibraryError(Exception):
    def __init__(self, message: str, *, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code
        self.message = message


def _clamp_limit(limit: int | None) -> int:
    if limit is None:
        return _DEFAULT_LIMIT
    return max(1, min(int(limit), _MAX_LIMIT))


def _normalize_document_id(document_id: str) -> str:
    raw = (document_id or "").strip()
    if raw.startswith("job:"):
        return raw[4:]
    return raw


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


def _tag_exists_sql(column: str) -> str:
    return (
        f"EXISTS (SELECT 1 FROM json_each(COALESCE({column}, '[]')) "
        "AS tag_item WHERE tag_item.value = ?)"
    )


def _up_filter(up: str | int | None) -> tuple[str | None, Any]:
    if up is None:
        return None, None
    raw = str(up).strip()
    if not raw:
        return None, None
    try:
        return "j.mid = ?", int(raw)
    except ValueError:
        return "TRIM(COALESCE(j.author, '')) = ?", raw


def list_library(
    *,
    cursor: str | None = None,
    up: str | int | None = None,
    tag: str | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    page_size = _clamp_limit(limit)
    up_clause, up_param = _up_filter(up)
    tag_value = tag.strip() if isinstance(tag, str) and tag.strip() else None

    try:
        cursor_payload = decode_cursor(cursor)
    except CursorError as exc:
        raise LibraryError("cursor 无效", status_code=400) from exc

    cursor_t: int | None = None
    cursor_i: str | None = None
    if cursor_payload is not None:
        try:
            cursor_t = int(cursor_payload["t"])
            cursor_i = str(cursor_payload["i"])
        except (KeyError, TypeError, ValueError) as exc:
            raise LibraryError("cursor 无效", status_code=400) from exc

    base_where = [
        "j.status = ?",
        "IFNULL(j.summary_path, '') != ''",
    ]
    base_params: list[Any] = [JobStatus.COMPLETED.value]
    if up_clause is not None:
        base_where.append(up_clause)
        base_params.append(up_param)
    if tag_value is not None:
        base_where.append(_tag_exists_sql("j.tags_json"))
        base_params.append(tag_value)

    page_where = list(base_where)
    page_params = list(base_params)
    if cursor_t is not None and cursor_i is not None:
        page_where.append(
            "(COALESCE(j.completed_at, j.created_at) < ? OR "
            "(COALESCE(j.completed_at, j.created_at) = ? AND j.id < ?))"
        )
        page_params.extend([cursor_t, cursor_t, cursor_i])

    # Fetch a small buffer in case a few rows have missing summary files on disk.
    fetch_limit = max(page_size + 1, page_size * 2)
    sql = f"""
        SELECT
          j.id AS job_id,
          j.title AS title,
          j.author AS author,
          j.mid AS mid,
          j.source_provider AS provider,
          j.source_id AS source_id,
          j.source_part AS source_part,
          j.url AS source_url,
          j.bvid AS bvid,
          j.cid AS cid,
          j.duration AS duration,
          j.tags_json AS tags_json,
          j.summary_path AS summary_path,
          j.tldr AS tldr,
          COALESCE(j.completed_at, j.created_at) AS saved_at,
          j.updated_at AS updated_at
        FROM jobs j
        WHERE {' AND '.join(page_where)}
        ORDER BY saved_at DESC, j.id DESC
        LIMIT ?
    """
    with connect() as connection:
        rows = connection.execute(sql, [*page_params, fetch_limit]).fetchall()
        total_row = connection.execute(
            f"SELECT COUNT(*) AS n FROM jobs j WHERE {' AND '.join(base_where)}",
            base_params,
        ).fetchone()

    items: list[dict[str, Any]] = []
    tldr_backfills: list[tuple[str, str]] = []
    for row in rows:
        stored_tldr = row["tldr"]
        if stored_tldr is not None:
            if not _summary_file_exists(row["summary_path"]):
                continue
            tldr_value: str | None = stored_tldr or None
        else:
            markdown = _read_summary_markdown(row["summary_path"])
            if markdown is None:
                continue
            tldr_value = extract_tldr(markdown)
            tldr_backfills.append((tldr_value or "", row["job_id"]))
        job_id = row["job_id"]
        items.append(
            {
                "document_id": job_id,
                "job_id": job_id,
                "title": row["title"],
                "author": row["author"],
                "mid": row["mid"],
                "provider": row["provider"] or "bilibili",
                "source_id": row["source_id"],
                "source_part": row["source_part"] or "",
                "source_url": row["source_url"],
                "bvid": row["bvid"],
                "cid": row["cid"],
                "duration": row["duration"],
                "tldr": tldr_value,
                "tags": parse_tags(row["tags_json"]),
                "saved_at": row["saved_at"],
                "updated_at": row["updated_at"],
            }
        )
        if len(items) > page_size:
            break

    if tldr_backfills:
        try:
            with connect() as connection:
                connection.executemany(
                    "UPDATE jobs SET tldr = ? WHERE id = ? AND tldr IS NULL",
                    tldr_backfills,
                )
        except Exception:
            pass

    has_more = len(items) > page_size
    next_cursor = None
    if has_more:
        items = items[:page_size]
        last = items[-1]
        next_cursor = encode_cursor({"t": last["saved_at"] or 0, "i": last["job_id"]})

    return {
        "ok": True,
        "items": items,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "total": int(total_row["n"] or 0),
    }


def get_document_content(document_id: str) -> dict[str, Any] | None:
    job_id = _normalize_document_id(document_id)
    if not job_id:
        return None
    with connect() as connection:
        row = connection.execute(
            """
            SELECT
              id, url, source_provider, source_id, source_part,
              bvid, cid, mid, title, author, duration, status,
              subtitle_source, subtitle_language, transcript_json,
              summary_path, tags_json, created_at, updated_at, completed_at
            FROM jobs
            WHERE id = ?
            """,
            (job_id,),
        ).fetchone()
    if row is None or row["status"] != JobStatus.COMPLETED.value:
        return None
    markdown = _read_summary_markdown(row["summary_path"])
    if markdown is None:
        return None

    cues = cues_from_transcript_json(row["transcript_json"])
    content_hash = hashlib.sha256(markdown.encode("utf-8")).hexdigest()[:16]
    saved_at = row["completed_at"] or row["created_at"]
    document = {
        "document_id": row["id"],
        "job_id": row["id"],
        "title": row["title"],
        "author": row["author"],
        "mid": row["mid"],
        "provider": row["source_provider"] or "bilibili",
        "source_id": row["source_id"],
        "source_part": row["source_part"] or "",
        "subtitle_source": row["subtitle_source"],
        "subtitle_language": row["subtitle_language"],
        "bvid": row["bvid"],
        "cid": row["cid"],
        "source_url": row["url"],
        "tags": parse_tags(row["tags_json"]),
        "tldr": extract_tldr(markdown),
        "duration": row["duration"],
        "saved_at": saved_at,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
    return {
        "ok": True,
        "document": document,
        "markdown": markdown,
        "cues": cues,
        "content_hash": content_hash,
    }


def delete_document(document_id: str) -> bool:
    job_id = _normalize_document_id(document_id)
    if not job_id:
        return False
    job = jobs_repo.get_job(job_id)
    if job is None:
        return False
    if job.status not in RETENTION_DELETE_JOB_STATUSES:
        raise LibraryError("任务进行中，请先取消再删除", status_code=409)
    delete_job_index(job.id)
    deleted = jobs_repo.delete_job(job.id)
    if deleted == 0:
        return False
    delete_job_files(job)
    clear_job_state(job.id)
    return True
