from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from skydive_agent.api.security import LocalOriginGuard
from skydive_agent.api.server import SessionManager
from skydive_agent.config import LLMConfig
from skydive_agent.llm.client import UnifiedDualModeLLM


def test_bearer_auth_guard_rejects_and_accepts():
    async def ok_app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    guard = LocalOriginGuard(ok_app, auth_token="secret-tok-123")

    def run_req(headers, query_string=b"", scope_type="http"):
        sent = []

        async def send(msg):
            sent.append(msg)

        async def receive():
            return {"type": "websocket.connect"}

        scope = {
            "type": scope_type,
            "method": "GET",
            "path": "/health",
            "scheme": "ws" if scope_type == "websocket" else "http",
            "headers": [(k.encode(), v.encode()) for k, v in headers],
            "query_string": query_string,
        }
        asyncio.run(guard(scope, receive, send))
        return sent

    missing = run_req([("host", "127.0.0.1:8790")])
    assert missing[0]["status"] == 401
    bad = run_req([("host", "127.0.0.1:8790"), ("authorization", "Bearer wrong")])
    assert bad[0]["status"] == 401
    good = run_req([("host", "127.0.0.1:8790"), ("authorization", "Bearer secret-tok-123")])
    assert good[0]["status"] == 200
    ws_bad = run_req([("host", "127.0.0.1:8790")], scope_type="websocket")
    assert ws_bad[0]["type"] == "websocket.close"
    ws_good = run_req([("host", "127.0.0.1:8790")], query_string=b"token=secret-tok-123", scope_type="websocket")
    assert ws_good[0]["status"] == 200


def test_openai_responses_dialect_streaming_and_reflect():
    cfg = LLMConfig(
        dialect="openai_responses",
        base_url="https://example.test/v1",
        model="gpt-test",
        api_key_value="sk-test",
        action_temperature=-1,
        reflect_temperature=-1,
    )
    captured_requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append((str(request.url), json.loads(request.content.decode())))
        if json.loads(request.content.decode()).get("stream"):
            sse = "\n".join(
                [
                    'data: {"type":"response.output_text.delta","delta":"open_url "}',
                    'data: {"type":"response.output_text.delta","delta":"\\"https://www.bilibili.com\\""}',
                    'data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":12,"input_tokens_details":{"cached_tokens":80}}}}',
                ]
            )
            return httpx.Response(200, text=sse, headers={"content-type": "text/event-stream"})
        return httpx.Response(
            200,
            json={
                "output_text": '{"task_completed":true,"should_continue":false,"next_action_plan":"done"}',
                "usage": {"input_tokens": 90, "output_tokens": 20, "input_tokens_details": {"cached_tokens": 60}},
            },
        )

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            llm = UnifiedDualModeLLM(cfg, http_client=client)
            msgs = [
                {"role": "system", "content": "sys"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "go"},
                        {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,AAAA"}},
                    ],
                },
            ]
            chunks = [c async for c in llm.stream_fast_action(msgs)]
            assert "".join(chunks) == 'open_url "https://www.bilibili.com"'
            assert llm.last_usage["prompt_tokens_details"]["cached_tokens"] == 80
            res = await llm.reflect_low_thinking(msgs)
            assert '"task_completed":true' in res.content
            assert res.usage["prompt_tokens_details"]["cached_tokens"] == 60

    asyncio.run(run())
    assert captured_requests[0][0] == "https://example.test/v1/responses"
    assert captured_requests[0][1]["instructions"] == "sys"
    assert captured_requests[0][1]["input"][0]["content"][1]["type"] == "input_image"
    assert "temperature" not in captured_requests[0][1]
    assert captured_requests[1][1]["reasoning"] == {"effort": "low"}


def test_session_manager_lru_eviction():
    class FakeRuntime:
        def __init__(self, sid="default"):
            self.session_id = sid
            self.is_idle = True
            self._state = "idle"
            self._tasks_processed = 0
            self.aclose = AsyncMock()
            self.cfg = type("C", (), {"context": type("X", (), {"runs_dir": "."})()})()
            self.llm = type("L", (), {"for_session": lambda _self, s: None})()
            self.asr = None
            self._custom_executor = True
            self.executor = object()
            self._frame_provider = None
            self.memory = type("M", (), {"stats": lambda _self: {}})()

    os.environ["SKYDIVE_MAX_CACHED_SESSIONS"] = "2"
    mgr = SessionManager(FakeRuntime("default"))
    r1 = FakeRuntime("s1")
    r2 = FakeRuntime("s2")
    r3 = FakeRuntime("s3")

    async def run():
        mgr._sessions["s1"] = r1
        mgr._sessions["s2"] = r2
        mgr._evict_idle_overflow()
        await asyncio.sleep(0.01)
        assert "s1" not in mgr._sessions
        assert "s2" in mgr._sessions
        r1.aclose.assert_awaited_once()
        mgr._sessions["s3"] = r3
        assert await mgr.delete("s2") is True
        r2.aclose.assert_awaited_once()

    asyncio.run(run())


def test_input_text_cancelled_returns_200_and_config_hot_updates():
    from starlette.testclient import TestClient
    from skydive_agent.api.server import create_app
    from skydive_agent.config import AppConfig

    cfg = AppConfig()
    app = create_app(cfg)
    rt = app.state.runtime

    async def cancelled_submit(*_args, **_kwargs):
        raise asyncio.CancelledError()

    rt.submit_text = cancelled_submit  # type: ignore[method-assign]
    with TestClient(app, base_url="http://127.0.0.1:8790") as client:
        resp = client.post("/v1/input/text", json={"text": "test cancel", "wait": True})
        assert resp.status_code == 200
        assert resp.json()["status"] == "cancelled"

        up = client.post(
            "/v1/config",
            json={
                "early_action_on_partial": True,
                "allow_slow_bash": True,
                "prefill_on_rollover": True,
                "persistent_desktop_memory": True,
                "vad": {"backend": "energy", "hangover_ms": 600},
                "tts": {"enabled": False, "mode": "native"},
                "llm": {
                    "fallback_base_url": "https://backup.test/v1",
                    "fallback_model": "gpt-backup",
                    "fallback_api_key": "sk-backup",
                },
            },
        )
        assert up.status_code == 200
        data = up.json()
        assert data["early_action_on_partial"] is True
        assert data["allow_slow_bash"] is True
        assert data["prefill_on_rollover"] is True
        assert data["persistent_desktop_memory"] is True
        assert data["vad"]["backend"] == "energy"
        assert data["vad"]["hangover_ms"] == 600
        assert data["tts"]["enabled"] is False
        assert data["llm"]["fallback_base_url"] == "https://backup.test/v1"
        assert data["llm"]["has_fallback_api_key"] is True

        caps = client.get("/v1/audio/capabilities")
        assert caps.status_code == 200
        assert caps.json()["capabilities"]["websockets"] is True

