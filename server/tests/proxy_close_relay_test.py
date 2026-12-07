#!/usr/bin/env python3
"""tests/proxy_close_relay_test.py — v121 服务端回归：上游 Gemini Live WebSocket 关闭码/原因必须被记录并原样透传给浏览器。

背景：客户 sei-ai-test 的 Live API 429 事故里，客户端拿不到关闭原因 → 2s 无退避重连 → 每小时 1,400+ 次 429 的重连风暴。
本测试起一个假上游（发 setupComplete 后以 1008 + 配额原因关闭）与真实 ws_proxy，断言浏览器侧收到的 close_code == 1008 且原因原样透传。
运行：python3 tests/proxy_close_relay_test.py
"""
import asyncio
import importlib.util
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.abspath(os.path.join(HERE, ".."))
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)   # main.py 以 `from logger import ...` 方式引用同目录模块

# 隔离测试数据库与日志路径，绝不污染本地 server/logs/
_TMP_DIR = tempfile.mkdtemp(prefix="mlproxy_test_")
os.environ["STATS_DB"] = os.path.join(_TMP_DIR, "analytics_proxy_test.db")
os.environ.setdefault("GEMINI_KEY", "dummy-key-for-test")

import logger as logger_mod  # noqa: E402
logger_mod.TEXT_LOG_PATH = os.path.join(_TMP_DIR, "maps_live.log")
logger_mod.JSONL_LOG_PATH = os.path.join(_TMP_DIR, "events.jsonl")
for _h in logger_mod.logger.handlers:
    if hasattr(_h, "baseFilename"):
        _h.baseFilename = os.path.abspath(logger_mod.TEXT_LOG_PATH)

spec = importlib.util.spec_from_file_location("mainmod", os.path.join(SERVER_DIR, "main.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

from aiohttp import web, ClientSession, WSMsgType  # noqa: E402

QUOTA_REASON = "Quota exceeded for quota metric 'generate_content_search_request_paid' (429 RESOURCE_EXHAUSTED)"
IDLE_REASON = "Session closed due to client inactivity."
POLICY_REASON = "Requested entity was not found."
PROTOCOL_REASON = "Function response scheduling is not supported for this model."
passed = failed = 0


def check(name, cond, details=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS [{name}] {details}")
    else:
        failed += 1
        print(f"FAIL [{name}] {details}")


def test_classify():
    c = m.classify_upstream_close
    check("classify: 1008 + client inactivity → idle (不再误报 quota)",
          c(1008, IDLE_REASON) == "idle", c(1008, IDLE_REASON))
    check("classify: 1008 + session expired / not found / already connected → idle",
          c(1008, "Session expired") == "idle" and
          c(1008, "Session not found") == "idle" and
          c(1008, "Session already connected") == "idle")
    check("classify: 1008 + Quota exceeded (429 RESOURCE_EXHAUSTED) → quota",
          c(1008, QUOTA_REASON) == "quota", c(1008, QUOTA_REASON))
    check("classify: 1008 + 空原因 / 其他策略错误 → policy (不误报 quota)",
          c(1008, "") == "policy" and c(1008, POLICY_REASON) == "policy",
          f"empty={c(1008, '')} policy={c(1008, POLICY_REASON)}")
    check("classify: 429 文本 → quota",
          c(None, "You exceeded your current quota, please check your plan and billing details") == "quota")
    check("classify: status 429 / too many requests / rate limit → quota",
          c(429, "") == "quota" and
          c(1008, "Too many requests") == "quota" and
          c(1008, "Rate limit exceeded") == "quota")
    check("classify: Resource exhausted + try again later → capacity",
          c(1011, "Resource exhausted, please try again later") == "capacity")
    check("classify: 1007 协议/参数拒绝 → protocol",
          c(1007, PROTOCOL_REASON) == "protocol" and c(1007, "") == "protocol",
          f"sched={c(1007, PROTOCOL_REASON)} empty={c(1007, '')}")
    check("classify: 1000 → normal / 1011 internal → other",
          c(1000, "") == "normal" and c(1011, "internal") == "other")


async def run_relay_case(close_code, reason, expect_code):
    async def fake_upstream(request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        await ws.send_str(json.dumps({"setupComplete": {}}))
        await ws.close(code=close_code, message=reason.encode("utf-8"))
        return ws

    up = web.Application(); up.router.add_get("/up", fake_upstream)
    r1 = web.AppRunner(up); await r1.setup(); s1 = web.TCPSite(r1, "127.0.0.1", 18701); await s1.start()
    m.UPSTREAM = "ws://127.0.0.1:18701/up?key="
    app = web.Application(); app.router.add_get("/ws", m.ws_proxy)
    r2 = web.AppRunner(app); await r2.setup(); s2 = web.TCPSite(r2, "127.0.0.1", 18702); await s2.start()
    got_frames, got_close_code, got_reason = [], None, ""
    try:
        async with ClientSession() as cs:
            async with cs.ws_connect("ws://127.0.0.1:18702/ws") as ws:
                while True:
                    msg = await ws.receive()
                    if msg.type == WSMsgType.TEXT:
                        got_frames.append(msg.data)
                    elif msg.type == WSMsgType.CLOSE:
                        got_close_code, got_reason = msg.data, str(msg.extra or "")
                        break
                    elif msg.type in (WSMsgType.CLOSING, WSMsgType.CLOSED, WSMsgType.ERROR):
                        got_close_code = ws.close_code
                        break
    finally:
        await r2.cleanup(); await r1.cleanup()
    return got_frames, got_close_code, got_reason


async def run_interactive_case():
    """验证：1) 跨重启 ws_proxy.n 从 analytics.get_max_client_id() 递增；
    2) setup 日志打印音色与语种；3) client_text 计入 user_turns；4) 独立 interactionStatus=IDLE 闭环 model_turns。"""
    # 预先写入历史会话 #500 并删除 ws_proxy.n 模拟重启
    m.analytics.session_start(500, "203.0.113.10", "Mozilla/5.0 Chrome/130.0.0.0")
    m.analytics.session_set_model(500, "models/gemini-3.8-live", "无")
    m.analytics.session_bump(500, "user_turns", 5)
    m.analytics.session_end(500)
    if hasattr(m.ws_proxy, "n"):
        delattr(m.ws_proxy, "n")

    async def fake_upstream(request):
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        # 读 setup 帧
        await ws.receive()
        await ws.send_str(json.dumps({"setupComplete": {}}))
        # 读 clientContent 文本提问
        await ws.receive()
        await ws.send_str(json.dumps({"serverContent": {"outputTranscription": {"text": "好的，马上导航。"}}}))
        # 仅发独立 interactionStatus=IDLE（无 turnComplete）
        await ws.send_str(json.dumps({"serverContent": {"interactionStatus": "IDLE"}}))
        await ws.close(code=1000, message=b"")
        return ws

    up = web.Application(); up.router.add_get("/up", fake_upstream)
    r1 = web.AppRunner(up); await r1.setup(); s1 = web.TCPSite(r1, "127.0.0.1", 18703); await s1.start()
    m.UPSTREAM = "ws://127.0.0.1:18703/up?key="
    app = web.Application(); app.router.add_get("/ws", m.ws_proxy)
    r2 = web.AppRunner(app); await r2.setup(); s2 = web.TCPSite(r2, "127.0.0.1", 18704); await s2.start()
    try:
        async with ClientSession() as cs:
            async with cs.ws_connect("ws://127.0.0.1:18704/ws") as ws:
                await ws.send_str(json.dumps({
                    "setup": {
                        "model": "models/gemini-4-live",
                        "generationConfig": {
                            "thinkingConfig": {"thinkingLevel": "LOW"},
                            "speechConfig": {
                                "languageCode": "zh-CN",
                                "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "zh-cn-techagent-1"}},
                            },
                        },
                    }
                }))
                await ws.receive()  # setupComplete
                await ws.send_str(json.dumps({
                    "clientContent": {
                        "turns": [{"role": "user", "parts": [{"text": "带我去百丽宫"}]}],
                        "turnComplete": True,
                    }
                }))
                while True:
                    msg = await ws.receive()
                    if msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSING, WSMsgType.CLOSED, WSMsgType.ERROR):
                        break
    finally:
        await r2.cleanup(); await r1.cleanup()


async def main():
    test_classify()
    frames, code, reason = await run_relay_case(1008, QUOTA_REASON, 1008)
    check("relay: setupComplete 正常透传", frames == [json.dumps({"setupComplete": {}})], str(frames))
    check("relay: 上游 1008 配额关闭码原样透传给浏览器", code == 1008, f"code={code}")
    check("relay: 配额原因文本原样透传（截断 ≤120B）", reason.startswith("Quota exceeded for quota metric"), f"reason={reason!r}")

    frames, code, reason = await run_relay_case(1008, IDLE_REASON, 1008)
    check("relay: 上游 1008 空闲超时原样透传供前端静默休眠",
          code == 1008 and "inactivity" in reason, f"code={code} reason={reason!r}")

    frames, code, reason = await run_relay_case(1008, POLICY_REASON, 1008)
    check("relay: 上游 1008 策略错误原样透传",
          code == 1008 and "not found" in reason, f"code={code} reason={reason!r}")

    frames, code, reason = await run_relay_case(1007, PROTOCOL_REASON, 1007)
    check("relay: 上游 1007 协议拒绝原样透传",
          code == 1007 and "scheduling is not supported" in reason, f"code={code} reason={reason!r}")

    frames, code, reason = await run_relay_case(1011, "Resource exhausted, please try again later", 1011)
    check("relay: 上游 1011 容量关闭码透传", code == 1011 and "Resource exhausted" in reason, f"code={code} reason={reason!r}")
    frames, code, reason = await run_relay_case(1000, "", 1000)
    check("relay: 上游 1000 正常关闭透传", code == 1000, f"code={code}")

    # 验证日志分级：1008 idle 走 [INFO] [WS_CONN]，1008 quota 走 [ERROR] [QUOTA]，1008 policy 走 [WARN] [WS_CONN]，1007 protocol 走 [ERROR] [WS_CONN]
    evs = logger_mod.get_recent_events(limit=100)
    idle_ev = [e for e in evs if "kind=idle" in e.get("message", "")]
    quota_ev = [e for e in evs if "kind=quota" in e.get("message", "")]
    policy_ev = [e for e in evs if "kind=policy" in e.get("message", "")]
    proto_ev = [e for e in evs if "kind=protocol" in e.get("message", "")]
    err_evs = logger_mod.get_recent_events(limit=100, level="ERROR")
    check("log: 1008 inactivity 记录为 INFO/WS_CONN (不再打 ERROR/QUOTA)",
          bool(idle_ev) and idle_ev[-1]["category"] == "WS_CONN" and idle_ev[-1]["level"] == "INFO",
          str(idle_ev[-1] if idle_ev else None))
    check("log: 1008 quota 记录为 ERROR/QUOTA",
          bool(quota_ev) and quota_ev[-1]["category"] == "QUOTA" and quota_ev[-1]["level"] == "ERROR",
          str(quota_ev[-1] if quota_ev else None))
    check("log: 1008 policy 记录为 WARN/WS_CONN",
          bool(policy_ev) and policy_ev[-1]["category"] == "WS_CONN" and policy_ev[-1]["level"] == "WARN",
          str(policy_ev[-1] if policy_ev else None))
    check("log: 1007 protocol 记录为 ERROR/WS_CONN 且进入 --errors 过滤结果",
          bool(proto_ev) and proto_ev[-1]["category"] == "WS_CONN" and proto_ev[-1]["level"] == "ERROR" and
          any("kind=protocol" in e.get("message", "") and "code=1007" in e.get("message", "") for e in err_evs),
          str(proto_ev[-1] if proto_ev else None))

    # 验证重启单调递增 cid、setup 音色/语种日志、client_text user_turns 与独立 IDLE model_turns
    await run_interactive_case()
    check("restart: ws_proxy.n 从历史最大 client_id=500 递增至 501", m.ws_proxy.n == 501, f"n={m.ws_proxy.n}")
    evs2 = logger_mod.get_recent_events(limit=100)
    setup_ev = [e for e in evs2 if e.get("client_id") == 501 and e.get("message", "").startswith("setup:")]
    check("log: setup 记录包含音色与语种 (zh-cn-techagent-1 / zh-CN)",
          bool(setup_ev) and "音色=zh-cn-techagent-1" in setup_ev[-1]["message"] and "语种=zh-CN" in setup_ev[-1]["message"],
          str(setup_ev[-1]["message"] if setup_ev else None))
    stats = m.analytics.get_stats(days=30, include_bots=True)
    sess_by_id = {x["client_id"]: x for x in stats["recent_sessions"]}
    check("db: 历史 #500 未被覆写且新会话 #501 准确统计 client_text user_turns=1 与独立 IDLE model_turns=1",
          sess_by_id.get(500, {}).get("user_turns") == 5 and
          sess_by_id.get(501, {}).get("user_turns") == 1 and
          sess_by_id.get(501, {}).get("model_turns") == 1,
          f"#500={sess_by_id.get(500)} #501={sess_by_id.get(501)}")

    print(f"\n{passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    asyncio.run(main())
