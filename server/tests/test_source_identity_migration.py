import sqlite3
import threading

from biri_youyaku import db


def test_jobs_source_identity_migration_backfills_bilibili_columns(monkeypatch, tmp_path):
    db_path = tmp_path / "legacy.db"
    monkeypatch.setattr(db.settings, "db_path", db_path)
    with sqlite3.connect(db_path) as connection:
        connection.executescript(
            """
            CREATE TABLE jobs (
              id TEXT PRIMARY KEY,
              url TEXT NOT NULL,
              bvid TEXT,
              cid INTEGER,
              title TEXT,
              author TEXT,
              duration REAL,
              status TEXT NOT NULL,
              error_stage TEXT,
              error_message TEXT,
              audio_path TEXT,
              subtitle_source TEXT,
              summary_path TEXT,
              options_json TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              completed_at INTEGER
            );
            INSERT INTO jobs (id, url, bvid, cid, status, options_json, created_at, updated_at)
            VALUES ('j-legacy', 'https://www.bilibili.com/video/BVlegacy', 'BVlegacy', 2468, 'COMPLETED', '{}', 100, 200);
            """
        )

    db.init_db()

    with db.connect() as connection:
        row = connection.execute(
            "SELECT source_provider, source_id, source_part FROM jobs WHERE id = 'j-legacy'"
        ).fetchone()

    assert row["source_provider"] == "bilibili"
    assert row["source_id"] == "BVlegacy"
    assert row["source_part"] == "2468"


def test_db_connect_returns_distinct_connections_per_thread(monkeypatch, tmp_path):
    db_path = tmp_path / "threaded.db"
    monkeypatch.setattr(db.settings, "db_path", db_path)
    db.init_db()

    main_conn = db.connect()
    thread_conns: list[sqlite3.Connection] = []

    def worker() -> None:
        conn = db.connect()
        assert conn.execute("SELECT 1").fetchone()[0] == 1
        thread_conns.append(conn)
        db.close_connection()

    t1 = threading.Thread(target=worker)
    t2 = threading.Thread(target=worker)
    t1.start()
    t2.start()
    t1.join(timeout=5)
    t2.join(timeout=5)

    assert len(thread_conns) == 2
    assert thread_conns[0] is not main_conn
    assert thread_conns[1] is not main_conn
    assert thread_conns[0] is not thread_conns[1]
