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
  tags_json       TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_bvid ON jobs(bvid) WHERE bvid IS NOT NULL;

-- 每次 LLM 请求的供应商用量。金额只存供应商确认的最小货币单位（micros），
-- 不从 token 数或静态价目表推算。
CREATE TABLE IF NOT EXISTS llm_usage_events (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at           INTEGER NOT NULL,
  job_id                TEXT,
  operation             TEXT NOT NULL,
  provider              TEXT NOT NULL,
  key_fingerprint       TEXT NOT NULL,
  requested_model       TEXT,
  settled_model         TEXT,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  total_tokens          INTEGER NOT NULL DEFAULT 0,
  cached_tokens         INTEGER NOT NULL DEFAULT 0,
  request_id            TEXT NOT NULL,
  provider_event_id     TEXT,
  actual_cost_micros    INTEGER,
  currency              TEXT,
  cost_status           TEXT NOT NULL,
  UNIQUE(provider, key_fingerprint, provider_event_id)
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_events_occurred ON llm_usage_events(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_events_job ON llm_usage_events(job_id);

CREATE TABLE IF NOT EXISTS provider_balance_snapshots (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  observed_at           INTEGER NOT NULL,
  provider              TEXT NOT NULL,
  key_fingerprint       TEXT NOT NULL,
  balance_micros        INTEGER NOT NULL,
  currency              TEXT NOT NULL,
  scope                 TEXT NOT NULL DEFAULT 'account_balance'
);
CREATE INDEX IF NOT EXISTS idx_provider_balance_snapshots_latest
  ON provider_balance_snapshots(provider, key_fingerprint, observed_at DESC);

-- 批量删除先提交数据库、再清理磁盘。失败的文件留在此处供后续维护任务重试，
-- 避免把“数据库已删除”误报为“文件已全部删除”。
CREATE TABLE IF NOT EXISTS pending_file_cleanup (
  path            TEXT PRIMARY KEY,
  job_id          TEXT NOT NULL,
  file_type       TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_file_cleanup_updated ON pending_file_cleanup(updated_at);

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
        }
        for column, statement in migrations.items():
            if column not in columns:
                connection.execute(statement)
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
        usage_columns = {
            row["name"]
            for row in connection.execute("PRAGMA table_info(llm_usage_events)").fetchall()
        }
        if "request_id" not in usage_columns:
            connection.execute("ALTER TABLE llm_usage_events ADD COLUMN request_id TEXT")
            connection.execute(
                "UPDATE llm_usage_events SET request_id = 'legacy-' || id WHERE request_id IS NULL"
            )
        connection.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_llm_usage_events_request_id ON llm_usage_events(request_id)"
        )
        balance_columns = {
            row["name"]
            for row in connection.execute(
                "PRAGMA table_info(provider_balance_snapshots)"
            ).fetchall()
        }
        if "scope" not in balance_columns:
            connection.execute(
                "ALTER TABLE provider_balance_snapshots ADD COLUMN scope TEXT NOT NULL DEFAULT 'account_balance'"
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
