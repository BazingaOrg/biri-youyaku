import asyncio

import pytest

from biri_youyaku.modules.llm import client


def test_extract_summary_json_returns_summary_markdown():
    assert client._extract_summary_json('{"summary":"## Title\\nBody"}') == "## Title\nBody"


def test_extract_summary_json_rejects_non_summary_payload():
    with pytest.raises(ValueError):
        client._extract_summary_json('{"text":"missing"}')


def test_render_prompt_replaces_supported_placeholders():
    rendered = client.render_prompt(
        "{{language}} {{title}} {{author}} {{url}} {{transcript}} {{subtitles}} {{segment}} {{subtitle_source}}",
        language="中文",
        title="Title",
        author="Author",
        url="https://example.com",
        transcript="Transcript",
        subtitle_source="官方字幕",
    )

    assert rendered == (
        "中文 Title Author https://example.com Transcript Transcript Transcript 官方字幕"
    )


def test_render_prompt_does_not_reexpand_placeholder_inside_values():
    rendered = client.render_prompt(
        "Title: {{title}}\nBody: {{transcript}}",
        language="中文",
        title="How to use {{transcript}} safely",
        author="Author",
        url="https://example.com",
        transcript="ACTUAL_SUBTITLE",
    )

    assert rendered == "Title: How to use {{transcript}} safely\nBody: ACTUAL_SUBTITLE"


@pytest.mark.parametrize(
    ("subtitle_source", "expected"),
    [
        ("platform", "官方字幕"),
        ("asr", "ASR 自动识别"),
        ("automatic", "平台自动字幕"),
        ("uploaded", "导入字幕"),
        (None, "未知"),
        ("unsupported", "未知"),
    ],
)
def test_subtitle_source_label(subtitle_source, expected):
    assert client.subtitle_source_label(subtitle_source) == expected


def test_resolve_temperature_uses_settings_override(monkeypatch):
    monkeypatch.setattr(client, "LLM_TEMPERATURE", 0.7)

    assert client.resolve_temperature() == 0.7


def test_resolve_temperature_defaults_to_zero_point_two(monkeypatch):
    monkeypatch.setattr(client, "LLM_TEMPERATURE", None)

    assert client.resolve_temperature() == 0.2


def test_build_create_kwargs_non_deepseek_passes_temperature(monkeypatch):
    monkeypatch.setattr(client.settings, "llm_thinking_enabled", False)
    kw = client._build_create_kwargs("gpt-4o-mini", 0.2, messages=[])
    assert kw["temperature"] == 0.2
    assert "extra_body" not in kw


def test_build_create_kwargs_deepseek_v4_thinking_disabled(monkeypatch):
    monkeypatch.setattr(client.settings, "llm_thinking_enabled", False)
    kw = client._build_create_kwargs("deepseek-v4-flash", 0.2, messages=[])
    assert kw["temperature"] == 0.2
    assert kw["extra_body"] == {"thinking": {"type": "disabled"}}


def test_build_create_kwargs_deepseek_v4_thinking_enabled_drops_temperature(monkeypatch):
    monkeypatch.setattr(client.settings, "llm_thinking_enabled", True)
    kw = client._build_create_kwargs("deepseek-v4-pro", 0.2, messages=[])
    # 思考模式会静默忽略 temperature，索性不传更干净
    assert "temperature" not in kw
    assert kw["extra_body"] == {"thinking": {"type": "enabled"}}


def test_usage_to_dict_normalizes_openai_usage():
    class Usage:
        prompt_tokens = 10
        completion_tokens = 5
        total_tokens = 15

    assert client._usage_to_dict(Usage()) == {
        "input_tokens": 10,
        "output_tokens": 5,
        "total_tokens": 15,
        "cost_estimate": None,
    }


@pytest.mark.asyncio
async def test_summarize_chunked_summarizes_segments_then_merges(monkeypatch):
    """段级总结走专用分段 system prompt + markdown 直出，合并阶段走 merge system prompt +
    JSON wrap（非流式）。"""
    calls = []

    async def fake_segment_markdown(
        fake_client, *, model, prompt, system_prompt=None, on_usage=None, usage_context=None
    ):
        calls.append((system_prompt, prompt))
        return f"segment-{len(calls)}"

    async def fake_complete_json_summary(
        fake_client, *, model, prompt, system_prompt=None, on_usage=None, usage_context=None
    ):
        calls.append((system_prompt, prompt))
        return "merged"

    monkeypatch.setattr(client.settings, "llm_api_key", "key")
    monkeypatch.setattr(client, "LLM_CHUNK_TOKEN_THRESHOLD", 5)
    # 并发=1 让段级调用顺序稳定可断言
    monkeypatch.setattr(client, "LLM_SEGMENT_CONCURRENCY", 1)
    monkeypatch.setattr(client, "_summarize_segment_markdown", fake_segment_markdown)
    monkeypatch.setattr(client, "_complete_json_summary", fake_complete_json_summary)

    result = await client.summarize(
        [
            client.TranscriptItem(start=0, end=60, text="aaaa"),
            client.TranscriptItem(start=61, end=120, text="bbbb"),
        ],
        client.VideoMeta(
            url="https://example.com",
            bvid="BV123",
            cid=1,
            title="Title",
            author="Author",
            duration=120,
            chapters=[
                client.Chapter(start=0, end=50, title="Intro"),
                client.Chapter(start=70, end=120, title="Deep Dive"),
            ],
        ),
        client.JobOptions(),
    )

    assert result == "merged"
    assert len(calls) == 3
    seg1_sys, seg1_user = calls[0]
    seg2_sys, seg2_user = calls[1]
    merge_sys, merge_user = calls[2]
    assert seg1_sys == seg2_sys
    assert "分段笔记整理员" in seg1_sys
    assert "不要写首行 `> ` 定位" in seg1_sys
    assert "分段 1/2" in seg1_user
    assert "Intro" in seg1_user
    assert "Deep Dive" not in seg1_user
    assert "<transcript>" in seg1_user
    assert "分段 2/2（最后一段）" in seg2_user
    assert "Deep Dive" in seg2_user
    assert "Intro" not in seg2_user
    assert "保留分段笔记中标注的作者或不同发言人的鲜明观点" in merge_sys
    assert "segment-1" in merge_user
    assert "segment-2" in merge_user
    assert "<segment_notes>" in merge_user
    assert "Intro" in merge_user and "Deep Dive" in merge_user


@pytest.mark.asyncio
async def test_summarize_chunked_cancels_sibling_segments_on_failure(monkeypatch):
    started_sibling = asyncio.Event()
    canceled_sibling = asyncio.Event()

    async def fake_segment_markdown(
        fake_client, *, model, prompt, system_prompt=None, on_usage=None, usage_context=None
    ):
        if "分段 1/2" in prompt:
            await started_sibling.wait()
            raise RuntimeError("segment failed")
        started_sibling.set()
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            canceled_sibling.set()
            raise
        return "should not finish"

    monkeypatch.setattr(client, "LLM_CHUNK_TOKEN_THRESHOLD", 5)
    monkeypatch.setattr(client, "LLM_SEGMENT_CONCURRENCY", 2)
    monkeypatch.setattr(client, "_summarize_segment_markdown", fake_segment_markdown)

    with pytest.raises(RuntimeError, match="segment failed"):
        await client._summarize_chunked(
            object(),
            items=[
                client.TranscriptItem(start=0, end=1, text="aaaa"),
                client.TranscriptItem(start=1, end=2, text="bbbb"),
            ],
            meta=client.VideoMeta(
                url="https://example.com",
                bvid="BV123",
                cid=1,
                title="Title",
                author="Author",
                duration=10,
            ),
            model="provider-model",
            language="中文简体",
            subtitle_source="platform",
        )

    assert canceled_sibling.is_set()


@pytest.mark.asyncio
async def test_summarize_single_pass_uses_system_and_user_messages_with_metadata(monkeypatch):
    captured = {}

    async def fake_stream(fake_client, *, model, messages, temperature, on_chunk, on_usage=None):
        captured["messages"] = messages
        return "> 一句话定位\n\n## 00:00 开场\n内容"

    monkeypatch.setattr(client.settings, "llm_api_key", "key")
    monkeypatch.setattr(client, "_complete_stream", fake_stream)

    async def on_chunk(_text: str) -> None:
        return None

    result = await client.summarize(
        [client.TranscriptItem(start=0, end=5, text="hello world")],
        client.VideoMeta(
            url="https://example.com",
            bvid="BV123",
            cid=1,
            title="Test Video",
            author="Tester",
            duration=60,
            chapters=[client.Chapter(start=0, end=60, title="Opening")],
        ),
        client.JobOptions(),
        subtitle_source="platform",
        on_chunk=on_chunk,
    )

    assert result.startswith("> ")
    messages = captured["messages"]
    assert [m["role"] for m in messages] == ["system", "user"]
    assert "中文（原文）" in messages[0]["content"]
    assert "全文最末尾" in messages[0]["content"]
    assert "视频标题：Test Video" in messages[1]["content"]
    assert "作者：Tester" in messages[1]["content"]
    assert "字幕来源：官方字幕" in messages[1]["content"]
    assert "[00:00] Opening" in messages[1]["content"]
    assert "<transcript>\n[00:00]\nhello world\n</transcript>" in messages[1]["content"]


def test_video_meta_from_job_preserves_chapters():
    from biri_youyaku.jobs.model import Job, JobStatus, video_meta_from_job

    job = Job(
        id="job-1",
        url="https://www.bilibili.com/video/BV1xx",
        status=JobStatus.TRANSCRIPT_READY,
        options=client.JobOptions(),
        created_at=1,
        updated_at=1,
        title="Demo",
        author="UP",
        duration=300,
        chapters=[
            {"start": 0, "end": 120, "title": "Part 1"},
            {"start": 120, "end": None, "title": "Part 2"},
            {"start": 0, "end": 10, "title": "   "},
        ],
    )
    meta = video_meta_from_job(job)
    assert meta.chapters == [
        client.Chapter(start=0.0, end=120.0, title="Part 1"),
        client.Chapter(start=120.0, end=None, title="Part 2"),
    ]


@pytest.mark.asyncio
async def test_complete_stream_publishes_accumulated_chunks():
    calls = []
    chunks = []

    class Delta:
        def __init__(self, content):
            self.content = content

    class Choice:
        def __init__(self, content):
            self.delta = Delta(content)

    class Chunk:
        def __init__(self, content, usage=None):
            self.choices = [Choice(content)]
            self.usage = usage

    class Usage:
        prompt_tokens = 3
        completion_tokens = 2
        total_tokens = 5

    class UsageChunk:
        choices = []
        usage = Usage()

    class FakeStream:
        def __aiter__(self):
            self.items = iter([Chunk("hel"), Chunk("lo"), UsageChunk()])
            return self

        async def __anext__(self):
            try:
                return next(self.items)
            except StopIteration as exc:
                raise StopAsyncIteration from exc

    class FakeCompletions:
        async def create(self, **kwargs):
            calls.append(kwargs)
            return FakeStream()

    class FakeChat:
        completions = FakeCompletions()

    class FakeClient:
        chat = FakeChat()

    async def on_chunk(text):
        chunks.append(text)

    usages = []

    async def on_usage(usage):
        usages.append(usage)

    result = await client._complete_stream(
        FakeClient(),
        model="provider-model",
        messages=[{"role": "user", "content": "hello"}],
        temperature=0.2,
        on_chunk=on_chunk,
        on_usage=on_usage,
    )

    assert result == "hello"
    assert chunks == ["hello"]
    assert chunks[-1] == result
    assert calls[0]["stream"] is True
    assert calls[0]["stream_options"] == {"include_usage": True}
    assert usages == [{"input_tokens": 3, "output_tokens": 2, "total_tokens": 5, "cost_estimate": None}]


@pytest.mark.asyncio
async def test_complete_stream_flushes_at_256_characters_then_final_result():
    chunks = []

    class Delta:
        def __init__(self, content):
            self.content = content

    class Choice:
        def __init__(self, content):
            self.delta = Delta(content)

    class Chunk:
        def __init__(self, content):
            self.choices = [Choice(content)]
            self.usage = None

    class FakeStream:
        def __aiter__(self):
            self.items = iter([Chunk("a" * 255), Chunk("b"), Chunk("c")])
            return self

        async def __anext__(self):
            try:
                return next(self.items)
            except StopIteration as exc:
                raise StopAsyncIteration from exc

    class FakeCompletions:
        async def create(self, **kwargs):
            return FakeStream()

    class FakeClient:
        class chat:
            completions = FakeCompletions()

    async def on_chunk(text):
        chunks.append(text)

    result = await client._complete_stream(
        FakeClient(),
        model="provider-model",
        messages=[{"role": "user", "content": "hello"}],
        temperature=0.2,
        on_chunk=on_chunk,
    )

    assert chunks == ["a" * 255 + "b", "a" * 255 + "bc"]
    assert chunks[-1] == result


@pytest.mark.asyncio
async def test_complete_stream_flushes_sparse_first_chunk_before_next_chunk(monkeypatch):
    monkeypatch.setattr(client, "_STREAM_FLUSH_INTERVAL", 0.01)
    flushed = asyncio.Event()
    release_second_chunk = asyncio.Event()
    chunks = []

    class Delta:
        def __init__(self, content):
            self.content = content

    class Choice:
        def __init__(self, content):
            self.delta = Delta(content)

    class Chunk:
        def __init__(self, content):
            self.choices = [Choice(content)]
            self.usage = None

    class SparseStream:
        def __init__(self):
            self.step = 0

        def __aiter__(self):
            return self

        async def __anext__(self):
            self.step += 1
            if self.step == 1:
                return Chunk("first")
            if self.step == 2:
                await release_second_chunk.wait()
                return Chunk(" second")
            raise StopAsyncIteration

    class FakeCompletions:
        async def create(self, **kwargs):
            return SparseStream()

    class FakeClient:
        class chat:
            completions = FakeCompletions()

    async def on_chunk(text):
        chunks.append(text)
        if text == "first":
            flushed.set()

    task = asyncio.create_task(
        client._complete_stream(
            FakeClient(),
            model="provider-model",
            messages=[{"role": "user", "content": "hello"}],
            temperature=0.2,
            on_chunk=on_chunk,
        )
    )

    await asyncio.wait_for(flushed.wait(), timeout=0.2)
    assert chunks == ["first"]
    release_second_chunk.set()
    result = await asyncio.wait_for(task, timeout=0.2)

    assert result == "first second"
    assert chunks == ["first", result]
