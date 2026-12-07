#!/usr/bin/env python3
"""analytics.py 访客与 API 用量统计模块单元测试。

运行： python3 server/tests/analytics_test.py
使用独立的临时 SQLite 文件，绝不污染生产 logs/analytics.db。
"""
import os
import sys
import time
import tempfile
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER_DIR = os.path.dirname(HERE)
sys.path.insert(0, SERVER_DIR)

# 必须在 import analytics 之前指定临时库路径
_TMP_DB = os.path.join(tempfile.mkdtemp(prefix="mlstats_"), "analytics_test.db")
os.environ["STATS_DB"] = _TMP_DB

import analytics  # noqa: E402

passed = 0
failed = 0


def assert_(name, cond, detail=""):
    global passed, failed
    if cond:
        passed += 1
        print(f"PASS [{name}]" + (f" {detail}" if detail else ""))
    else:
        failed += 1
        print(f"FAIL [{name}]" + (f" {detail}" if detail else ""))


UA_CHROME_MAC = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                 "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
UA_SAFARI_IPHONE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 "
                    "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1")
UA_ANDROID_TABLET = ("Mozilla/5.0 (Linux; Android 14; SM-X910) AppleWebKit/537.36 "
                     "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")
UA_GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"


def main():
    analytics.init_db()
    analytics.reset_all()

    # ---------------- T1 User-Agent 解析：设备 / 浏览器 / 操作系统 ----------------
    m = analytics.parse_ua(UA_CHROME_MAC)
    assert_("T1 桌面 Chrome/macOS 解析正确",
            m == {"device": "桌面", "browser": "Chrome", "os": "macOS"}, str(m))
    i = analytics.parse_ua(UA_SAFARI_IPHONE)
    assert_("T1 iPhone Safari/iOS 解析正确",
            i == {"device": "手机", "browser": "Safari", "os": "iOS"}, str(i))
    t = analytics.parse_ua(UA_ANDROID_TABLET)
    assert_("T1 Android 平板（无 Mobile 标识）识别为平板",
            t["device"] == "平板" and t["os"] == "Android", str(t))
    assert_("T1 空 UA 全部归为未知",
            analytics.parse_ua("") == {"device": "未知", "browser": "未知", "os": "未知"})

    # ---------------- T2 爬虫识别 ----------------
    assert_("T2 Googlebot 判定为爬虫", analytics.is_bot_ua(UA_GOOGLEBOT) is True)
    assert_("T2 python-requests 判定为爬虫", analytics.is_bot_ua("python-requests/2.31.0") is True)
    assert_("T2 真实 Chrome 不是爬虫", analytics.is_bot_ua(UA_CHROME_MAC) is False)

    # ---------------- T3 统计路径过滤（静态资源与看板轮询不计入 API 用量）----------------
    assert_("T3 /api/directions 计入统计", analytics.should_count("/api/directions") is True)
    assert_("T3 首页 / 计入统计", analytics.should_count("/") is True)
    assert_("T3 /static/app.js 不计入", analytics.should_count("/static/app.js") is False)
    assert_("T3 /api/stats 自身轮询不计入", analytics.should_count("/api/stats") is False)
    assert_("T3 /healthz 探活不计入", analytics.should_count("/healthz") is False)
    assert_("T3 /ws 长连接不计入 HTTP 用量（由 sessions 单独统计）",
            analytics.should_count("/ws") is False)

    # ---------------- T4 访客记录：新访客 / 回访 / 独立访客去重 ----------------
    v1, v2 = analytics.new_visitor_id(), analytics.new_visitor_id()
    assert_("T4 访客 ID 唯一且为 32 位 hex", v1 != v2 and len(v1) == 32)
    analytics.record_visit(v1, "203.0.113.5", UA_CHROME_MAC, "https://x.com", "/", True)
    analytics.record_visit(v1, "203.0.113.5", UA_CHROME_MAC, "", "/", False)   # 同一访客回访
    analytics.record_visit(v2, "198.51.100.9", UA_SAFARI_IPHONE, "", "/", True)
    analytics.record_visit(analytics.new_visitor_id(), "8.8.8.8", UA_GOOGLEBOT, "", "/", True)  # 爬虫

    s = analytics.get_stats(days=30)
    assert_("T4 PV 统计为 3（已排除爬虫）", s["totals"]["visits"] == 3, str(s["totals"]["visits"]))
    assert_("T4 独立访客为 2（同一 Cookie 回访不重复计人）",
            s["totals"]["unique_visitors"] == 2, str(s["totals"]["unique_visitors"]))
    assert_("T4 独立 IP 为 2", s["totals"]["unique_ips"] == 2, str(s["totals"]["unique_ips"]))
    assert_("T4 新访客数为 2", s["totals"]["new_visitors"] == 2, str(s["totals"]["new_visitors"]))
    assert_("T4 爬虫命中单独计数为 1", s["totals"]["bot_hits"] == 1, str(s["totals"]["bot_hits"]))
    assert_("T4 今日访问数同步", s["today"]["visits"] == 3 and s["today"]["unique_visitors"] == 2)

    sb = analytics.get_stats(days=30, include_bots=True)
    assert_("T4 开启含爬虫后 PV 变为 4", sb["totals"]["visits"] == 4, str(sb["totals"]["visits"]))

    # ---------------- T5 API 调用统计：次数 / 平均耗时 / 错误数 ----------------
    analytics.record_api_call("/api/directions", "GET", 200, 120.0, v1, "203.0.113.5", UA_CHROME_MAC)
    analytics.record_api_call("/api/directions", "GET", 200, 80.0, v1, "203.0.113.5", UA_CHROME_MAC)
    analytics.record_api_call("/api/directions", "GET", 400, 40.0, v2, "198.51.100.9", UA_SAFARI_IPHONE)
    analytics.record_api_call("/api/geo", "GET", 200, 300.0, v2, "198.51.100.9", UA_SAFARI_IPHONE)
    analytics.record_api_call("/api/geo", "GET", 200, 10.0, "", "8.8.8.8", UA_GOOGLEBOT)   # 爬虫调用

    s = analytics.get_stats(days=30)
    assert_("T5 API 总调用数为 4（排除爬虫）", s["totals"]["api_calls"] == 4, str(s["totals"]["api_calls"]))
    assert_("T5 API 错误数为 1", s["totals"]["api_errors"] == 1, str(s["totals"]["api_errors"]))
    eps = {e["endpoint"]: e for e in s["by_endpoint"]}
    assert_("T5 /api/directions 计 3 次", eps["/api/directions"]["calls"] == 3)
    assert_("T5 /api/directions 平均耗时为 80ms",
            abs(eps["/api/directions"]["avg_ms"] - 80.0) < 0.01, str(eps["/api/directions"]["avg_ms"]))
    assert_("T5 /api/geo 排除爬虫后计 1 次", eps["/api/geo"]["calls"] == 1)

    # ---------------- T6 Live 会话：模型 / 语音时长 / 轮次 / 打断 ----------------
    analytics.session_start(101, "203.0.113.5", UA_CHROME_MAC, v1)
    analytics.session_set_model(101, "models/gemini-3.8-live", "无")
    for _ in range(50):                                  # 50 帧 × 40ms = 2.0s 语音
        analytics.session_bump(101, "audio_frames")
    analytics.session_bump(101, "user_turns", 3)
    analytics.session_bump(101, "model_turns", 2)
    analytics.session_bump(101, "interrupts", 4)
    analytics.session_bump(101, "searches")
    analytics.record_tool_event(101, "start_navigation", {"destination": "义安城", "travel_mode": "DRIVING"})
    analytics.session_bump(101, "tool_calls")
    analytics.record_tool_event(101, "start_navigation", {"destination": "义安城", "travel_mode": "WALKING"})
    analytics.session_bump(101, "tool_calls")
    time.sleep(0.05)
    analytics.session_end(101)

    analytics.session_start(102, "198.51.100.9", UA_SAFARI_IPHONE, v2)
    analytics.session_set_model(102, "models/gemini-3.1-flash-live-preview")
    analytics.session_bump(102, "user_turns")
    analytics.record_tool_event(102, "start_navigation", {"destination": "滨海湾金沙"})
    analytics.session_bump(102, "tool_calls")
    analytics.session_end(102)

    analytics.session_start(103, "8.8.8.8", UA_GOOGLEBOT)      # 爬虫会话，应被过滤
    analytics.session_end(103)

    s = analytics.get_stats(days=30)
    tt = s["totals"]
    assert_("T6 会话总数为 2（排除爬虫会话）", tt["sessions"] == 2, str(tt["sessions"]))
    assert_("T6 语音时长换算正确 (50帧×40ms = 2s ≈ 0.0 分)",
            abs(tt["voice_minutes"] - round(2.0 / 60.0, 1)) < 0.01, str(tt["voice_minutes"]))
    assert_("T6 用户提问轮次累计为 4", tt["user_turns"] == 4, str(tt["user_turns"]))
    assert_("T6 模型回复轮次累计为 2", tt["model_turns"] == 2, str(tt["model_turns"]))
    assert_("T6 工具调用累计为 3", tt["tool_calls"] == 3, str(tt["tool_calls"]))
    assert_("T6 打断次数累计为 4", tt["interrupts"] == 4, str(tt["interrupts"]))
    assert_("T6 联网搜索累计为 1", tt["searches"] == 1, str(tt["searches"]))
    assert_("T6 会话时长为正数", tt["session_minutes"] >= 0 and tt["avg_session_s"] >= 0)

    models = {m["model"]: m for m in s["by_model"]}
    assert_("T6 3.8 Live 模型会话归类正确",
            models.get("models/gemini-3.8-live", {}).get("sessions") == 1, str(list(models)))
    assert_("T6 3.8 Live 打断数归类正确",
            models.get("models/gemini-3.8-live", {}).get("interrupts") == 4)
    assert_("T6 3.1 Live 模型会话归类正确",
            models.get("models/gemini-3.1-flash-live-preview", {}).get("sessions") == 1)

    # ---------------- T7 工具调用与热门目的地聚合 ----------------
    tools = {t["tool_name"]: t["count"] for t in s["top_tools"]}
    assert_("T7 start_navigation 工具调用合计 3 次", tools.get("start_navigation") == 3, str(tools))
    dests = {d["destination"]: d["count"] for d in s["top_destinations"]}
    assert_("T7 义安城为最热目的地（2 次）", dests.get("义安城") == 2, str(dests))
    assert_("T7 滨海湾金沙记录 1 次", dests.get("滨海湾金沙") == 1)
    assert_("T7 热门目的地按次数倒序", s["top_destinations"][0]["destination"] == "义安城")

    # ---------------- T8 地理位置回填（/geo 反查成功后补写历史记录）----------------
    analytics.cache_geo("203.0.113.5", "新加坡", "新加坡")
    s = analytics.get_stats(days=30)
    regions = {(r["country"], r["city"]): r for r in s["by_region"]}
    assert_("T8 地理位置成功回填至访客记录",
            regions.get(("新加坡", "新加坡"), {}).get("visits") == 2, str(list(regions)))
    sess_sg = [x for x in s["recent_sessions"] if x["city"] == "新加坡"]
    assert_("T8 地理位置同步回填至会话记录", len(sess_sg) == 1, str(len(sess_sg)))

    # ---------------- T9 设备与浏览器维度聚合 ----------------
    dev = {d["device"]: d["visits"] for d in s["by_device"]}
    assert_("T9 桌面访问 2 次、手机 1 次", dev.get("桌面") == 2 and dev.get("手机") == 1, str(dev))
    brw = {b["browser"]: b["visits"] for b in s["by_browser"]}
    assert_("T9 Chrome 2 次、Safari 1 次", brw.get("Chrome") == 2 and brw.get("Safari") == 1, str(brw))

    # ---------------- T10 每日趋势与明细列表 ----------------
    today = datetime.now().strftime("%Y-%m-%d")
    days = {d["day"]: d for d in s["by_day"]}
    assert_("T10 今日趋势含访问/会话/API 三条序列",
            days[today]["visits"] == 3 and days[today]["sessions"] == 2 and days[today]["api_calls"] == 4,
            str(days.get(today)))
    assert_("T10 最近访客明细返回 3 条且按时间倒序", len(s["recent_visitors"]) == 3)
    assert_("T10 访客明细含可读时间与短 ID",
            bool(s["recent_visitors"][0]["time"]) and len(s["recent_visitors"][0]["visitor_short"]) == 8)
    assert_("T10 最近会话明细返回 2 条", len(s["recent_sessions"]) == 2)
    assert_("T10 会话明细模型名已去掉 models/ 前缀",
            all(not x["model_short"].startswith("models/") for x in s["recent_sessions"]))

    # ---------------- T11 重复 session_start 不产生重复会话且不覆写历史计数（DEF-10）----------------
    analytics.session_start(101, "203.0.113.5", UA_CHROME_MAC, v1)
    analytics.session_set_model(101, "models/should-not-overwrite", "HIGH")
    analytics.session_end(101)
    s = analytics.get_stats(days=30)
    assert_("T11 相同 client_id 重复开启仅保留一条会话", s["totals"]["sessions"] == 2,
            str(s["totals"]["sessions"]))
    assert_("T11 重复 session_start/end 不覆写已有历史会话计数与模型",
            s["totals"]["user_turns"] == 4 and s["totals"]["model_turns"] == 2 and
            s["totals"]["tool_calls"] == 3 and s["totals"]["searches"] == 1 and
            {m["model"] for m in s["by_model"]} == {"models/gemini-3.8-live", "models/gemini-3.1-flash-live-preview"},
            str(s["totals"]))

    # ---------------- T12 数据持久化：重连数据库后数据仍在 ----------------
    analytics._conn.close()
    analytics._conn = None
    s = analytics.get_stats(days=30)
    assert_("T12 SQLite 持久化生效，重连后数据不丢失",
            s["totals"]["visits"] == 3 and s["totals"]["sessions"] == 2)

    # ---------------- T13 时间范围过滤 ----------------
    s1 = analytics.get_stats(days=1)
    assert_("T13 单日范围仍可查到今日全部数据", s1["totals"]["visits"] == 3 and s1["range_days"] == 1)

    # ---------------- T14 互联网漏洞扫描器探测过滤 ----------------
    v_scan = analytics.new_visitor_id()
    analytics.record_visit(v_scan, "198.51.100.99", UA_CHROME_MAC, "", "/", True)
    analytics.record_api_call("/.env", "GET", 404, 1.0, v_scan, "198.51.100.99", UA_CHROME_MAC)
    analytics.record_api_call("/phpinfo.php", "GET", 404, 1.0, v_scan, "198.51.100.99", UA_CHROME_MAC)
    s_clean = analytics.get_stats(days=30, include_bots=False)
    eps_clean = {e["endpoint"] for e in s_clean["by_endpoint"]}
    assert_("T14 漏洞扫描 IP 被自动归为爬虫，不污染真实 PV", s_clean["totals"]["visits"] == 3,
            str(s_clean["totals"]["visits"]))
    assert_("T14 /.env 等 404 探测不进入 API 端点排行榜", "/.env" not in eps_clean and "/phpinfo.php" not in eps_clean)

    # ---------------- T15 Gemini 4 Live 单端点按思考档位区分统计 ----------------
    analytics.session_start(201, "203.0.113.5", UA_CHROME_MAC, v1)
    analytics.session_set_model(201, "models/gemini-4-live", "MINIMAL")
    analytics.session_bump(201, "user_turns", 1)
    analytics.session_bump(201, "model_turns", 1)
    analytics.session_end(201)

    analytics.session_start(202, "198.51.100.9", UA_SAFARI_IPHONE, v2)
    analytics.session_set_model(202, "models/gemini-4-live", "LOW")
    analytics.session_bump(202, "user_turns", 2)
    analytics.session_bump(202, "model_turns", 2)
    analytics.session_end(202)

    s_g4 = analytics.get_stats(days=30)
    g4_models = {m["model"]: m for m in s_g4["by_model"]}
    assert_("T15 Gemini 4 Live MINIMAL 与 LOW 在 by_model 中独立分组",
            g4_models.get("models/gemini-4-live", {}).get("sessions") == 1 and
            g4_models.get("models/gemini-4-live (thinking:LOW)", {}).get("sessions") == 1,
            str(list(g4_models)))
    g4_recent = {x["client_id"]: x["model_short"] for x in s_g4["recent_sessions"]}
    assert_("T15 recent_sessions 中 Gemini 4 Live LOW 附带 (LOW) 档位标识",
            g4_recent.get(201) == "gemini-4-live" and g4_recent.get(202) == "gemini-4-live (LOW)",
            str(g4_recent))

    # ---------------- T16 DEF-10: get_max_client_id 跨重启递增 + INSERT OR IGNORE 防覆写 ----------------
    assert_("T16 get_max_client_id 返回当前最大历史 client_id (202)",
            analytics.get_max_client_id() == 202, str(analytics.get_max_client_id()))
    analytics._conn.close()
    analytics._conn = None
    analytics._live_sessions.clear()
    assert_("T16 重连数据库（模拟服务重启）后 get_max_client_id 仍返回 202",
            analytics.get_max_client_id() == 202, str(analytics.get_max_client_id()))
    dup_ok = analytics.session_start(201, "198.51.100.88", UA_CHROME_MAC, v2)
    analytics.session_set_model(201, "models/evil-overwrite", "HIGH")
    analytics.session_end(201)
    assert_("T16 对已存在 client_id=201 再次 session_start 返回 False 且不覆写", dup_ok is False)
    next_cid = analytics.get_max_client_id() + 1
    assert_("T16 新会话单调递增至 203 并成功落库",
            next_cid == 203 and analytics.session_start(next_cid, "203.0.113.5", UA_CHROME_MAC, v1) is True)
    analytics.session_set_model(next_cid, "models/gemini-4-live", "MINIMAL")
    analytics.session_bump(next_cid, "user_turns", 2)
    analytics.session_bump(next_cid, "model_turns", 2)
    analytics.session_bump(next_cid, "searches", 1)
    analytics.session_end(next_cid)
    s_post = analytics.get_stats(days=30)
    post_models = {m["model"]: m for m in s_post["by_model"]}
    assert_("T16 重启后历史 201 完好保留，且新会话 203 正常累计（共 2 条 MINIMAL）",
            post_models.get("models/gemini-4-live", {}).get("sessions") == 2 and
            post_models.get("models/gemini-4-live", {}).get("user_turns") == 3 and
            "models/evil-overwrite" not in post_models,
            str(post_models))

    # ---------------- T17 by_model 补齐 model_turns / searches + get_stats 零写盘轮询 ----------------
    assert_("T17 by_model 包含 model_turns 与 searches 且聚合准确",
            post_models["models/gemini-3.8-live"].get("model_turns") == 2 and
            post_models["models/gemini-3.8-live"].get("searches") == 1 and
            post_models["models/gemini-4-live"].get("model_turns") == 3 and
            post_models["models/gemini-4-live"].get("searches") == 1 and
            post_models["models/gemini-4-live (thinking:LOW)"].get("model_turns") == 2,
            str(post_models))
    init_calls = []
    orig_init = analytics.init_db
    analytics.init_db = lambda: (init_calls.append(1), orig_init())[1]
    try:
        analytics.get_stats(days=30)
        analytics.get_stats(days=7)
    finally:
        analytics.init_db = orig_init
    assert_("T17 get_stats 轮询不再重复触发 init_db 写操作", len(init_calls) == 0, str(init_calls))
    assert_("T17 checkpoint_wal(PASSIVE) 可正常执行", analytics.checkpoint_wal("PASSIVE") is True)

    # ---------------- T18 DEF-12: logger.py 只读延迟打开 + WARN/ERROR/TOOL 过滤 ----------------
    import json
    import subprocess
    import logger as logger_mod

    # 1) 验证 fresh import logger/view_logs 时 RotatingFileHandler(delay=True) 不建立写句柄
    sub = subprocess.run(
        [
            sys.executable, "-c",
            "import sys; sys.path.insert(0, %r); import logger, view_logs; "
            "fh = [h for h in logger.logger.handlers if hasattr(h, 'delay')][0]; "
            "print(fh.delay, fh.stream is None)" % SERVER_DIR,
        ],
        capture_output=True, text=True, check=True,
    )
    assert_("T18 import logger/view_logs 启用 delay=True 且不打开写句柄 (防非 root PermissionError)",
            sub.stdout.strip() == "True True", sub.stdout.strip())

    # 2) 验证对 0444 只读日志文件创建 delay=True Handler 不抛 PermissionError
    ro_dir = tempfile.mkdtemp(prefix="mllog_ro_")
    ro_log = os.path.join(ro_dir, "maps_live.log")
    ro_jsonl = os.path.join(ro_dir, "events.jsonl")
    sample_lines = [
        "[2026-12-07 10:00:00.001] [INFO] [WS_CONN] [client #1] 正常连接",
        "[2026-12-07 10:00:01.002] [WARNING] [NAVIGATION] [client #1] 路线规划异常",
        "[2026-12-07 10:00:02.003] [WARN] [WS_CONN] [client #1] 兼容旧格式告警",
        "[2026-12-07 10:00:03.004] [ERROR] [QUOTA] [client #1] 429 配额超限",
        "[2026-12-07 10:00:04.005] [CRITICAL] [WS_CONN] [client #1] 严重故障",
        "[2026-12-07 10:00:05.006] [INFO] [TOOL_CALL] [client #1] 函数调用触发: start_navigation",
        "[2026-12-07 10:00:05.180] [INFO] [TOOL_RESP] [client #1] 函数返回下发: start_navigation",
    ]
    with open(ro_log, "w", encoding="utf-8") as f:
        f.write("\n".join(sample_lines) + "\n")
    sample_events = [
        {"timestamp": "2026-12-07 10:00:00.001", "category": "WS_CONN", "level": "INFO", "message": "ok"},
        {"timestamp": "2026-12-07 10:00:01.002", "category": "NAVIGATION", "level": "WARN", "message": "w1"},
        {"timestamp": "2026-12-07 10:00:02.003", "category": "WS_CONN", "level": "WARNING", "message": "w2"},
        {"timestamp": "2026-12-07 10:00:03.004", "category": "QUOTA", "level": "ERROR", "message": "e1"},
        {"timestamp": "2026-12-07 10:00:05.006", "category": "TOOL_CALL", "level": "INFO", "message": "tc"},
        {"timestamp": "2026-12-07 10:00:05.180", "category": "TOOL_RESP", "level": "INFO", "message": "tr"},
    ]
    with open(ro_jsonl, "w", encoding="utf-8") as f:
        for ev in sample_events:
            f.write(json.dumps(ev, ensure_ascii=False) + "\n")
    os.chmod(ro_log, 0o444)
    os.chmod(ro_jsonl, 0o444)
    try:
        from logging.handlers import RotatingFileHandler
        ro_fh = RotatingFileHandler(ro_log, maxBytes=1024, backupCount=1, encoding="utf-8", delay=True)
        assert_("T18 对 0444 只读日志文件初始化 RotatingFileHandler(delay=True) 无异常", ro_fh.stream is None)
        orig_txt, orig_js = logger_mod.TEXT_LOG_PATH, logger_mod.JSONL_LOG_PATH
        logger_mod.TEXT_LOG_PATH, logger_mod.JSONL_LOG_PATH = ro_log, ro_jsonl
        try:
            warn_lines = logger_mod.get_recent_logs(limit=50, level="WARN")
            err_lines = logger_mod.get_recent_logs(limit=50, level="ERROR")
            tool_lines = logger_mod.get_recent_logs(limit=50, category=("TOOL_CALL", "TOOL_RESP"))
            ev_err = logger_mod.get_recent_events(limit=50, level="WARN")
            ev_tools = logger_mod.get_recent_events(limit=50, category=("TOOL_CALL", "TOOL_RESP"))
        finally:
            logger_mod.TEXT_LOG_PATH, logger_mod.JSONL_LOG_PATH = orig_txt, orig_js
        assert_("T18 get_recent_logs(level='WARN') 匹配 [WARNING]/[WARN]/[ERROR]/[CRITICAL] 共 4 条",
                len(warn_lines) == 4, str(warn_lines))
        assert_("T18 get_recent_logs(level='ERROR') 匹配 [ERROR]/[CRITICAL] 共 2 条",
                len(err_lines) == 2, str(err_lines))
        assert_("T18 get_recent_logs(category=('TOOL_CALL','TOOL_RESP')) 同时含调用与返回",
                len(tool_lines) == 2, str(tool_lines))
        assert_("T18 get_recent_events(level='WARN') 供 --json --errors 生效 (3 条)",
                len(ev_err) == 3 and [e["level"] for e in ev_err] == ["WARN", "WARNING", "ERROR"],
                str(ev_err))
        assert_("T18 get_recent_events(category=('TOOL_CALL','TOOL_RESP')) 供 --json --tools 生效 (2 条)",
                len(ev_tools) == 2 and [e["category"] for e in ev_tools] == ["TOOL_CALL", "TOOL_RESP"],
                str(ev_tools))
    finally:
        os.chmod(ro_log, 0o644)
        os.chmod(ro_jsonl, 0o644)

    print(f"\n{passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
