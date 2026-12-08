import asyncio

import pytest
from fastapi import HTTPException

from biri_youyaku import db
from biri_youyaku.jobs import batch as batch_mod
from biri_youyaku.jobs import repo, runner
from biri_youyaku.jobs.model import JobOptions, JobStatus
from biri_youyaku.routes import jobs as jobs_route
from biri_youyaku.sources.model import MediaMeta


def _make_media(bvid: str) -> MediaMeta:
    return MediaMeta(
        url=f"https://www.bilibili.com/video/{bvid}",
        bvid=bvid,
        cid=1,
        title=f"视频 {bvid}",
        author="UP主",
        duration=120,
        provider="bilibili",
        source_id=bvid,
        source_part="1",
    )


@pytest.mark.asyncio
async def test_batch_skips_completed_and_runs_remaining_sequentially(monkeypatch, tmp_path):
    monkeypatch.setattr(db.settings, "db_path", tmp_path / "jobs.db")
    monkeypatch.setattr(batch_mod, "_BATCH_ITEM_INTERVAL_SECONDS", 0.0)
    db.init_db()
    runner._registry.reset_for_tests()
    batch_mod.batch_manager.reset_for_tests()

    # 预先构造一条已完成视频，批量入队时应自动跳过
    done_job = repo.create_job("https://www.bilibili.com/video/BV1DONE", JobOptions(email_enabled=False))
    repo.update_meta(done_job.id, bvid="BV1DONE", cid=1, title="已完成", author="UP", duration=60)
    repo.update_status(done_job.id, JobStatus.COMPLETED)

    started: list[str] = []

    async def fake_fetch_meta(url: str):
        bvid = url.rsplit("/", 1)[-1]
        return _make_media(bvid)

    def fake_start_job(job_id: str, *, llm_api_key=None):
        started.append(job_id)
        repo.update_status(job_id, JobStatus.COMPLETED)

    async def fake_await_completion(job_id: str) -> JobStatus:
        job = repo.get_job(job_id)
        return job.status if job else JobStatus.FAILED

    monkeypatch.setattr(batch_mod, "fetch_source_meta", fake_fetch_meta)
    monkeypatch.setattr(batch_mod.runner, "start_job", fake_start_job)
    monkeypatch.setattr(batch_mod.runner, "await_job_completion", fake_await_completion)

    response = await jobs_route.create_batch(
        None,
        jobs_route.CreateBatchPayload(
            label="测试UP",
            mid=42,
            items=[
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1DONE", bvid="BV1DONE"),
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1NEW1", bvid="BV1NEW1"),
                # 重复项应被去重
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1NEW1", bvid="BV1NEW1"),
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1NEW2", bvid="BV1NEW2"),
            ],
        ),
    )
    batch_id = response["batch"]["id"]
    task = batch_mod.batch_manager._tasks.get(batch_id)
    if task is not None:
        await task

    run = batch_mod.batch_manager.get_batch(batch_id)
    assert run is not None
    assert run.status == "COMPLETED"
    assert run.total == 3
    assert run.skipped_count == 1
    assert run.completed_count == 2
    assert run.failed_count == 0
    assert len(started) == 2


@pytest.mark.asyncio
async def test_batch_auto_pauses_on_bili_rate_limit_and_can_resume(monkeypatch, tmp_path):
    monkeypatch.setattr(db.settings, "db_path", tmp_path / "jobs.db")
    monkeypatch.setattr(batch_mod, "_BATCH_ITEM_INTERVAL_SECONDS", 0.0)
    db.init_db()
    runner._registry.reset_for_tests()
    batch_mod.batch_manager.reset_for_tests()

    calls = {"n": 0}

    async def fake_fetch_meta(url: str):
        bvid = url.rsplit("/", 1)[-1]
        return _make_media(bvid)

    def fake_start_job(job_id: str, *, llm_api_key=None):
        calls["n"] += 1
        if calls["n"] == 1:
            repo.set_error(job_id, "DOWNLOADING_AUDIO", "HTTP 412", "BILI_RATE_LIMITED")
            repo.update_status(job_id, JobStatus.FAILED)
        else:
            repo.update_status(job_id, JobStatus.COMPLETED)

    async def fake_await_completion(job_id: str) -> JobStatus:
        job = repo.get_job(job_id)
        return job.status if job else JobStatus.FAILED

    monkeypatch.setattr(batch_mod, "fetch_source_meta", fake_fetch_meta)
    monkeypatch.setattr(batch_mod.runner, "start_job", fake_start_job)
    monkeypatch.setattr(batch_mod.runner, "await_job_completion", fake_await_completion)

    response = await jobs_route.create_batch(
        None,
        jobs_route.CreateBatchPayload(
            label="风控熔断测试",
            mid=99,
            pause_on_rate_limit=True,
            items=[
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1A", bvid="BV1A"),
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1B", bvid="BV1B"),
            ],
        ),
    )
    batch_id = response["batch"]["id"]
    task = batch_mod.batch_manager._tasks.get(batch_id)
    if task is not None:
        await task

    paused = batch_mod.batch_manager.get_batch(batch_id)
    assert paused is not None
    assert paused.status == "PAUSED"
    assert paused.failed_count == 1
    assert len(paused.pending) == 1  # BV1B 未被刷成失败，保留在队列中
    assert paused.pause_reason and "412" in paused.pause_reason

    resumed_resp = await jobs_route.resume_batch(batch_id)
    assert resumed_resp["batch"]["status"] == "RUNNING"
    task2 = batch_mod.batch_manager._tasks.get(batch_id)
    if task2 is not None:
        await task2

    finished = batch_mod.batch_manager.get_batch(batch_id)
    assert finished is not None
    assert finished.status == "COMPLETED"
    assert finished.completed_count == 1
    assert finished.failed_count == 1
    assert len(finished.pending) == 0


@pytest.mark.asyncio
async def test_batch_cancel_drops_remaining_and_cancels_current_job(monkeypatch, tmp_path):
    monkeypatch.setattr(db.settings, "db_path", tmp_path / "jobs.db")
    monkeypatch.setattr(batch_mod, "_BATCH_ITEM_INTERVAL_SECONDS", 0.0)
    db.init_db()
    runner._registry.reset_for_tests()
    batch_mod.batch_manager.reset_for_tests()

    started_event = asyncio.Event()
    gate = asyncio.Event()
    canceled_ids: list[str] = []

    async def fake_fetch_meta(url: str):
        bvid = url.rsplit("/", 1)[-1]
        return _make_media(bvid)

    def fake_start_job(job_id: str, *, llm_api_key=None):
        started_event.set()

    async def fake_await_completion(job_id: str) -> JobStatus:
        await gate.wait()
        return JobStatus.CANCELED

    def fake_cancel_job(job_id: str) -> bool:
        canceled_ids.append(job_id)
        gate.set()
        return True

    monkeypatch.setattr(batch_mod, "fetch_source_meta", fake_fetch_meta)
    monkeypatch.setattr(batch_mod.runner, "start_job", fake_start_job)
    monkeypatch.setattr(batch_mod.runner, "await_job_completion", fake_await_completion)
    monkeypatch.setattr(batch_mod.runner, "cancel_job", fake_cancel_job)

    response = await jobs_route.create_batch(
        None,
        jobs_route.CreateBatchPayload(
            label="取消测试",
            items=[
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1X", bvid="BV1X"),
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1Y", bvid="BV1Y"),
                jobs_route.BatchVideoItemPayload(url="https://www.bilibili.com/video/BV1Z", bvid="BV1Z"),
            ],
        ),
    )
    batch_id = response["batch"]["id"]
    await started_event.wait()
    await asyncio.sleep(0)

    canceled = await jobs_route.cancel_batch(batch_id)
    assert canceled["batch"]["status"] == "CANCELED"
    assert canceled["batch"]["queued_count"] == 0
    assert canceled["batch"]["canceled_count"] == 2
    assert len(canceled_ids) == 1

    with pytest.raises(HTTPException) as exc:
        await jobs_route.cancel_batch("missing-batch-id")
    assert exc.value.status_code == 404
