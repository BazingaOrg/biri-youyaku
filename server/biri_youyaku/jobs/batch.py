"""轻量级批量总结调度器（串行节流 + B 站风控自动熔断暂停）。

设计意图：
- 避免前端并发循环打 POST /v1/jobs（会撞 10/min 限流、max_inflight_jobs 上限，且关掉页面就中断）；
- 服务端按固定间隔逐条推进，每条复用现有 Job 生命周期与持久化，已完成笔记不会因批次取消而丢失；
- 遇到 BILI_RATE_LIMITED（HTTP 412）时自动暂停剩余队列，防止把后续几十条视频连续刷成失败。
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import logging
import time
import uuid
from typing import Any

import httpx

from biri_youyaku.config import settings
from biri_youyaku.jobs import repo, runner
from biri_youyaku.jobs.model import JobOptions, JobStatus, TERMINAL_JOB_STATUSES
from biri_youyaku.sources.service import fetch_meta as fetch_source_meta

logger = logging.getLogger(__name__)

# 两条视频入队之间的基础冷却间隔，降低连续抓取/下载触发 B 站 412 的概率。
_BATCH_ITEM_INTERVAL_SECONDS = 4.0
_MAX_RETAINED_BATCHES = 20


@dataclass(frozen=True)
class BatchItem:
    url: str
    bvid: str | None = None
    title: str | None = None
    duration: float | None = None


@dataclass
class BatchRun:
    id: str
    label: str
    mid: int | None
    options: JobOptions
    option_overrides: dict[str, Any]
    pause_on_rate_limit: bool
    status: str  # RUNNING | PAUSED | COMPLETED | CANCELED
    created_at: int
    updated_at: int
    total: int
    skipped_count: int = 0
    completed_count: int = 0
    failed_count: int = 0
    canceled_count: int = 0
    pending: list[BatchItem] = field(default_factory=list)
    current_item: BatchItem | None = None
    current_job_id: str | None = None
    pause_reason: str | None = None
    job_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label,
            "mid": self.mid,
            "status": self.status,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "total": self.total,
            "skipped_count": self.skipped_count,
            "completed_count": self.completed_count,
            "failed_count": self.failed_count,
            "canceled_count": self.canceled_count,
            "queued_count": len(self.pending),
            "queued_bvids": [item.bvid for item in self.pending if item.bvid],
            "current_bvid": self.current_item.bvid if self.current_item else None,
            "current_title": self.current_item.title if self.current_item else None,
            "current_job_id": self.current_job_id,
            "pause_reason": self.pause_reason,
            "pause_on_rate_limit": self.pause_on_rate_limit,
        }


def _now_ms() -> int:
    return int(time.time() * 1000)


class BatchManager:
    def __init__(self) -> None:
        self._batches: dict[str, BatchRun] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._pause_requested: set[str] = set()
        self._cancel_requested: set[str] = set()
        self._stopping = False

    def prepare_startup(self) -> None:
        self._stopping = False

    def reset_for_tests(self) -> None:
        for task in list(self._tasks.values()):
            if not task.done():
                task.cancel()
        self._batches.clear()
        self._tasks.clear()
        self._pause_requested.clear()
        self._cancel_requested.clear()
        self._stopping = False

    async def shutdown(self) -> None:
        self._stopping = True
        tasks = [task for task in self._tasks.values() if not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()

    def list_batches(self, *, mid: int | None = None) -> list[dict[str, Any]]:
        runs = sorted(self._batches.values(), key=lambda b: b.created_at, reverse=True)
        if mid is not None:
            runs = [b for b in runs if b.mid == mid]
        return [b.to_dict() for b in runs]

    def get_batch(self, batch_id: str) -> BatchRun | None:
        return self._batches.get(batch_id)

    def create_batch(
        self,
        items: list[BatchItem],
        *,
        label: str = "",
        mid: int | None = None,
        options: JobOptions,
        option_overrides: dict[str, Any],
        pause_on_rate_limit: bool = True,
    ) -> BatchRun:
        # 1. 输入内部去重（按 bvid 优先，其次按 url）
        deduped: list[BatchItem] = []
        seen_keys: set[str] = set()
        for item in items:
            key = item.bvid or item.url
            if key in seen_keys:
                continue
            seen_keys.add(key)
            deduped.append(item)

        # 2. 预先过滤已在数据库里完成或正在运行中的视频（FAILED/CANCELED 允许重跑）
        bvids = [item.bvid for item in deduped if item.bvid]
        existing_status = repo.summary_status_for_bvids(bvids) if bvids else {}
        pending: list[BatchItem] = []
        skipped = 0
        for item in deduped:
            match = existing_status.get(item.bvid) if item.bvid else None
            status_val = match["status"] if match else None
            if status_val == JobStatus.COMPLETED.value or (
                status_val is not None
                and status_val not in {JobStatus.FAILED.value, JobStatus.CANCELED.value}
            ):
                skipped += 1
                continue
            pending.append(item)

        now = _now_ms()
        batch_id = str(uuid.uuid4())
        initial_status = "RUNNING" if pending else "COMPLETED"
        run = BatchRun(
            id=batch_id,
            label=label.strip() or "批量总结",
            mid=mid,
            options=options,
            option_overrides=dict(option_overrides),
            pause_on_rate_limit=pause_on_rate_limit,
            status=initial_status,
            created_at=now,
            updated_at=now,
            total=len(deduped),
            skipped_count=skipped,
            pending=pending,
        )
        self._batches[batch_id] = run
        self._trim_old_batches()
        if pending and not self._stopping:
            self._spawn(batch_id)
        return run

    def pause_batch(self, batch_id: str) -> BatchRun | None:
        run = self._batches.get(batch_id)
        if run is None:
            return None
        if run.status != "RUNNING":
            return run
        self._pause_requested.add(batch_id)
        run.status = "PAUSED"
        run.pause_reason = "已手动暂停，剩余任务暂不继续推进"
        run.updated_at = _now_ms()
        return run

    def resume_batch(self, batch_id: str) -> BatchRun | None:
        run = self._batches.get(batch_id)
        if run is None:
            return None
        if run.status != "PAUSED":
            return run
        if not run.pending:
            run.status = "COMPLETED"
            run.pause_reason = None
            run.updated_at = _now_ms()
            return run
        self._pause_requested.discard(batch_id)
        self._cancel_requested.discard(batch_id)
        run.status = "RUNNING"
        run.pause_reason = None
        run.updated_at = _now_ms()
        if not self._stopping and (
            batch_id not in self._tasks or self._tasks[batch_id].done()
        ):
            self._spawn(batch_id)
        return run

    def cancel_batch(self, batch_id: str) -> BatchRun | None:
        run = self._batches.get(batch_id)
        if run is None:
            return None
        if run.status in {"COMPLETED", "CANCELED"}:
            return run
        self._cancel_requested.add(batch_id)
        self._pause_requested.discard(batch_id)
        dropped = len(run.pending)
        run.pending.clear()
        run.canceled_count += dropped
        if run.current_job_id:
            runner.cancel_job(run.current_job_id)
        run.status = "CANCELED"
        run.pause_reason = None
        run.current_item = None
        run.current_job_id = None
        run.updated_at = _now_ms()
        task = self._tasks.get(batch_id)
        if task is not None and not task.done():
            task.cancel()
        return run

    def _trim_old_batches(self) -> None:
        if len(self._batches) <= _MAX_RETAINED_BATCHES:
            return
        terminal = sorted(
            (b for b in self._batches.values() if b.status in {"COMPLETED", "CANCELED"}),
            key=lambda b: b.updated_at,
        )
        while len(self._batches) > _MAX_RETAINED_BATCHES and terminal:
            oldest = terminal.pop(0)
            self._batches.pop(oldest.id, None)

    def _spawn(self, batch_id: str) -> None:
        task = asyncio.create_task(self._run_loop(batch_id))
        self._tasks[batch_id] = task

        def _cleanup(_: asyncio.Task[None]) -> None:
            if self._tasks.get(batch_id) is task:
                self._tasks.pop(batch_id, None)

        task.add_done_callback(_cleanup)

    async def _run_loop(self, batch_id: str) -> None:
        run = self._batches.get(batch_id)
        if run is None:
            return
        try:
            while run.pending:
                if self._stopping or batch_id in self._cancel_requested:
                    return
                if batch_id in self._pause_requested or run.status == "PAUSED":
                    return

                item = run.pending.pop(0)
                run.current_item = item
                run.current_job_id = None
                run.updated_at = _now_ms()

                should_pause = await self._process_item(run, item)
                run.current_item = None
                run.current_job_id = None
                run.updated_at = _now_ms()

                if batch_id in self._cancel_requested or run.status == "CANCELED":
                    return
                if should_pause:
                    self._pause_requested.add(batch_id)
                    run.status = "PAUSED"
                    run.updated_at = _now_ms()
                    return
                if batch_id in self._pause_requested or run.status == "PAUSED":
                    return
                if run.pending and _BATCH_ITEM_INTERVAL_SECONDS > 0:
                    await asyncio.sleep(_BATCH_ITEM_INTERVAL_SECONDS)

            if run.status == "RUNNING":
                run.status = "COMPLETED"
                run.updated_at = _now_ms()
        except asyncio.CancelledError:
            return
        except Exception:
            logger.exception("Batch %s loop crashed", batch_id)
            run.status = "PAUSED"
            run.pause_reason = "批量队列遇到异常，已自动暂停，可稍后点击继续"
            run.current_item = None
            run.current_job_id = None
            run.updated_at = _now_ms()

    async def _process_item(self, run: BatchRun, item: BatchItem) -> bool:
        """处理单个视频；返回 True 表示触发熔断应立即暂停批次。"""
        # 1. 拉取元信息前再次检查是否已存在可读笔记或活跃任务
        if item.bvid:
            match = repo.summary_status_for_bvids([item.bvid]).get(item.bvid)
            if match:
                status_val = match["status"]
                if status_val == JobStatus.COMPLETED.value:
                    run.skipped_count += 1
                    return False
                if status_val not in {JobStatus.FAILED.value, JobStatus.CANCELED.value}:
                    run.skipped_count += 1
                    return False

        try:
            media = await asyncio.wait_for(fetch_source_meta(item.url), timeout=35)
        except Exception as exc:
            logger.warning("Batch %s fetch_meta failed for %s: %s", run.id, item.url, exc)
            is_412 = (
                isinstance(exc, httpx.HTTPStatusError)
                and exc.response.status_code in (412, 429)
            ) or "412" in str(exc)
            if is_412 and run.pause_on_rate_limit:
                # 还没建任务就撞风控，放回队首等待冷却后继续
                run.pending.insert(0, item)
                run.pause_reason = "触发 B 站风控（HTTP 412），已自动暂停队列；请等待 10–30 分钟后点击继续"
                return True
            run.failed_count += 1
            return False

        if media.duration and media.duration > settings.max_video_duration_seconds:
            run.skipped_count += 1
            return False

        source_id = media.source_id or media.bvid
        part = (
            str(media.cid)
            if media.provider == "bilibili" and media.cid is not None
            else media.source_part or ""
        )
        if not source_id or (media.provider == "bilibili" and media.cid is None):
            run.failed_count += 1
            return False

        existing = repo.find_reusable_source(
            media.provider, source_id, part, task_type="summary"
        )
        if existing is not None:
            if existing.status == JobStatus.COMPLETED:
                run.skipped_count += 1
                return False
            job_id = existing.id
        else:
            job = repo.create_job(
                media.url, run.options, option_overrides=run.option_overrides
            )
            repo.set_source(job.id, media.provider, source_id, part)
            repo.update_meta(
                job.id,
                bvid=media.bvid or None,
                cid=media.cid,
                mid=media.mid,
                title=media.title,
                author=media.author,
                duration=media.duration,
            )
            job_id = job.id
            runner.start_job(job_id)

        run.current_job_id = job_id
        run.job_ids.append(job_id)
        final_status = await runner.await_job_completion(job_id)

        if final_status == JobStatus.COMPLETED:
            run.completed_count += 1
            return False
        if final_status == JobStatus.CANCELED:
            run.canceled_count += 1
            return False

        run.failed_count += 1
        failed_job = repo.get_job(job_id)
        if (
            run.pause_on_rate_limit
            and failed_job is not None
            and failed_job.error_code == "BILI_RATE_LIMITED"
        ):
            run.pause_reason = (
                "下载音频触发 B 站风控（HTTP 412），已自动暂停剩余任务；请等待 10–30 分钟后点击继续"
            )
            return True
        return False


batch_manager = BatchManager()
