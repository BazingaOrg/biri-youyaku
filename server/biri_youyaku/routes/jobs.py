import asyncio
import json
import logging
import re
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

import httpx

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator
from sse_starlette.sse import EventSourceResponse

from biri_youyaku.auth import require_token
from biri_youyaku.config import settings
from biri_youyaku.events import SubscriberClosed, event_bus
from biri_youyaku.jobs import repo
from biri_youyaku.jobs.batch import BatchItem, batch_manager
from biri_youyaku.jobs.cleanup import delete_job_files
from biri_youyaku.jobs.model import (
    Job,
    JobOptions,
    JobStatus,
    RETENTION_DELETE_JOB_STATUSES,
    TERMINAL_JOB_STATUSES,
    TERMINAL_JOB_STATUS_VALUES,
    video_meta_from_job,
)
from biri_youyaku.jobs.runner import (
    cancel_job,
    clear_job_state,
    resume_job,
    retry_job,
    start_job,
)
from biri_youyaku.library.index import delete_job_index
from biri_youyaku.sources.service import fetch_meta as fetch_source_meta
from biri_youyaku.modules.email.webhook import send as send_email
from biri_youyaku.llm_url import validate_llm_base_url
from biri_youyaku.rate_limit import limiter

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", dependencies=[Depends(require_token)])
creation_lock = asyncio.Lock()

_HTTP_URL_IN_TEXT = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
_URL_TRAILING_PUNCTUATION = ".,;:!?，。；：！？、）】》」』"


class JobOptionsPayload(BaseModel):
    task_type: Literal["summary"] | None = None
    language: str | None = None
    force_asr: bool | None = None
    summary_language: str | None = None
    email_enabled: bool | None = None
    email_subject_template: str | None = None
    llm_base_url: str | None = None
    llm_model: str | None = None
    llm_api_key: str | None = None
    prompt_template: str | None = None


class CreateJobPayload(BaseModel):
    url: str
    options: JobOptionsPayload = Field(default_factory=JobOptionsPayload)
    dedupe: bool = True

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        match = _HTTP_URL_IN_TEXT.search(value)
        if match is not None:
            value = match.group(0).rstrip(_URL_TRAILING_PUNCTUATION)
        parsed = urlparse(value)
        if parsed.scheme not in ("http", "https"):
            raise ValueError("仅支持 http/https 链接")
        allowed = settings.job_url_allowed_host_list
        if allowed:  # empty list → allow any (local dev only)
            host = (parsed.hostname or "").lower()
            if not any(host == suffix or host.endswith("." + suffix) for suffix in allowed):
                raise ValueError(
                    f"不允许的链接域名（{host}）。仅支持：{', '.join(allowed)}。"
                    "自建部署可将 JOB_URL_ALLOWED_HOSTS 设为空。"
                )
        return value


class RetryJobPayload(BaseModel):
    options: JobOptionsPayload = Field(default_factory=JobOptionsPayload)


class ResummarizeJobPayload(BaseModel):
    options: JobOptionsPayload = Field(default_factory=JobOptionsPayload)


class BatchVideoItemPayload(BaseModel):
    url: str
    bvid: str | None = Field(default=None, max_length=32)
    title: str | None = Field(default=None, max_length=300)
    duration: float | None = Field(default=None, ge=0)

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        return CreateJobPayload.validate_url(value)


class CreateBatchPayload(BaseModel):
    items: list[BatchVideoItemPayload] = Field(..., min_length=1, max_length=100)
    label: str = Field(default="", max_length=120)
    mid: int | None = None
    email_enabled: bool = False
    pause_on_rate_limit: bool = True


def _has_audio(job: Job) -> bool:
    if job.audio_path is None:
        return False
    return Path(job.audio_path).is_file()


def serialize_job(job: Job, *, lite: bool = False, read_id: str | None = None) -> dict:
    """把 Job 序列化成 API 响应。

    lite=True 给列表页用：不读 summary 磁盘文件、不带 transcript/chapters/stage_timings
    全文。详情页一条记录无所谓，但列表几百条都走 read_summary() 读盘 = 几百次磁盘读 +
    几兆 JSON。lite 投影下这些大字段已是 None，总结只用 summary_available 布尔标记替代。
    """
    payload = {
        "id": job.id,
        "url": job.url,
        "provider": job.source_provider,
        "source_id": job.source_id,
        "source_part": job.source_part,
        "bvid": job.bvid,
        "cid": job.cid,
        "mid": job.mid,
        "title": job.title,
        "author": job.author,
        "duration": job.duration,
        "status": job.status.value,
        "read_id": read_id,
        "error_stage": job.error_stage,
        "error_message": job.error_message,
        "error_code": job.error_code,
        "subtitle_source": job.subtitle_source,
        "subtitle_language": job.subtitle_language,
        "chapters": [] if lite else (job.chapters or []),
        "transcript": [] if lite else (job.transcript or []),
        "created_at": job.created_at,
        "updated_at": job.updated_at,
        "completed_at": job.completed_at,
        "stream_finished_at": job.stream_finished_at,
        "token_usage": job.token_usage,
        "stage_timings": [] if lite else (job.stage_timings or []),
        "summary": None if lite else repo.read_summary(job),
        "options": job.options.as_dict(),
        "option_overrides": job.option_overrides or {},
        "audio_available": job.audio_path is not None if lite else _has_audio(job),
        "email_error": job.email_error,
        "tags": job.tags or [],
    }
    if not lite:
        payload["document_id"] = (
            read_id
            if read_id is not None
            else (
                job.id
                if job.status == JobStatus.COMPLETED
                and job.options.task_type == "summary"
                and repo.summary_file_exists(job)
                else None
            )
        )
    if lite:
        payload["summary_available"] = job.summary_path is not None
        if job.transcript is not None:
            payload["transcript_available"] = bool(job.transcript)
    return payload


def _extract_option_overrides(options: JobOptionsPayload | None) -> tuple[dict, str | None]:
    option_overrides = (options or JobOptionsPayload()).model_dump(exclude_unset=True)
    llm_api_key = option_overrides.pop("llm_api_key", None)
    return option_overrides, llm_api_key


def _job_options_from_overrides(option_overrides: dict) -> JobOptions:
    options = JobOptions.from_overrides(option_overrides, settings)
    validate_llm_base_url(options.llm_base_url)
    return options


def _ensure_email_ready() -> None:
    webhook_url = (settings.email_webhook_url or "").strip()
    webhook_token = (settings.email_webhook_token or "").strip()
    effective_recipient = (settings.email_default_recipient or "").strip()
    if webhook_url and webhook_token and effective_recipient:
        return
    raise HTTPException(
        status_code=400,
        detail=(
            "邮件已启用但未配置：请在 .env 设置 EMAIL_WEBHOOK_URL、EMAIL_WEBHOOK_TOKEN 与 "
            "EMAIL_DEFAULT_RECIPIENT，或本次请求里把 email_enabled 设为 false。"
        ),
    )


def _ensure_inflight_capacity() -> None:
    # 容量保护：单 IP 限流挡不住多 IP 协同灌任务；这里看全局在飞总数兜底。
    # 注意这是「近似/软上限」——count 与下面的 create_job 不在同一事务里，并发请求
    # 可能都通过检查再各自 insert，短暂越过 max_inflight_jobs。单用户场景下足够；要硬
    # 上限需把 SELECT COUNT + INSERT 收进一个 BEGIN IMMEDIATE 事务。
    inflight = repo.count_jobs_excluding_status(TERMINAL_JOB_STATUSES)
    if inflight >= settings.max_inflight_jobs:
        raise HTTPException(
            status_code=503,
            detail=f"服务器忙不过来（在飞任务 {inflight}/{settings.max_inflight_jobs}），请稍后重试",
        )


def reused_job_response(job: Job) -> dict:
    return {
        "ok": True,
        "job_id": job.id,
        "deduped": True,
        "status": job.status.value,
        "read_id": repo.readable_job_ids([job]).get(job.id),
    }


@router.post("/jobs")
@limiter.limit("10/minute")
async def create_job(request: Request, payload: CreateJobPayload) -> dict:
    _ensure_inflight_capacity()
    option_overrides, llm_api_key = _extract_option_overrides(payload.options)
    options = _job_options_from_overrides(option_overrides)
    if options.email_enabled:
        _ensure_email_ready()
    try:
        media = await asyncio.wait_for(fetch_source_meta(payload.url), timeout=35)
    except (ValueError, RuntimeError, TimeoutError, httpx.HTTPError):
        raise HTTPException(400, "无法获取内容，请检查链接或稍后重试") from None
    if media.duration > settings.max_video_duration_seconds:
        raise HTTPException(400, "内容时长超过服务器上限")
    source_id = media.source_id or media.bvid
    part = str(media.cid) if media.provider == "bilibili" and media.cid is not None else media.source_part or ""
    if not source_id or (media.provider == "bilibili" and media.cid is None):
        raise HTTPException(400, "无法确认内容身份")
    async with creation_lock:
        if payload.dedupe:
            existing = repo.find_reusable_source(media.provider, source_id, part, task_type=options.task_type)
            if existing is not None:
                return reused_job_response(existing)
        _ensure_inflight_capacity()
        job = repo.create_job(media.url, options, option_overrides=option_overrides)
        repo.set_source(job.id, media.provider, source_id, part)
        repo.update_meta(job.id, bvid=media.bvid or None, cid=media.cid, mid=media.mid, title=media.title, author=media.author, duration=media.duration)
        start_job(job.id, llm_api_key=llm_api_key)
    return {"ok": True, "job_id": job.id}


@router.post("/jobs/{job_id}/resummarize")
@limiter.limit("10/minute")
async def resummarize(
    request: Request, job_id: str, payload: ResummarizeJobPayload | None = None
) -> dict:
    source = repo.get_job(job_id)
    if source is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if not source.transcript:
        raise HTTPException(status_code=409, detail="该任务没有可复用的字幕，无法重新总结")

    _ensure_inflight_capacity()
    option_overrides, llm_api_key = _extract_option_overrides(payload.options if payload else None)
    options = _job_options_from_overrides(option_overrides)
    if options.email_enabled:
        _ensure_email_ready()
    job = repo.create_resummary_job(source, options, option_overrides=option_overrides)
    resume_job(job.id, llm_api_key=llm_api_key)
    return {"ok": True, "job_id": job.id}


@router.get("/jobs")
async def list_jobs(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    cursor: str | None = Query(default=None, max_length=200),
    query: str | None = Query(default=None, max_length=200),
    author: str | None = Query(default=None, max_length=200),
    tag: str | None = Query(default=None, max_length=100),
    active_only: bool = Query(default=False),
    terminal_only: bool = Query(default=False),
    status: JobStatus | None = None,
) -> dict:
    if (active_only and terminal_only) or (status is not None and (active_only or terminal_only)):
        raise HTTPException(status_code=422, detail="任务状态筛选条件不能同时使用")
    history_order = terminal_only or status in TERMINAL_JOB_STATUSES
    filters = {
        "query": query.strip() or None if query is not None else None,
        "author": author.strip() or None if author is not None else None,
        "tag": tag.strip() or None if tag is not None else None,
    }

    def _query_and_serialize() -> dict:
        jobs = repo.list_jobs(
            limit=limit,
            offset=offset,
            cursor=cursor,
            active_only=active_only,
            terminal_only=terminal_only,
            status=status,
            **filters,
        )
        if active_only or len(jobs) != limit:
            next_cursor = None
        elif history_order:
            next_cursor = repo.encode_history_cursor(jobs[-1], terminal_only=True)
        else:
            # Keep the original list endpoint contract for existing clients.
            next_cursor = jobs[-1].created_at
        read_ids = repo.readable_job_ids(jobs)
        return {
            "ok": True,
            "jobs": [serialize_job(job, lite=True, read_id=read_ids.get(job.id)) for job in jobs],
            "next_cursor": next_cursor,
        }

    try:
        return await asyncio.to_thread(_query_and_serialize)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="历史游标无效") from exc


@router.post("/jobs/batches")
@limiter.limit("6/minute")
async def create_batch(request: Request, payload: CreateBatchPayload) -> dict:
    option_overrides = {"task_type": "summary", "email_enabled": payload.email_enabled}
    options = _job_options_from_overrides(option_overrides)
    if options.email_enabled:
        _ensure_email_ready()
    batch_items = [
        BatchItem(
            url=item.url,
            bvid=(item.bvid or "").strip() or None,
            title=(item.title or "").strip() or None,
            duration=item.duration,
        )
        for item in payload.items
    ]
    run = batch_manager.create_batch(
        batch_items,
        label=payload.label,
        mid=payload.mid,
        options=options,
        option_overrides=option_overrides,
        pause_on_rate_limit=payload.pause_on_rate_limit,
    )
    return {"ok": True, "batch": run.to_dict()}


@router.get("/jobs/batches")
def list_batches(mid: int | None = Query(default=None)) -> dict:
    return {"ok": True, "batches": batch_manager.list_batches(mid=mid)}


@router.post("/jobs/batches/{batch_id}/pause")
async def pause_batch(batch_id: str) -> dict:
    run = batch_manager.pause_batch(batch_id)
    if run is None:
        raise HTTPException(status_code=404, detail="批量任务不存在")
    return {"ok": True, "batch": run.to_dict()}


@router.post("/jobs/batches/{batch_id}/resume")
async def resume_batch(batch_id: str) -> dict:
    run = batch_manager.resume_batch(batch_id)
    if run is None:
        raise HTTPException(status_code=404, detail="批量任务不存在")
    return {"ok": True, "batch": run.to_dict()}


@router.post("/jobs/batches/{batch_id}/cancel")
async def cancel_batch(batch_id: str) -> dict:
    run = batch_manager.cancel_batch(batch_id)
    if run is None:
        raise HTTPException(status_code=404, detail="批量任务不存在")
    return {"ok": True, "batch": run.to_dict()}


@router.get("/jobs/{job_id}")
async def get_job(job_id: str, lite: bool = Query(default=False)) -> dict:
    def _load() -> dict | None:
        job = repo.get_job(job_id)
        if job is None:
            return None
        return {
            "ok": True,
            "job": serialize_job(job, lite=lite, read_id=repo.readable_job_ids([job]).get(job.id)),
        }

    payload = await asyncio.to_thread(_load)
    if payload is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return payload


@router.get("/jobs/{job_id}/stream")
async def stream_job(job_id: str):
    if await asyncio.to_thread(repo.get_job, job_id) is None:
        raise HTTPException(status_code=404, detail="Job not found")

    def _load_snapshot() -> tuple[Job | None, str | None]:
        job = repo.get_job(job_id)
        if job is None:
            return None, None
        summary = repo.read_summary(job) if job.summary_path else None
        payload = json.dumps(
            {
                "status": job.status.value,
                "summary": summary,
                "stage": job.error_stage,
                "message": job.error_message,
                "error_code": job.error_code,
                "email_error": job.email_error,
            },
            ensure_ascii=False,
        )
        return job, payload

    async def generator():
        # 关键时序：必须先 subscribe，再读 snapshot。
        # 反过来（先读 snapshot 再 subscribe）会留出一个窗口：snapshot 是非终态，
        # 但在 subscribe 之前任务已经完成、事件也已经 publish 了——订阅者收不到
        # 任何后续事件，前端会永远停在中间态。
        async with event_bus.subscribe(job_id) as subscriber:
            job, snapshot_payload = await asyncio.to_thread(_load_snapshot)
            if job is None or snapshot_payload is None:
                # 极端情况：从外层 get_job 到这里之间任务被删了。直接结束流。
                logger.info("stream_job: job %s vanished after handler entry", job_id)
                return
            yield {"event": "status", "data": snapshot_payload}
            # snapshot 已是终态：发完直接结束，不进 while loop 浪费连接。
            if job.status in TERMINAL_JOB_STATUSES:
                return

            while True:
                try:
                    # Timeout must be longer than the server ping interval (25 s)
                    # so the keepalive always arrives before the client gives up.
                    message = await asyncio.wait_for(subscriber.pop(), timeout=30)
                except asyncio.TimeoutError:
                    yield {"comment": "keepalive"}
                    continue
                except SubscriberClosed:
                    return
                yield {
                    "event": message["event"],
                    "data": json.dumps(message["data"], ensure_ascii=False),
                }
                if (
                    message["event"] == "status"
                    and message["data"].get("status") in TERMINAL_JOB_STATUS_VALUES
                ):
                    return

    return EventSourceResponse(generator(), ping=25)


@router.post("/jobs/{job_id}/cancel")
async def cancel(job_id: str) -> dict:
    job = repo.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    # 标记取消 + 取消在跑的 task（现在 transcript→总结 是同一条连续 task，所以
    # 即便处于 TRANSCRIPT_READY 也通常有 task 在跑）。
    # idle CAS 由 runner 完成；只有它实际完成了终态切换才在此发布一次 SSE。
    if cancel_job(job_id):
        clear_job_state(job_id)
        await event_bus.publish(job_id, "status", {"status": JobStatus.CANCELED.value})
    return {"ok": True}


@router.post("/jobs/{job_id}/retry")
@limiter.limit("30/minute")
async def retry(request: Request, job_id: str, payload: RetryJobPayload | None = None) -> dict:
    job = repo.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.status != JobStatus.FAILED:
        raise HTTPException(status_code=409, detail=f"任务当前状态 {job.status.value}，无法 retry")
    option_overrides, llm_api_key = _extract_option_overrides(payload.options if payload else None)
    if option_overrides:
        options = _job_options_from_overrides(option_overrides)
        repo.update_options(job_id, options, option_overrides=option_overrides)
    try:
        retry_job(job_id, llm_api_key=llm_api_key)
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {"ok": True}


@router.delete("/jobs/{job_id}")
async def delete(job_id: str) -> dict:
    job = repo.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.status not in RETENTION_DELETE_JOB_STATUSES:
        raise HTTPException(status_code=409, detail="任务进行中，请先取消再删除")

    delete_job_index(job_id)
    await asyncio.to_thread(delete_job_files, job)

    deleted = repo.delete_job(job_id)
    if deleted == 0:
        raise HTTPException(status_code=404, detail="Job not found")
    clear_job_state(job_id)
    return {"ok": True}


@router.post("/jobs/{job_id}/email")
@limiter.limit("10/minute")
async def resend_email(request: Request, job_id: str) -> dict:
    job = repo.get_job(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if not settings.email_enabled:
        raise HTTPException(status_code=409, detail="邮件功能已关闭")
    summary = repo.read_summary(job)
    if job.status != JobStatus.COMPLETED or not summary:
        raise HTTPException(
            status_code=409, detail="Only completed jobs with a summary can be emailed"
        )
    try:
        await send_email(video_meta_from_job(job), summary, job.options)
    except Exception as exc:
        # 重发失败：更新 email_error（别留旧消息），并把真实原因回给前端，而不是通用 500。
        message = str(exc) or "邮件发送失败"
        repo.set_email_error(job_id, message)
        await event_bus.publish(
            job_id, "status", {"status": JobStatus.COMPLETED.value, "email_error": message}
        )
        raise HTTPException(status_code=502, detail=message) from exc
    # 重发成功 → 把上次记下的 email_error 清掉
    repo.set_email_error(job_id, None)
    await event_bus.publish(
        job_id, "status", {"status": JobStatus.COMPLETED.value, "email_error": None}
    )
    return {"ok": True}
