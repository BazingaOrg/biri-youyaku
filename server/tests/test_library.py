"""Tests for lightweight library list, FTS5 search, reading, and deletion over jobs."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from biri_youyaku import db
from biri_youyaku.app import create_app
from biri_youyaku.jobs import repo as jobs_repo
from biri_youyaku.jobs.model import JobOptions, JobStatus
from biri_youyaku.library.index import backfill_missing_indexes, delete_job_index, index_job
from biri_youyaku.library.repo import delete_document, get_document_content, list_library
from biri_youyaku.library.search import escape_fts_query, make_snippet, search_library
from biri_youyaku.modules.storage import summary as summary_storage
from biri_youyaku.modules.transcript import TranscriptItem


def _make_completed_job(
    tmp_path: Path,
    *,
    bvid: str = "BV1xx411c7mD",
    cid: int = 1001,
    mid: int = 42,
    title: str = "Rust 所有权机制",
    author: str = "张三",
    tags: list[str] | None = None,
    summary_md: str = "> 核心观点：所有权保证内存安全。\n\n## 详细笔记\n借用检查器在编译期防止悬垂指针。",
    transcript: list[TranscriptItem] | None = None,
    completed_at: int | None = None,
    index: bool = True,
) -> str:
    job = jobs_repo.create_job(f"https://www.bilibili.com/video/{bvid}", JobOptions())
    jobs_repo.set_source(job.id, "bilibili", bvid, str(cid))
    jobs_repo.update_meta(
        job.id,
        bvid=bvid,
        cid=cid,
        mid=mid,
        title=title,
        author=author,
        duration=120.0,
    )
    if tags:
        jobs_repo.set_tags(job.id, tags)
    if transcript:
        jobs_repo.set_transcript(job.id, transcript)
    path = summary_storage.save(job.id, summary_md)
    jobs_repo.set_summary_path(job.id, path)
    jobs_repo.update_status(job.id, JobStatus.COMPLETED)
    if completed_at is not None:
        with db.connect() as conn:
            conn.execute(
                "UPDATE jobs SET completed_at = ?, updated_at = ? WHERE id = ?",
                (completed_at, completed_at, job.id),
            )
    if index:
        assert index_job(job.id) is True
    return job.id


def test_list_library_filters_and_pagination(tmp_path):
    db.init_db()
    j1 = _make_completed_job(
        tmp_path,
        bvid="BV1",
        cid=1,
        mid=10,
        title="第一篇",
        author="Alice",
        tags=["技术", "AI"],
        completed_at=1000,
    )
    j2 = _make_completed_job(
        tmp_path,
        bvid="BV2",
        cid=2,
        mid=20,
        title="第二篇",
        author="Bob",
        tags=["商业"],
        completed_at=2000,
    )
    j3 = _make_completed_job(
        tmp_path,
        bvid="BV3",
        cid=3,
        mid=10,
        title="第三篇",
        author="Alice",
        tags=["技术"],
        completed_at=3000,
    )

    page1 = list_library(limit=2)
    assert [item["document_id"] for item in page1["items"]] == [j3, j2]
    assert page1["has_more"] is True
    assert page1["next_cursor"] is not None
    assert page1["total"] == 3
    assert page1["items"][0]["tldr"] == "核心观点：所有权保证内存安全。"

    page2 = list_library(cursor=page1["next_cursor"], limit=2)
    assert [item["document_id"] for item in page2["items"]] == [j1]
    assert page2["has_more"] is False
    assert page2["next_cursor"] is None

    # Filter by mid and by author name
    by_mid = list_library(up="10")
    assert [item["document_id"] for item in by_mid["items"]] == [j3, j1]
    by_author = list_library(up="Bob")
    assert [item["document_id"] for item in by_author["items"]] == [j2]

    # Filter by tag
    by_tag = list_library(tag="AI")
    assert [item["document_id"] for item in by_tag["items"]] == [j1]


def test_get_document_content_and_job_prefix(tmp_path):
    db.init_db()
    job_id = _make_completed_job(
        tmp_path,
        transcript=[
            TranscriptItem(start=1.5, end=4.0, text="大家好，今天讲所有权"),
            TranscriptItem(start=4.0, end=8.0, text="借用检查器非常严格"),
        ],
    )

    payload = get_document_content(job_id)
    assert payload is not None
    assert payload["document"]["document_id"] == job_id
    assert payload["document"]["job_id"] == job_id
    assert "借用检查器" in payload["markdown"]
    assert len(payload["cues"]) == 2
    assert payload["cues"][0]["start"] == 1.5
    assert payload["content_hash"]

    # Gracefully strips legacy job: prefix
    prefixed = get_document_content(f"job:{job_id}")
    assert prefixed is not None
    assert prefixed["document"]["document_id"] == job_id


def test_fts_index_search_scopes_and_deletion(tmp_path):
    db.init_db()
    j_note = _make_completed_job(
        tmp_path,
        bvid="BVnote",
        cid=1,
        title="内存安全专题",
        author="张三",
        summary_md="> 概述\n\n## 内容\nRust 借用检查器避免数据竞争。",
        transcript=[TranscriptItem(start=10.0, end=15.0, text="今天聊编译器前端")],
        completed_at=1000,
    )
    j_sub = _make_completed_job(
        tmp_path,
        bvid="BVsub",
        cid=2,
        title="日常杂谈",
        author="李四",
        summary_md="> 日常聊天记录\n\n## 总结\n聊了些生活琐事。",
        transcript=[TranscriptItem(start=42.5, end=48.0, text="其实 Rust 借用检查器很有意思")],
        completed_at=2000,
    )

    # scope=all finds both, ordered by updated_at DESC
    res_all = search_library(q="借用检查器", scope="all")
    assert [g["document_id"] for g in res_all["groups"]] == [j_sub, j_note]
    assert any(h["kind"] == "sub" and h["start_sec"] == 42.5 for h in res_all["groups"][0]["hits"])
    assert any(h["kind"] == "note" for h in res_all["groups"][1]["hits"])

    # scope=notes finds only summary/title/author match
    res_notes = search_library(q="借用检查器", scope="notes")
    assert [g["document_id"] for g in res_notes["groups"]] == [j_note]

    # scope=subs finds only transcript match
    res_subs = search_library(q="借用检查器", scope="subs")
    assert [g["document_id"] for g in res_subs["groups"]] == [j_sub]
    assert res_subs["groups"][0]["hits"][0]["start_sec"] == 42.5

    # Exact CJK phrase: 张三 matches, 三张 does not
    assert [g["document_id"] for g in search_library(q="张三", scope="notes")["groups"]] == [j_note]
    assert search_library(q="三张", scope="notes")["groups"] == []

    # Deleting index removes from FTS
    delete_job_index(j_sub)
    assert search_library(q="借用检查器", scope="subs")["groups"] == []

    # Backfill restores missing index
    assert backfill_missing_indexes(limit=10) == 1
    assert [g["document_id"] for g in search_library(q="借用检查器", scope="subs")["groups"]] == [j_sub]

    # Direct document delete removes job, FTS row, and disk file
    job_obj = jobs_repo.get_job(j_note)
    assert job_obj is not None and job_obj.summary_path is not None
    summary_file = summary_storage.resolve_stored_path(job_obj.summary_path)
    assert summary_file.is_file()

    assert delete_document(j_note) is True
    assert delete_document(j_note) is False
    assert jobs_repo.get_job(j_note) is None
    assert not summary_file.exists()
    assert search_library(q="借用检查器", scope="notes")["groups"] == []


def test_library_http_routes_etag_and_delete(monkeypatch, tmp_path):
    monkeypatch.setattr(db.settings, "api_token", "")
    db.init_db()
    job_id = _make_completed_job(tmp_path, title="HTTP 路由测试")

    app = create_app()
    client = TestClient(app)

    resp = client.get("/v1/library")
    assert resp.status_code == 200
    assert resp.json()["items"][0]["document_id"] == job_id

    search_resp = client.get("/v1/library/search", params={"q": "路由测试"})
    assert search_resp.status_code == 200
    assert search_resp.json()["groups"][0]["document_id"] == job_id

    content_resp = client.get(f"/v1/library/documents/{job_id}/content")
    assert content_resp.status_code == 200
    etag = content_resp.headers["etag"]
    assert content_resp.json()["document"]["document_id"] == job_id

    not_modified = client.get(
        f"/v1/library/documents/{job_id}/content",
        headers={"If-None-Match": etag},
    )
    assert not_modified.status_code == 304

    del_resp = client.delete(f"/v1/library/documents/{job_id}")
    assert del_resp.status_code == 200
    assert del_resp.json() == {"ok": True}

    assert client.get(f"/v1/library/documents/{job_id}/content").status_code == 404
    assert client.delete(f"/v1/library/documents/{job_id}").status_code == 404
    # Trash endpoint is removed
    assert client.get("/v1/library/trash").status_code == 404


def test_escape_fts_query_and_make_snippet():
    assert escape_fts_query("Rust教程") == '"Rust 教 程"'
    assert escape_fts_query("OR AND NOT") == ""
    assert "目标词" in make_snippet("前面" * 80 + "目标词" + "后面" * 80, query="目标词", max_len=40)


def test_list_library_backfills_and_reuses_persisted_tldr(tmp_path, monkeypatch):
    db.init_db()
    job_id = _make_completed_job(
        tmp_path,
        bvid="BVtldr",
        cid=1,
        summary_md="> 缓存的一句话定位\n\n## 00:00 内容\n细节",
    )
    # 首次 list_library 为历史空 tldr 懒回填
    first = list_library(limit=10)
    assert first["items"][0]["tldr"] == "缓存的一句话定位"
    with db.connect() as conn:
        stored = conn.execute("SELECT tldr FROM jobs WHERE id = ?", (job_id,)).fetchone()
    assert stored["tldr"] == "缓存的一句话定位"

    # 第二次 list_library 命中已存 tldr，不再读取磁盘 markdown 全文
    from biri_youyaku.library import repo as library_repo

    def fail_if_read(_path):
        raise AssertionError("should not read summary file when tldr is persisted")

    monkeypatch.setattr(library_repo, "_read_summary_markdown", fail_if_read)
    second = list_library(limit=10)
    assert second["items"][0]["document_id"] == job_id
    assert second["items"][0]["tldr"] == "缓存的一句话定位"


def test_search_library_paginates_before_reading_excess_rows(tmp_path):
    db.init_db()
    ids = []
    for idx in range(5):
        ids.append(
            _make_completed_job(
                tmp_path,
                bvid=f"BVpage{idx}",
                cid=idx + 1,
                title=f"性能优化第 {idx} 讲",
                summary_md=f"> 第 {idx} 讲概述\n\n## 00:00 要点\n性能优化实践",
                transcript=[TranscriptItem(start=float(idx + 1), end=float(idx + 2), text="性能优化实战")],
                completed_at=1000 + idx * 100,
            )
        )

    page1 = search_library(q="性能优化", scope="all", limit=2)
    assert [g["document_id"] for g in page1["groups"]] == [ids[4], ids[3]]
    assert page1["has_more"] is True
    assert page1["next_cursor"] is not None

    page2 = search_library(q="性能优化", scope="all", cursor=page1["next_cursor"], limit=2)
    assert [g["document_id"] for g in page2["groups"]] == [ids[2], ids[1]]
    assert page2["has_more"] is True

    page3 = search_library(q="性能优化", scope="all", cursor=page2["next_cursor"], limit=2)
    assert [g["document_id"] for g in page3["groups"]] == [ids[0]]
    assert page3["has_more"] is False
