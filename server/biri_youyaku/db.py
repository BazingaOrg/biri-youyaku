import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

from biri_youyaku.config import settings


SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  url             TEXT NOT NULL,
  source_provider TEXT NOT NULL DEFAULT 'bilibili',
  source_id       TEXT,
  source_part     TEXT NOT NULL DEFAULT '',
  input_path      TEXT,
  bvid            TEXT,
  cid             INTEGER,
  mid             INTEGER,
  title           TEXT,
  author          TEXT,
  duration        REAL,
  status          TEXT NOT NULL,
  error_stage     TEXT,
  error_message   TEXT,
  error_code      TEXT,
  audio_path      TEXT,
  subtitle_source TEXT,
  subtitle_language TEXT,
  chapters_json   TEXT,
  transcript_json TEXT,
  summary_path    TEXT,
  options_json    TEXT NOT NULL,
  effective_options_json TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  completed_at    INTEGER,
  stream_finished_at INTEGER,
  token_usage_json TEXT,
  stage_timings_json TEXT,
  email_error     TEXT,
  tags_json       TEXT,
  tldr            TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_bvid ON jobs(bvid) WHERE bvid IS NOT NULL;

-- 历史总结与字幕全文检索索引（单源真相在 jobs 表与磁盘摘要文件，可随时重建）。
CREATE VIRTUAL TABLE IF NOT EXISTS job_search_fts USING fts5(
  job_id UNINDEXED,
  title,
  author,
  summary,
  transcript,
  tokenize='unicode61'
);
"""

# 已废弃的旧列：去重改走 bvid 查询（不再用 content_hash），旧 SELECT * 兼容列也不再需要。
# 启动时尽力 DROP 掉；老版本 sqlite（<3.35）不支持 DROP COLUMN 就留着，反正没代码读它。
_LEGACY_COLUMNS = ("content_hash", "segments_json")
_LEGACY_INDEXES = ("idx_jobs_content_hash", "idx_jobs_bvid_cid")

_thread_local = threading.local()
_all_connections: set[sqlite3.Connection] = set()
_connections_lock = threading.Lock()


def connect() -> sqlite3.Connection:
    """Return a per-thread SQLite connection for the configured db_path."""
    db_path = Path(settings.db_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    connection: sqlite3.Connection | None = getattr(_thread_local, "connection", None)
    connection_path: Path | None = getattr(_thread_local, "connection_path", None)
    if connection is not None and connection_path != db_path:
        close_connection()
        connection = None
    if connection is None:
        connection = sqlite3.connect(db_path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=NORMAL")
        connection.execute("PRAGMA busy_timeout=5000")
        _thread_local.connection = connection
        _thread_local.connection_path = db_path
        with _connections_lock:
            _all_connections.add(connection)
    return connection


def close_connection() -> None:
    """Close and forget the current thread's SQLite connection (if any)."""
    connection: sqlite3.Connection | None = getattr(_thread_local, "connection", None)
    _thread_local.connection = None
    _thread_local.connection_path = None
    if connection is not None:
        with _connections_lock:
            _all_connections.discard(connection)
        try:
            connection.close()
        except sqlite3.Error:
            pass


def close_all_connections() -> None:
    """Close all tracked SQLite connections across threads (lifespan shutdown)."""
    _thread_local.connection = None
    _thread_local.connection_path = None
    with _connections_lock:
        connections = list(_all_connections)
        _all_connections.clear()
    for connection in connections:
        try:
            connection.close()
        except sqlite3.Error:
            pass


@contextmanager
def maintenance_connection() -> Iterator[sqlite3.Connection]:
    """为可能在线程中运行的维护操作创建并关闭独立连接。"""
    db_path = Path(settings.db_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(db_path)
    try:
        connection.execute("PRAGMA busy_timeout=5000")
        yield connection
        connection.commit()
    finally:
        connection.close()


def init_db() -> None:
    with connect() as connection:
        connection.executescript(SCHEMA)
        # 2026-08 减法：周总结功能已删除，老库清理孤儿表（代码不再读写）。
        connection.execute("DROP TABLE IF EXISTS weekly_summary_sources")
        connection.execute("DROP TABLE IF EXISTS weekly_summaries")
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(jobs)").fetchall()}
        migrations = {
            "subtitle_language": "ALTER TABLE jobs ADD COLUMN subtitle_language TEXT",
            "source_provider": (
                "ALTER TABLE jobs ADD COLUMN source_provider TEXT NOT NULL DEFAULT 'bilibili'"
            ),
            "source_id": "ALTER TABLE jobs ADD COLUMN source_id TEXT",
            "source_part": "ALTER TABLE jobs ADD COLUMN source_part TEXT NOT NULL DEFAULT ''",
            "input_path": "ALTER TABLE jobs ADD COLUMN input_path TEXT",
            "mid": "ALTER TABLE jobs ADD COLUMN mid INTEGER",
            "chapters_json": "ALTER TABLE jobs ADD COLUMN chapters_json TEXT",
            "transcript_json": "ALTER TABLE jobs ADD COLUMN transcript_json TEXT",
            "effective_options_json": "ALTER TABLE jobs ADD COLUMN effective_options_json TEXT",
            "error_code": "ALTER TABLE jobs ADD COLUMN error_code TEXT",
            "stream_finished_at": "ALTER TABLE jobs ADD COLUMN stream_finished_at INTEGER",
            "token_usage_json": "ALTER TABLE jobs ADD COLUMN token_usage_json TEXT",
            "stage_timings_json": "ALTER TABLE jobs ADD COLUMN stage_timings_json TEXT",
            "email_error": "ALTER TABLE jobs ADD COLUMN email_error TEXT",
            "tags_json": "ALTER TABLE jobs ADD COLUMN tags_json TEXT",
            "tldr": "ALTER TABLE jobs ADD COLUMN tldr TEXT",
        }
        for column, statement in migrations.items():
            if column not in columns:
                connection.execute(statement)
        # 新增索引放在列迁移之后，确保老库升级时目标列已存在。
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_jobs_library "
            "ON jobs(status, completed_at DESC, created_at DESC, id DESC)"
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_jobs_mid ON jobs(mid) WHERE mid IS NOT NULL"
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_jobs_source "
            "ON jobs(source_provider, source_id, source_part)"
        )
        connection.execute(
            """
            UPDATE jobs
            SET source_provider = 'bilibili'
            WHERE source_provider IS NULL OR source_provider = ''
            """
        )
        connection.execute(
            """
            UPDATE jobs
            SET source_id = bvid
            WHERE source_id IS NULL AND bvid IS NOT NULL AND bvid != ''
            """
        )
        connection.execute(
            """
            UPDATE jobs
            SET source_part = CAST(cid AS TEXT)
            WHERE (source_part IS NULL OR source_part = '') AND cid IS NOT NULL
            """
        )
        connection.execute(
            """
            UPDATE jobs
            SET effective_options_json = options_json
            WHERE effective_options_json IS NULL
            """
        )
        # 清掉废弃索引 + 列（尽力，DROP COLUMN 需 sqlite ≥3.35）。
        for index in _LEGACY_INDEXES:
            connection.execute(f"DROP INDEX IF EXISTS {index}")
        for column in _LEGACY_COLUMNS:
            if column in columns:
                try:
                    connection.execute(f"ALTER TABLE jobs DROP COLUMN {column}")
                except sqlite3.OperationalError:
                    pass  # 老 sqlite 不支持 DROP COLUMN，留着无害（没代码读它）
