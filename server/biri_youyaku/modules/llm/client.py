import asyncio
import json
import logging
import re
from collections.abc import Awaitable, Callable

from openai import AsyncOpenAI

from biri_youyaku.config import (
    LLM_CHUNK_TOKEN_THRESHOLD,
    LLM_MAX_RETRIES,
    LLM_SEGMENT_CONCURRENCY,
    LLM_TEMPERATURE,
    LLM_TIMEOUT_SECONDS,
    settings,
)
from biri_youyaku.jobs.model import JobOptions
from biri_youyaku.modules._http import openai_client
from biri_youyaku.sources.model import Chapter, MediaMeta as VideoMeta
from biri_youyaku.modules.transcript import TranscriptItem
from biri_youyaku.modules.asr.formatter import format_timestamp, transcript_to_text
from biri_youyaku.modules.llm.prompts import (
    SEGMENT_SYSTEM_PROMPT,
    SEGMENT_USER_PROMPT,
    SUMMARY_MARKDOWN_SYSTEM_PROMPT,
    SUMMARY_MERGE_MARKDOWN_SYSTEM_PROMPT,
    SUMMARY_MERGE_SYSTEM_PROMPT,
    SUMMARY_MERGE_USER_PROMPT,
    SUMMARY_REPAIR_PROMPT,
    SUMMARY_SYSTEM_PROMPT,
    SUMMARY_USER_PROMPT,
)
from biri_youyaku.modules.llm.segmenter import should_chunk, split_transcript

logger = logging.getLogger(__name__)

_STREAM_FLUSH_INTERVAL = 0.1

SummaryChunkCallback = Callable[[str], Awaitable[None]]
TokenUsageCallback = Callable[[dict], Awaitable[None]]
# (done, total) 分段总结进度：长视频段级总结阶段没有流式 token，靠这个让前端
# 不至于盯着一动不动的「正在生成总结」。
SegmentProgressCallback = Callable[[int, int], Awaitable[None]]


def resolve_temperature() -> float:
    if LLM_TEMPERATURE is not None:
        return LLM_TEMPERATURE
    return 0.2


def subtitle_source_label(subtitle_source: str | None) -> str:
    if subtitle_source == "platform":
        return "官方字幕"
    if subtitle_source == "asr":
        return "ASR 自动识别"
    if subtitle_source == "automatic":
        return "平台自动字幕"
    if subtitle_source == "uploaded":
        return "导入字幕"
    return "未知"


_PLACEHOLDER_RE = re.compile(
    r"\{\{(language|title|author|url|transcript|subtitles|segment|subtitle_source|metadata|segment_info)\}\}"
)
_MAX_PROMPT_CHAPTERS = 40


def _format_chapters_for_prompt(
    chapters: list[Chapter] | None,
    *,
    window: tuple[float, float] | None = None,
) -> list[str]:
    if not chapters:
        return []
    selected: list[Chapter] = []
    for ch in chapters:
        title = (ch.title or "").strip()
        if not title:
            continue
        if window is not None:
            win_start, win_end = window
            ch_end = ch.end if ch.end is not None else float("inf")
            if ch.start > win_end or ch_end < win_start:
                continue
        selected.append(ch)
        if len(selected) >= _MAX_PROMPT_CHAPTERS:
            break
    return [f"  - [{format_timestamp(ch.start)}] {ch.title.strip()}" for ch in selected]


def _build_metadata_block(
    *,
    title: str,
    author: str,
    subtitle_source: str,
    chapters: list[Chapter] | None = None,
    chapter_window: tuple[float, float] | None = None,
) -> str:
    lines = ["# 输入信息", f"- 视频标题：{title}"]
    if author and author.strip():
        lines.append(f"- 作者：{author.strip()}")
    lines.append(f"- 字幕来源：{subtitle_source}")
    chapter_lines = _format_chapters_for_prompt(chapters, window=chapter_window)
    if chapter_lines:
        lines.append("- 参考章节（仅作结构参考，实际内容与时间以字幕为准）：")
        lines.extend(chapter_lines)
    return "\n".join(lines)


def _build_messages(*, system_prompt: str | None, user_prompt: str) -> list[dict[str, str]]:
    if system_prompt:
        return [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ]
    return [{"role": "user", "content": user_prompt}]


def render_prompt(
    template: str,
    *,
    language: str,
    title: str,
    author: str,
    url: str,
    transcript: str,
    subtitle_source: str = "未知",
    metadata: str = "",
    segment_info: str = "",
) -> str:
    # 单次正则替换：避免 title 等字段恰好包含 {{transcript}} 时发生二次展开。
    replacements = {
        "language": language,
        "title": title,
        "author": author,
        "url": url,
        "transcript": transcript,
        "subtitles": transcript,
        "segment": transcript,
        "subtitle_source": subtitle_source,
        "metadata": metadata,
        "segment_info": segment_info,
    }
    return _PLACEHOLDER_RE.sub(lambda m: replacements[m.group(1)], template)


def _extract_summary_json(content: str) -> str:
    payload = json.loads(content)
    if not isinstance(payload, dict) or not isinstance(payload.get("summary"), str):
        raise ValueError('LLM output must be a JSON object with a string "summary" field')
    return payload["summary"]


def _thinking_kwargs(model: str) -> dict:
    """DeepSeek-v4 系列的思考模式开关。其他模型/厂商一律不传 extra_body。

    返回:
      - {} 表示不附加任何参数（其他厂商；或本就走默认行为）
      - {"extra_body": {"thinking": {"type": "enabled"}}, "temperature": None}
        表示开启思考模式 + temperature 不传（思考模式会静默忽略，避免误导）
      - {"extra_body": {"thinking": {"type": "disabled"}}} 显式关闭
    """
    lowered = (model or "").lower()
    if not lowered.startswith("deepseek-v4"):
        return {}
    if settings.llm_thinking_enabled:
        return {"extra_body": {"thinking": {"type": "enabled"}}, "skip_temperature": True}
    return {"extra_body": {"thinking": {"type": "disabled"}}}


def _format_llm_error(exc: Exception) -> str:
    """把 openai/httpx 异常里通常被吞掉的 response body 拼到日志里。"""
    body = getattr(exc, "body", None) or getattr(getattr(exc, "response", None), "text", None)
    status = getattr(getattr(exc, "response", None), "status_code", None) or getattr(
        exc, "status_code", None
    )
    parts = [type(exc).__name__]
    if status is not None:
        parts.append(f"HTTP {status}")
    parts.append(str(exc))
    if body:
        parts.append(f"body={body!s:.500}")
    return " | ".join(parts)


def _usage_to_dict(usage) -> dict | None:
    if usage is None:
        return None
    input_tokens = getattr(usage, "prompt_tokens", None)
    output_tokens = getattr(usage, "completion_tokens", None)
    total_tokens = getattr(usage, "total_tokens", None)
    if input_tokens is None and hasattr(usage, "input_tokens"):
        input_tokens = usage.input_tokens
    if output_tokens is None and hasattr(usage, "output_tokens"):
        output_tokens = usage.output_tokens
    if total_tokens is None and input_tokens is not None and output_tokens is not None:
        total_tokens = input_tokens + output_tokens
    if input_tokens is None and output_tokens is None and total_tokens is None:
        return None
    return {
        "input_tokens": int(input_tokens or 0),
        "output_tokens": int(output_tokens or 0),
        "total_tokens": int(total_tokens or 0),
        "cost_estimate": None,
    }


def build_create_kwargs(model: str, temperature: float, **base) -> dict:
    """组装 chat.completions.create 的 kwargs，统一处理思考模式与 temperature。"""
    kwargs = dict(base)
    kwargs["model"] = model
    thinking = _thinking_kwargs(model)
    # 思考模式静默忽略 temperature/top_p，不传更干净，也方便日志识别。
    if not thinking.pop("skip_temperature", False):
        kwargs["temperature"] = temperature
    if "extra_body" in thinking:
        kwargs["extra_body"] = thinking["extra_body"]
    return kwargs


# Back-compat for in-module callers and tests that still patch/import private names.
_build_create_kwargs = build_create_kwargs


async def complete(
    client: AsyncOpenAI,
    *,
    model: str,
    messages: list[dict[str, str]],
    temperature: float,
    on_usage: TokenUsageCallback | None = None,
) -> str:
    base_kwargs = build_create_kwargs(model, temperature, messages=messages)
    try:
        response = await client.chat.completions.create(**base_kwargs)
    except Exception as exc:
        logger.error("LLM 调用失败 model=%s: %s", model, _format_llm_error(exc))
        raise
    usage = _usage_to_dict(getattr(response, "usage", None))
    if usage is not None and on_usage is not None:
        await on_usage(usage)
    return response.choices[0].message.content or ""


_complete = complete


async def _complete_stream(
    client: AsyncOpenAI,
    *,
    model: str,
    messages: list[dict[str, str]],
    temperature: float,
    on_chunk: SummaryChunkCallback,
    on_usage: TokenUsageCallback | None = None,
) -> str:
    base_kwargs = _build_create_kwargs(
        model,
        temperature,
        messages=messages,
        stream=True,
        stream_options={"include_usage": True},
    )
    try:
        stream = await client.chat.completions.create(**base_kwargs)
    except Exception as exc:
        logger.error("LLM 流式调用失败 model=%s: %s", model, _format_llm_error(exc))
        raise

    parts: list[str] = []
    pending: list[str] = []
    pending_length = 0
    last_emitted: str | None = None

    async def flush() -> None:
        nonlocal pending_length, last_emitted
        if not pending:
            return
        content = "".join(parts)
        pending.clear()
        pending_length = 0
        if content != last_emitted:
            await on_chunk(content)
            last_emitted = content

    iterator = stream.__aiter__()
    next_chunk = asyncio.create_task(anext(iterator))
    flush_timer: asyncio.Task[None] | None = None
    try:
        while True:
            wait_for = {next_chunk}
            if flush_timer is not None:
                wait_for.add(flush_timer)
            done, _ = await asyncio.wait(wait_for, return_when=asyncio.FIRST_COMPLETED)

            if flush_timer in done:
                flush_timer = None
                await flush()

            if next_chunk not in done:
                continue
            try:
                chunk = next_chunk.result()
            except StopAsyncIteration:
                break
            next_chunk = asyncio.create_task(anext(iterator))

            usage = _usage_to_dict(getattr(chunk, "usage", None))
            if usage is not None and on_usage is not None:
                await on_usage(usage)
            if not chunk.choices:
                continue
            delta = chunk.choices[0].delta.content or ""
            if not delta:
                continue
            parts.append(delta)
            pending.append(delta)
            pending_length += len(delta)
            if pending_length >= 256:
                if flush_timer is not None:
                    flush_timer.cancel()
                    await asyncio.gather(flush_timer, return_exceptions=True)
                    flush_timer = None
                await flush()
            elif flush_timer is None:
                # Timer 与下一次 __anext__ 并行等待，保证稀疏流的首块不会一直滞留。
                flush_timer = asyncio.create_task(asyncio.sleep(_STREAM_FLUSH_INTERVAL))
        await flush()
    finally:
        for task in (next_chunk, flush_timer):
            if task is not None and not task.done():
                task.cancel()
        await asyncio.gather(
            *(task for task in (next_chunk, flush_timer) if task is not None),
            return_exceptions=True,
        )
    return "".join(parts)


async def _repair_summary_json(
    client: AsyncOpenAI,
    *,
    model: str,
    content: str,
    on_usage: TokenUsageCallback | None = None,
) -> str:
    repaired = await _complete(
        client,
        model=model,
        messages=[
            {"role": "system", "content": SUMMARY_REPAIR_PROMPT},
            {"role": "user", "content": content},
        ],
        temperature=0,
        on_usage=on_usage,
    )
    return _extract_summary_json(repaired)


async def _complete_json_summary(
    client: AsyncOpenAI,
    *,
    model: str,
    prompt: str,
    system_prompt: str | None = None,
    on_usage: TokenUsageCallback | None = None,
) -> str:
    content = await _complete(
        client,
        model=model,
        messages=_build_messages(system_prompt=system_prompt, user_prompt=prompt),
        temperature=resolve_temperature(),
        on_usage=on_usage,
    )
    try:
        return _extract_summary_json(content)
    except (ValueError, json.JSONDecodeError):
        return await _repair_summary_json(
            client, model=model, content=content, on_usage=on_usage
        )


async def _summarize_segment_markdown(
    client: AsyncOpenAI,
    *,
    model: str,
    prompt: str,
    system_prompt: str | None = None,
    on_usage: TokenUsageCallback | None,
) -> str:
    """段级总结直接出 markdown，不再走 JSON wrap → 省一轮 JSON repair。

    合并阶段才需要严格结构，段级只是中间产物。
    """
    return await _complete(
        client,
        model=model,
        messages=_build_messages(system_prompt=system_prompt, user_prompt=prompt),
        temperature=resolve_temperature(),
        on_usage=on_usage,
    )


async def _summarize_chunked(
    client: AsyncOpenAI,
    *,
    items: list[TranscriptItem],
    meta: VideoMeta,
    model: str,
    language: str,
    subtitle_source: str | None,
    on_chunk: SummaryChunkCallback | None = None,
    on_usage: TokenUsageCallback | None = None,
    on_segment: SegmentProgressCallback | None = None,
) -> str:
    segments = list(split_transcript(items, LLM_CHUNK_TOKEN_THRESHOLD))
    total = len(segments)
    concurrency = max(1, int(LLM_SEGMENT_CONCURRENCY))
    semaphore = asyncio.Semaphore(concurrency)
    done_count = 0
    source_label = subtitle_source_label(subtitle_source)

    if on_segment is not None:
        await on_segment(0, total)

    def _segment_abs_range(segment: list[TranscriptItem]) -> str:
        if not segment:
            return ""
        start = format_timestamp(segment[0].start)
        end = format_timestamp(segment[-1].end)
        return f"{start}–{end}"

    segment_system_prompt = render_prompt(
        SEGMENT_SYSTEM_PROMPT,
        language=language,
        title=meta.title,
        author=meta.author,
        url=meta.url,
        transcript="",
        subtitle_source=source_label,
    )

    async def _one_segment(index: int, segment: list[TranscriptItem]) -> tuple[int, str]:
        nonlocal done_count
        abs_range = _segment_abs_range(segment)
        position_hint = f"分段 {index}/{total}"
        if index == total:
            position_hint += "（最后一段）"
        segment_info = f"{position_hint}，{abs_range}" if abs_range else position_hint
        chapter_window = (
            (float(segment[0].start), float(segment[-1].end)) if segment else None
        )
        metadata_block = _build_metadata_block(
            title=meta.title,
            author=meta.author,
            subtitle_source=source_label,
            chapters=meta.chapters,
            chapter_window=chapter_window,
        )
        prompt = render_prompt(
            SEGMENT_USER_PROMPT,
            language=language,
            title=meta.title,
            author=meta.author,
            url=meta.url,
            transcript=transcript_to_text(segment),
            subtitle_source=source_label,
            metadata=metadata_block,
            segment_info=segment_info,
        )
        async with semaphore:
            text = await _summarize_segment_markdown(
                client,
                model=model,
                prompt=prompt,
                system_prompt=segment_system_prompt,
                on_usage=on_usage,
            )
        # 单线程 asyncio：done_count 自增在两个 await 之间是原子的
        done_count += 1
        if on_segment is not None:
            await on_segment(done_count, total)
        return index, text

    # 段级总结并行：长视频 5-6 段串行通常 5-10min，并行 2-3 路压到 2-3min。
    # 某段抛错时取消其它分段并 drain，避免孤儿协程继续占用 semaphore / 烧 token /
    # 在 job 已 FAILED 后回调 on_usage。
    tasks = [
        asyncio.create_task(_one_segment(idx, seg)) for idx, seg in enumerate(segments, start=1)
    ]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        first_error: BaseException | None = None
        for task in done:
            first_error = task.exception()
            if first_error is not None:
                break
        if first_error is not None:
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            raise first_error
        pairs = sorted((task.result() for task in tasks), key=lambda p: p[0])
    except BaseException:
        pending = [task for task in tasks if not task.done()]
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        raise
    segment_summaries = []
    for idx, text in pairs:
        abs_range = _segment_abs_range(segments[idx - 1])
        header = (
            f"### 分段 {idx}/{total}"
            if not abs_range
            else f"### 分段 {idx}/{total}（{abs_range}）"
        )
        segment_summaries.append(f"{header}\n{text}")

    merge_metadata = _build_metadata_block(
        title=meta.title,
        author=meta.author,
        subtitle_source=source_label,
        chapters=meta.chapters,
    )
    merge_system_prompt = render_prompt(
        SUMMARY_MERGE_MARKDOWN_SYSTEM_PROMPT if on_chunk is not None else SUMMARY_MERGE_SYSTEM_PROMPT,
        language=language,
        title=meta.title,
        author=meta.author,
        url=meta.url,
        transcript="",
        subtitle_source=source_label,
    )
    merge_prompt = render_prompt(
        SUMMARY_MERGE_USER_PROMPT,
        language=language,
        title=meta.title,
        author=meta.author,
        url=meta.url,
        transcript="\n\n".join(segment_summaries),
        subtitle_source=source_label,
        metadata=merge_metadata,
    )
    if on_chunk is not None:
        return await _complete_stream(
            client,
            model=model,
            messages=_build_messages(system_prompt=merge_system_prompt, user_prompt=merge_prompt),
            temperature=resolve_temperature(),
            on_chunk=on_chunk,
            on_usage=on_usage,
        )
    return await _complete_json_summary(
        client,
        model=model,
        prompt=merge_prompt,
        system_prompt=merge_system_prompt,
        on_usage=on_usage,
    )


async def summarize(
    items: list[TranscriptItem],
    meta: VideoMeta,
    options: JobOptions,
    *,
    api_key: str | None = None,
    subtitle_source: str | None = None,
    on_chunk: SummaryChunkCallback | None = None,
    on_usage: TokenUsageCallback | None = None,
    on_segment: SegmentProgressCallback | None = None,
) -> str:
    resolved_api_key = api_key or settings.llm_api_key
    if not resolved_api_key:
        raise RuntimeError(
            "LLM_API_KEY 未配置：请在 server/.env 设置 LLM_API_KEY 后重启后端"
            "（OpenAI 兼容供应商皆可；本地 ollama 可填任意非空字符串）。"
        )

    transcript = transcript_to_text(items)
    # 按 (api_key, base_url, timeout, max_retries) 复用 client，HTTP 连接池命中
    client = openai_client(
        api_key=resolved_api_key,
        base_url=options.llm_base_url or settings.llm_base_url,
        timeout=LLM_TIMEOUT_SECONDS,
        max_retries=LLM_MAX_RETRIES,
    )
    model = options.llm_model or settings.llm_model
    language = options.summary_language or settings.summary_language

    if options.prompt_template:
        prompt = render_prompt(
            options.prompt_template,
            language=language,
            title=meta.title,
            author=meta.author,
            url=meta.url,
            transcript=transcript,
            subtitle_source=subtitle_source_label(subtitle_source),
        )
        if on_chunk is not None:
            return await _complete_stream(
                client,
                model=model,
                messages=[{"role": "user", "content": prompt}],
                temperature=resolve_temperature(),
                on_chunk=on_chunk,
                on_usage=on_usage,
            )
        return await _complete(
            client,
            model=model,
            messages=[{"role": "user", "content": prompt}],
            temperature=resolve_temperature(),
            on_usage=on_usage,
        )

    if should_chunk(items, LLM_CHUNK_TOKEN_THRESHOLD):
        return await _summarize_chunked(
            client,
            items=items,
            meta=meta,
            model=model,
            language=language,
            subtitle_source=subtitle_source,
            on_chunk=on_chunk,
            on_usage=on_usage,
            on_segment=on_segment,
        )

    source_label = subtitle_source_label(subtitle_source)
    metadata_block = _build_metadata_block(
        title=meta.title,
        author=meta.author,
        subtitle_source=source_label,
        chapters=meta.chapters,
    )
    system_prompt = render_prompt(
        SUMMARY_MARKDOWN_SYSTEM_PROMPT if on_chunk is not None else SUMMARY_SYSTEM_PROMPT,
        language=language,
        title=meta.title,
        author=meta.author,
        url=meta.url,
        transcript="",
        subtitle_source=source_label,
    )
    prompt = render_prompt(
        SUMMARY_USER_PROMPT,
        language=language,
        title=meta.title,
        author=meta.author,
        url=meta.url,
        transcript=transcript,
        subtitle_source=source_label,
        metadata=metadata_block,
    )
    if on_chunk is not None:
        return await _complete_stream(
            client,
            model=model,
            messages=_build_messages(system_prompt=system_prompt, user_prompt=prompt),
            temperature=resolve_temperature(),
            on_chunk=on_chunk,
            on_usage=on_usage,
        )

    return await _complete_json_summary(
        client,
        model=model,
        prompt=prompt,
        system_prompt=system_prompt,
        on_usage=on_usage,
    )
