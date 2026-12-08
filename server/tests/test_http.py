import logging

import httpx
import pytest

from biri_youyaku.modules import _http


def test_bili_headers_use_browser_user_agent():
    headers = _http._bili_headers()
    assert "Chrome/" in headers["User-Agent"]
    assert "Biri-Youyaku" not in headers["User-Agent"]


def test_bili_client_ignores_proxy_environment_without_socksio(monkeypatch):
    """B 站 client 不应因宿主 SOCKS 代理环境而无法初始化。"""
    for name in ("ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY"):
        monkeypatch.delenv(name, raising=False)
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.delenv(name, raising=False)
    for name in ("all_proxy", "http_proxy", "https_proxy"):
        monkeypatch.setenv(name, "socks5://127.0.0.1:1080")

    captured_kwargs = {}
    fake_client = type("FakeAsyncClient", (), {"is_closed": False})()

    def create_client(**kwargs):
        captured_kwargs.update(kwargs)
        return fake_client

    monkeypatch.setattr(_http.httpx, "AsyncClient", create_client)
    _http._reset_for_tests()
    try:
        client = _http.bili_client()

        assert client is fake_client
        assert captured_kwargs["trust_env"] is False
    finally:
        _http._reset_for_tests()


async def test_aclose_all_logs_openai_close_failure_without_api_key(caplog):
    secret = "super-secret-api-key"

    class FailingClient:
        async def close(self):
            raise RuntimeError("close failed")

    _http._reset_for_tests()
    _http._openai_clients[(secret, "https://api.example/v1", 12.5, 3)] = FailingClient()
    with caplog.at_level(logging.ERROR, logger=_http.__name__):
        await _http.aclose_all()

    assert secret not in caplog.text
    assert "provider=openai" in caplog.text
    assert "base_url=https://api.example/v1" in caplog.text
    assert "timeout=12.5" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [404, 412])
async def test_bili_get_does_not_retry_client_4xx_errors(status_code):
    calls = 0

    class FakeClient:
        async def get(self, url, **kwargs):
            nonlocal calls
            calls += 1
            request = httpx.Request("GET", url)
            return httpx.Response(status_code, request=request)

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        await _http.bili_get(FakeClient(), "https://api.bilibili.com/test")

    assert exc_info.value.response.status_code == status_code
    assert calls == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [429, 502])
async def test_request_with_retry_retries_429_and_5xx(status_code):
    calls = 0

    class FakeClient:
        async def get(self, url, **kwargs):
            nonlocal calls
            calls += 1
            request = httpx.Request("GET", url)
            if calls == 1:
                return httpx.Response(status_code, request=request)
            return httpx.Response(200, request=request, json={"ok": True})

    get = _http.request_with_retry_factory(retries=3, base_backoff=0.0)
    resp = await get(FakeClient(), "https://api.bilibili.com/test")

    assert resp.status_code == 200
    assert calls == 2
