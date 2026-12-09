from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from biri_youyaku.config import Settings
from biri_youyaku.sources.model import Chapter, MediaMeta


class JobStatus(StrEnum):
    PENDING = "PENDING"
    FETCHING_META = "FETCHING_META"
    DOWNLOADING_AUDIO = "DOWNLOADING_AUDIO"
    TRANSCRIBING = "TRANSCRIBING"
    TRANSCRIPT_READY = "TRANSCRIPT_READY"
    SUMMARIZING = "SUMMARIZING"
    EMAILING = "EMAILING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    CANCELED = "CANCELED"


TERMINAL_JOB_STATUSES = frozenset(
    {
        JobStatus.COMPLETED,
        JobStatus.FAILED,
        JobStatus.CANCELED,
    }
)
TERMINAL_JOB_STATUS_VALUES = frozenset(status.value for status in TERMINAL_JOB_STATUSES)

# TRANSCRIPT_READY is persisted as a boundary state: it is handled by a dedicated
# resume path on startup, but it is not a final user-visible outcome.
PAUSED_OR_TERMINAL_JOB_STATUSES = TERMINAL_JOB_STATUSES | frozenset({JobStatus.TRANSCRIPT_READY})

# Manual single-delete eligibility (routes/jobs.py) and auto audio-sweep candidates.
# Includes COMPLETED / TRANSCRIPT_READY so users can still delete finished work.
# Auto job-row purge does NOT use this set — see AUTO_JOB_DELETE_STATUSES.
RETENTION_DELETE_JOB_STATUSES = PAUSED_OR_TERMINAL_JOB_STATUSES

# A0 auto job-row purge: only terminal failures/cancels without durable content.
# COMPLETED and TRANSCRIPT_READY are never auto-deleted; jobs with summary_path
# are also kept (defensive check in cleanup.is_auto_job_purge_eligible).
AUTO_JOB_DELETE_STATUSES = frozenset({JobStatus.FAILED, JobStatus.CANCELED})


@dataclass(frozen=True)
class JobOptions:
    task_type: str = "summary"
    language: str = "auto"
    force_asr: bool = False
    summary_language: str = "中文简体"
    email_enabled: bool = True
    email_subject_template: str = "[Biri-Youyaku] {{title}}"
    llm_base_url: str = "https://api.deepseek.com/v1"
    llm_model: str = "deepseek-v4-flash"
    prompt_template: str | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "JobOptions":
        allowed = cls.__dataclass_fields__.keys()
        return cls(**{key: value for key, value in data.items() if key in allowed})

    @classmethod
    def from_settings(cls, settings: Settings) -> "JobOptions":
        return cls(
            task_type="summary",
            language=settings.asr_language_default,
            force_asr=False,
            summary_language=settings.summary_language,
            email_enabled=settings.email_enabled,
            email_subject_template=settings.email_subject_template,
            llm_base_url=settings.llm_base_url,
            llm_model=settings.llm_model,
            prompt_template=None,
        )

    @classmethod
    def from_overrides(cls, data: dict[str, Any], settings: Settings) -> "JobOptions":
        defaults = cls.from_settings(settings).as_dict()
        allowed = cls.__dataclass_fields__.keys()
        overrides = {
            key: value for key, value in data.items() if key in allowed and value is not None
        }
        if not settings.email_enabled:
            overrides["email_enabled"] = False
        return cls.from_dict({**defaults, **overrides})

    def as_dict(self) -> dict[str, Any]:
        return {
            "language": self.language,
            "task_type": self.task_type,
            "force_asr": self.force_asr,
            "summary_language": self.summary_language,
            "email_enabled": self.email_enabled,
            "email_subject_template": self.email_subject_template,
            "llm_base_url": self.llm_base_url,
            "llm_model": self.llm_model,
            "prompt_template": self.prompt_template,
        }


@dataclass(frozen=True)
class Job:
    id: str
    url: str
    status: JobStatus
    options: JobOptions
    created_at: int
    updated_at: int
    option_overrides: dict[str, Any] | None = None
    source_provider: str = "bilibili"
    source_id: str | None = None
    source_part: str = ""
    input_path: str | None = None
    bvid: str | None = None
    cid: int | None = None
    mid: int | None = None
    title: str | None = None
    author: str | None = None
    duration: float | None = None
    error_stage: str | None = None
    error_message: str | None = None
    error_code: str | None = None
    audio_path: str | None = None
    subtitle_source: str | None = None
    subtitle_language: str | None = None
    chapters: list[dict[str, Any]] | None = None
    transcript: list[dict[str, Any]] | None = None
    summary_path: str | None = None
    completed_at: int | None = None
    stream_finished_at: int | None = None
    token_usage: dict[str, Any] | None = None
    stage_timings: list[dict[str, Any]] | None = None
    email_error: str | None = None
    tags: list[str] | None = None


def _chapters_from_job(raw: list[dict[str, Any]] | None) -> list[Chapter] | None:
    if not raw:
        return None
    chapters: list[Chapter] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or "").strip()
        if not title:
            continue
        try:
            start = float(item.get("start", 0.0))
        except (TypeError, ValueError):
            continue
        end_raw = item.get("end")
        end: float | None = None
        if end_raw is not None:
            try:
                end = float(end_raw)
            except (TypeError, ValueError):
                end = None
        chapters.append(Chapter(start=start, end=end, title=title))
    return chapters or None


def video_meta_from_job(job: "Job") -> MediaMeta:
    return MediaMeta(
        url=job.url,
        bvid=job.bvid or "",
        cid=job.cid,
        title=job.title or job.bvid or job.id,
        author=job.author or "",
        duration=job.duration or 0,
        chapters=_chapters_from_job(job.chapters),
        provider=job.source_provider,
        source_id=job.source_id,
        source_part=job.source_part,
        subtitle_source=job.subtitle_source,
        subtitle_language=job.subtitle_language,
    )
