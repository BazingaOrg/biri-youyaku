"""Lightweight FTS5 index over completed jobs (single source of truth = jobs + summary files)."""

from __future__ import annotations

import logging
from collections.abc import Collection
from typing import Any

from biri_youyaku.db import connect
from biri_youyaku.jobs.model import JobStatus
from biri_youyaku.library.util import (
    cues_from_transcript_json,
    normalize_for_fts,
    transcript_text_from_cues,
)
from biri_youyaku.modules.storage import summary as summary_storage

logger = logging.getLogger(__name__)


def _read_summary_text(summary_path: str | None) -> str | None:
    if not summary_path:
        return None
    path = summary_storage.resolve_stored_path(summary_path)
    try:
        if not path.is_file():
            return None
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def index_job(job_id: str) -> bool:
    """Refresh FTS5 index row for one job. Returns True if indexed, False if removed/skipped."""
    with connect() as connection:
        row = connection.execute(
            """
            SELECT id, status, title, author, summary_path, transcript_json
            FROM jobs
            WHERE id = ?
            """,
            (job_id,),
        ).fetchone()
        connection.execute("DELETE FROM job_search_fts WHERE job_id = ?", (job_id,))
        if row is None or row["status"] != JobStatus.COMPLETED.value:
            return False
        summary_text = _read_summary_text(row["summary_path"])
        if not summary_text:
            return False
        cues = cues_from_transcript_json(row["transcript_json"])
        transcript_text = transcript_text_from_cues(cues)
        connection.execute(
            """
            INSERT INTO job_search_fts (job_id, title, author, summary, transcript)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                job_id,
                normalize_for_fts(row["title"]),
                normalize_for_fts(row["author"]),
                normalize_for_fts(summary_text),
                normalize_for_fts(transcript_text),
            ),
        )
        return True


def delete_job_index(job_id: str, *, connection: Any | None = None) -> None:
    if not job_id:
        return
    if connection is not None:
        connection.execute("DELETE FROM job_search_fts WHERE job_id = ?", (job_id,))
        return
    with connect() as conn:
        conn.execute("DELETE FROM job_search_fts WHERE job_id = ?", (job_id,))


def delete_job_indexes(job_ids: Collection[str], *, connection: Any | None = None) -> None:
    ids = [job_id for job_id in job_ids if job_id]
    if not ids:
        return

    def _run(conn: Any) -> None:
        for offset in range(0, len(ids), 500):
            batch = ids[offset : offset + 500]
            placeholders = ",".join("?" for _ in batch)
            conn.execute(f"DELETE FROM job_search_fts WHERE job_id IN ({placeholders})", batch)

    if connection is not None:
        _run(connection)
        return
    with connect() as conn:
        _run(conn)


def backfill_missing_indexes(limit: int = 200) -> int:
    """Index COMPLETED jobs that are missing from job_search_fts."""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT j.id
            FROM jobs j
            WHERE j.status = ?
              AND IFNULL(j.summary_path, '') != ''
              AND NOT EXISTS (
                SELECT 1 FROM job_search_fts f WHERE f.job_id = j.id
              )
            ORDER BY COALESCE(j.completed_at, j.created_at) DESC, j.id DESC
            LIMIT ?
            """,
            (JobStatus.COMPLETED.value, max(1, int(limit))),
        ).fetchall()
    indexed = 0
    for row in rows:
        try:
            if index_job(row["id"]):
                indexed += 1
        except Exception:
            logger.warning("Failed to backfill FTS index for job %s", row["id"], exc_info=True)
    return indexed
