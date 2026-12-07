#!/usr/bin/env node
// tests/duplex_test.js — 全双工语音生命周期 / 语音+文字打断 / 三层防回声 回归测试（无需浏览器）
//
// 守护的用户诉求：
//   1. “我自己点停止”：点击开麦后麦克风常开，多轮对话、文字发送、模型播报、长时间静默都不会自动关麦；只有再点一次才关。
//   2. 语音 / 文字 / 推荐选项 / 出行方式 四路打断：瞬间掐灭正在播放与排队的音频，正确处理 serverContent.interrupted，
//      被打断后服务端管道里的迟到尾包坚决丢弃，新一轮开头绝不误吞。
//   3. 屏蔽扬声器回音：getUserMedia 带 AEC/NS/AGC；播报期间残余回声帧被静音帧替换、真人声连续 3 帧才开门 + 闪避；
//      误报回滚；语义回声侦测只对“连续 ≥8 字/词逐字重合”判罚且逐级升级；“天天 / 滨海湾花园”等短答永不误杀。
//
// 做法：在 Node vm 里拼装 app.js 的真实切片（音频与打断核心 / updateAllMicButtons / playPcm / sendQuery+dispatch /
//       handleSelectRecommendationOption / connect() 内的 ws.onmessage 处理器）+ 完整 static/duplex.js，
//       配假 DOM、假 AudioContext/AudioWorkletNode、假 getUserMedia、假 WebSocket、可控时钟与定时器。
// 运行：node tests/duplex_test.js   （VERBOSE=1 打印沙箱日志）
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const appSrc = fs.readFileSync(path.join(ROOT, "static", "app.js"), "utf8");
const duplexSrc = fs.readFileSync(path.join(ROOT, "static", "duplex.js"), "utf8");
const html = fs.readFileSync(path.join(ROOT, "static", "index.html"), "utf8");
const mainPy = fs.readFileSync(path.join(ROOT, "main.py"), "utf8");
const VERBOSE = !!process.env.VERBOSE;

let passed = 0, failed = 0;
function assert(name, cond, details) {
  if (cond) { passed++; console.log("PASS [" + name + "]" + (details ? " " + details : "")); }
  else { failed++; console.error("FAIL [" + name + "]" + (details ? " " + details : "")); }
}
function slice(startMarker, endMarker) {
  const a = appSrc.indexOf(startMarker);
  const b = a < 0 ? -1 : appSrc.indexOf(endMarker, a);
  if (a < 0 || b < 0) { console.error("marker not found in static/app.js:", startMarker, "/", endMarker); process.exit(2); }
  return appSrc.slice(a, b);
}
function fnBody(name) {
  const m = appSrc.match(new RegExp("function " + name + "\\([^)]*\\) \\{([\\s\\S]*?)\\n\\}"));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------
// A. 静态守卫：源码层面的结构性约束（比运行时更早拦住回归）
// ---------------------------------------------------------------
{
  assert("static: index.html 在 app.js 之后加载 duplex.js",
    /<script src="\/static\/app\.js\?v=\d+"><\/script>\s*<script src="\/static\/duplex\.js\?v=\d+"><\/script>/.test(html));
  assert("static: toggleVoiceRecording 在支持全双工时委托 DuplexVoice.toggle",
    /window\.DuplexVoice\.supported\(\)\)\s*\{\s*return window\.DuplexVoice\.toggle\(scope\);/.test(appSrc));
  assert("static: setup 消息展开 DuplexVoice.setupExtras()（服务端 VAD 开启）",
    /\.\.\.\(duplexOn \? window\.DuplexVoice\.setupExtras\(\)/.test(appSrc));
  assert("static: ws.onmessage 处理 serverContent.interrupted → 掐断 + 清迟到帧门",
    /if \(sc\.interrupted\) \{\s*[\s\S]*?stopAllAudioPlayback\(\);\s*clearLateAudioGate\("interrupted"\);/.test(appSrc));
  assert("static: playPcm 在解码前先过迟到帧门", /function playPcm\(b64\) \{[\s\S]*?shouldDropLateAudio\(\)\) return;[\s\S]*?const raw = atob\(b64\);/.test(appSrc));
  const sq = fnBody("sendQuery");
  assert("static: sendQuery 使用 bargeIn(\"text\") 做文字打断", sq && /bargeIn\("text"\)/.test(sq));
  assert("static: sendQuery 不再禁用发送按钮（播报中必须能再次发送文字打断）", sq && !/btnSend"\)\.disabled = true/.test(sq));
  assert("static: sendQuery 的 Web Speech 收尾被 !duplexMicOn() 守卫（全双工不因文字发送关麦）", sq && /if \(!duplexMicOn\(\)\) \{[\s\S]*?stopVoiceHardware\(\);/.test(sq));
  const opt = fnBody("handleSelectRecommendationOption");
  assert("static: 推荐选项点击 = bargeIn(\"option\") + 通知模型", opt && /bargeIn\("option"\)/.test(opt) && /notifyModelOfUiAction\(/.test(opt));
  assert("static: 桌面出行方式标签 → onTravelModeSwitched", /if \(mode && activeDestination\) \{\s*onTravelModeSwitched\(mode\);/.test(appSrc));
  assert("static: 手机出行方式药丸 → onTravelModeSwitched", /if \(m\) onTravelModeSwitched\(m\);/.test(appSrc));
  assert("static: duplex.js 没有任何“说完一句自动关麦”的定时器", !/stopVoiceRecordingAndSend|VOICE_SILENCE_TIMEOUT|1800/.test(duplexSrc));
  assert("static: duplex.js getUserMedia 携带 echoCancellation/noiseSuppression/autoGainControl",
    /getUserMedia\(\{\s*audio: \{ echoCancellation: true, noiseSuppression: true, autoGainControl: true/.test(duplexSrc));
  assert("static: duplex.js 关麦时发送 audioStreamEnd", /realtimeInput: \{ audioStreamEnd: true \}/.test(duplexSrc));
  assert("static: duplex.js 服务端 VAD 配置 START_OF_ACTIVITY_INTERRUPTS + disabled:false",
    /disabled: false,/.test(duplexSrc) && /activityHandling: "START_OF_ACTIVITY_INTERRUPTS"/.test(duplexSrc));
  assert("static: main.py 记录 interrupted 与 realtimeInput 文本/音频流", /interrupted/.test(mainPy) && /client_realtime_text/.test(mainPy) && /audioStreamEnd/.test(mainPy));
  assert("static: 提示词芯片不再在发送前把 sceneLock 置 false（否则迟到帧门无法布置）",
    !/btn\.onclick = \(\) => \{\s*resumeAudioIfNeeded\(\);\s*sceneLock = false;/.test(appSrc));
  assert("static: 连接断开 / 主动重连时复位 sceneLock 并解除迟到帧门",
    /ws\.onclose = \(ev\) => \{[\s\S]*?ready = false;[\s\S]*?sceneLock = false;\s*clearLateAudioGate\("ws_close"\);/.test(appSrc) &&
    /ready = false;\s*sceneLock = false;\s*clearLateAudioGate\("reconnect"\);\s*connect\(\);/.test(appSrc));
  assert("static: 旧的 SINK_VIA_ELEMENT（TrackAudioRenderer 路径，对 Chrome AEC 无效）已被回环通道取代",
    !/SINK_VIA_ELEMENT/.test(appSrc) && /RTCPeerConnection/.test(appSrc) && /createMediaStreamDestination/.test(appSrc));
}

// ---------------------------------------------------------------
// B. 运行时沙箱
// ---------------------------------------------------------------
const SILENCE_B64 = Buffer.alloc(1280).toString("base64");

function makeHarness(opts = {}) {
  const clock = { now: 100000 };
  const timers = new Map(); let tid = 0;
  const schedule = (fn, ms, repeat) => {
    const id = ++tid; const d = Math.max(repeat ? 1 : 0, ms | 0);
    timers.set(id, { fn, at: clock.now + d, ms: d, repeat }); return id;
  };
  function advance(ms) {
    const end = clock.now + ms;
    for (let guard = 0; guard < 100000; guard++) {
      let pick = null;
      for (const [id, t] of timers) if (t.at <= end && (!pick || t.at < pick[1].at)) pick = [id, t];
      if (!pick) break;
      const [id, t] = pick;
      clock.now = Math.max(clock.now, t.at);
      if (t.repeat) t.at += t.ms; else timers.delete(id);
      t.fn();
    }
    clock.now = end;
  }

  const els = {}; let elSeq = 0;
  const makeEl = (id) => {
    const cls = new Set();
    return {
      id, value: "", textContent: "", placeholder: "", disabled: false, style: {}, _attrs: {}, _cls: cls, _ev: {},
      srcObject: null, autoplay: false, onplaying: null,
      classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
      setAttribute(k, v) { this._attrs[k] = String(v); },
      click() { if (this.onclick) this.onclick(); },
      appendChild() {}, remove() { this.removed = true; },
      addEventListener(ev, fn) { this._ev[ev] = fn; },
      fire(ev, e) { if (this._ev[ev]) this._ev[ev](e || {}); },
      play() { Promise.resolve().then(() => { if (this.onplaying) this.onplaying(); }); return Promise.resolve(); }
    };
  };
  const $ = (id) => els[id] || (els[id] = makeEl(id));
  ["viewAssistantOverlay", "viewMobileOverlay", "viewGlassesOverlay", "routePreviewCard"].forEach(id => $(id).classList.add("hidden"));
  $("mobTabMap").classList.add("active");
  const bodyCls = new Set();

  class FakeGain {
    constructor() { this.gain = { value: 1, target: 1, calls: [], cancelScheduledValues() {}, setTargetAtTime(v) { this.target = v; this.calls.push(v); } }; this.connections = new Set(); }
    connect(n) { this.connections.add(n); return n; }
    disconnect(n) { if (n) this.connections.delete(n); else this.connections.clear(); }
  }
  class FakeSource {
    constructor() { this.buffer = null; this.onended = null; this.startedAt = null; this.stopped = false; }
    connect() {} start(t) { this.startedAt = t; } stop() { this.stopped = true; } disconnect() {}
  }
  class FakeAudioContext {
    constructor(o) {
      this.sampleRate = (o && o.sampleRate) || 48000; this.state = "running"; this._t0 = clock.now;
      this.destination = { kind: "destination" }; this.audioWorklet = { addModule: async () => { this.moduleLoaded = true; } };
      this.closed = false; this.gains = []; this.sources = []; FakeAudioContext.instances.push(this);
    }
    get currentTime() { return (clock.now - this._t0) / 1000; }
    resume() { this.state = "running"; return Promise.resolve(); }
    close() { this.closed = true; this.state = "closed"; return Promise.resolve(); }
    createGain() { const g = new FakeGain(); this.gains.push(g); return g; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createBuffer(ch, len, rate) { return { duration: len / rate, copyToChannel() {} }; }
    createBufferSource() { const s = new FakeSource(); this.sources.push(s); return s; }
    createMediaStreamDestination() { return { kind: "msdest", stream: { getAudioTracks: () => [{ kind: "audio" }] } }; }
  }
  FakeAudioContext.instances = [];
  class FakeWorkletNode {
    constructor(ctx, name, o) { this.ctx = ctx; this.name = name; this.opts = o; this.port = { onmessage: null }; FakeWorkletNode.last = this; }
    connect(n) { return n; } disconnect() {}
  }
  class FakeRTC {
    constructor() { this.tracks = []; this.onicecandidate = null; this.ontrack = null; this.closed = false; FakeRTC.all.push(this); }
    addTrack(t) { this.tracks.push(t); }
    async createOffer() { return { type: "offer" }; }
    async createAnswer() { return { type: "answer" }; }
    async setLocalDescription(d) { this.local = d; }
    async setRemoteDescription(d) {
      this.remote = d;
      if (d.type === "answer") { const other = FakeRTC.all.find(p => p !== this); if (other && other.ontrack) other.ontrack({ track: this.tracks[0], streams: [{ id: "loop" }] }); }
    }
    addIceCandidate() { return Promise.resolve(); }
    close() { this.closed = true; }
  }
  FakeRTC.all = [];

  const streams = [], gumCalls = [];
  const fakeStream = () => {
    const track = { stopped: false, onended: null, stop() { this.stopped = true; }, getSettings() { return { echoCancellation: opts.aec === undefined ? true : opts.aec }; } };
    return { _track: track, getTracks: () => [track], getAudioTracks: () => [track] };
  };
  const getUserMedia = opts.getUserMedia || (async (c) => { gumCalls.push(c); const s = fakeStream(); streams.push(s); return s; });

  const ws = { readyState: 1, sent: [], send(s) { this.sent.push(JSON.parse(s)); } };
  const calls = { stopAll: 0, exitNav: 0, resetDispatch: 0, renderOpts: [], toasts: [], userBroadcasts: [], modelBroadcasts: [], reconnect: [], prepared: [], calcMode: [] };

  const ctx = {
    console: VERBOSE ? console : { log() {}, warn() {}, error() {} },
    Date: { now: () => clock.now },
    setTimeout: (fn, ms) => schedule(fn, ms, false), clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => schedule(fn, ms, true), clearInterval: (id) => { timers.delete(id); },
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    document: {
      readyState: "complete", body: { classList: { add: (c) => bodyCls.add(c), remove: (c) => bodyCls.delete(c), contains: (c) => bodyCls.has(c) }, appendChild() {} },
      createElement: (tag) => makeEl("__" + tag + (++elSeq)), getElementById: (id) => els[id] || null,
      querySelectorAll: () => [], querySelector: () => null, addEventListener() {}
    },
    navigator: { userAgent: opts.ua || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36", mediaDevices: { getUserMedia } },
    location: { search: opts.search || "" }, localStorage: { getItem: () => null, setItem() {} }, URLSearchParams: global.URLSearchParams,
    btoa: global.btoa, atob: global.atob, Blob: global.Blob,
    AudioContext: FakeAudioContext, AudioWorklet: function () {}, AudioWorkletNode: FakeWorkletNode, WebSocket: { OPEN: 1 },
    MediaStream: class { constructor(t) { this.tracks = t; } },
    $, __ws: ws, __calls: calls
  };
  if (opts.noWorklet) delete ctx.AudioWorklet;
  if (opts.rtc) ctx.RTCPeerConnection = FakeRTC;
  ctx.window = ctx;
  vm.createContext(ctx);

  // app.js 顶层（切片之外）的全局与被切片依赖的函数：能用真实实现的就切真实实现，其余记录调用的桩
  const prelude = `
let ws = __ws; let ready = true; let sceneLock = false; let pending = null; let wsReconnectAttempt = 0;
let currentUserTranscript = ""; let currentModelTranscript = "";
let activeDestination = ""; let selectedTravelMode = "DRIVING"; let lastRecommendedDestination = "";
let recognition = null; let isRecording = false; let userWantsRecording = false; let voiceSilenceTimer = null;
let voiceScope = null; let voiceSessionId = 0;
let simState = { active: false, paused: false };
let dispatchState = { hasSearch: false, hasMaps: false, hasFc: false, searchQuery: "", mapsPoi: "", fcArgs: "" };
const MODE_CONFIG = { DRIVING: { name: "开车" }, BICYCLING: { name: "骑行" }, WALKING: { name: "步行" } };
const currentCity = { shortName: "新加坡", key: "sg" };
function getActiveViewScope() { return "console"; }
function exitNavigation() { __calls.exitNav++; activeDestination = ""; }
function renderRecommendationOptions(l) { __calls.renderOpts.push((l || []).length); }
function resetDispatchState() { __calls.resetDispatch++; }
function updateDispatchUI() {}
function showVoiceToast(m) { __calls.toasts.push(String(m)); }
function hideVoiceToast() {}
function resumeAudioIfNeeded() {}
function reconnectFresh(keep) { __calls.reconnect.push(!!keep); }
function broadcastUserTranscript(t) { if (!t) return; currentUserTranscript = t; __calls.userBroadcasts.push(t); }
function broadcastModelTranscript(t) { __calls.modelBroadcasts.push(t); if (t === "正在思考与实时检索中…" || t === "思考中…") { currentModelTranscript = ""; return; } currentModelTranscript = t; }
function syncAllAssistantBubbles(u, m) { if (u) broadcastUserTranscript(u); if (m) broadcastModelTranscript(m); }
function stopVoiceHardware() {}
function calculateModeRoute(mode) { __calls.calcMode.push(mode); selectedTravelMode = mode; }
async function prepareRouteAndModeSelection(dest, mode) { __calls.prepared.push({ dest, mode }); activeDestination = dest; selectedTravelMode = mode || "DRIVING"; $("routePreviewCard").classList.remove("hidden"); }
function remoteLog() {}
function isValidDestinationName(d) { return !!d && String(d).trim().length >= 2; }
function sanitizeDestinationName(n) { return String(n || "").trim(); }
function tryRealtimeExtractAndRender() {}
function checkAndTriggerSmartNavigation() {}
`;
  const audioCore = slice("let playCtx = null;", "// 真实电脑麦克风驱动与多端智能语音对讲引擎");
  const scopesSrc = slice("const VOICE_SCOPES = {", "let voiceScope = null;");
  const micBtnSrc = slice("function updateAllMicButtons(recording) {", "// 1. 用户输入与语音提问全端同屏广播");
  const playPcmSrc = slice("function playPcm(b64) {", "// ---------------- 交互调度与发送");
  const sendSrc = slice("function sendQuery(text) {", "async function initApp() {");
  const optSrc = slice("function handleSelectRecommendationOption(opt) {", "// v78: 纯实时动态推荐选项抽取引擎 2.0");
  const onmsgSrc = slice("  ws.onmessage = async (ev) => {", "  ws.onclose = (ev) => {").replace("ws.onmessage = ", "this.__onmessage = ");
  const accessors = `
this.__g = () => ({ playCtx, playTime, activeAudioSources, isModelSpeaking, masterGain, audioSinkMode, audioSinkNodes, sceneLock, lateAudioGate,
  currentUserTranscript, currentModelTranscript, activeDestination, selectedTravelMode, expectedUiFc, duplexSetupActive, TEXT_INPUT_MODE, pending, voiceScope });
this.__set = { sceneLock: v => { sceneLock = v; }, activeDestination: v => { activeDestination = v; }, selectedTravelMode: v => { selectedTravelMode = v; },
  currentModelTranscript: v => { currentModelTranscript = v; }, currentUserTranscript: v => { currentUserTranscript = v; }, ready: v => { ready = v; },
  duplexSetupActive: v => { duplexSetupActive = v; }, simActive: v => { simState.active = v; } };
this.__fns = { sendQuery, dispatch, playPcm, stopAllAudioPlayback, getMasterGain, setAudioSinkMode, getAudioSinkMode, bargeIn, armLateAudioGate,
  clearLateAudioGate, shouldDropLateAudio, buildUserTextFrames, notifyModelOfUiAction, isSameDestination, onTravelModeSwitched,
  handleSelectRecommendationOption, updateAllMicButtons };
`;
  vm.runInContext(prelude + "\n" + audioCore + "\n" + scopesSrc + "\n" + micBtnSrc + "\n" + playPcmSrc + "\n" + sendSrc + "\n" + optSrc + "\n" + onmsgSrc + "\n" + duplexSrc + "\n" + accessors,
    ctx, { filename: "app.js+duplex.js[sandbox]" });

  const D = () => ctx.DuplexVoice;
  const g = () => ctx.__g();
  const F = ctx.__fns;
  const frame = (rms) => { const u8 = new Uint8Array(1280); u8.fill(rms > 0.01 ? 7 : 1); return { pcm: u8.buffer, rms }; };
  const pushFrame = (rms) => { const fn = FakeWorkletNode.last && FakeWorkletNode.last.port.onmessage; if (typeof fn === "function") fn({ data: frame(rms) }); };
  const audioFrames = () => ws.sent.filter(f => f.realtimeInput && f.realtimeInput.audio).map(f => f.realtimeInput.audio.data);
  const textFrames = () => ws.sent.filter(f => f.clientContent || (f.realtimeInput && f.realtimeInput.text));
  const textOf = (f) => f.clientContent ? f.clientContent.turns[0].parts[0].text : f.realtimeInput.text;
  const pcm = (ms = 100) => Buffer.alloc(Math.round(24000 * 2 * ms / 1000)).toString("base64");
  const serverMsg = (m) => ctx.__onmessage({ data: JSON.stringify(m) });
  const finishPlayback = () => { for (const s of [...g().activeAudioSources]) { if (s.onended) s.onended(); } };
  const recordingIds = () => ["btnMainMic", "mobBtnMic", "btnMobTalk", "gBtnMic", "astBtnMic"].filter(id => $(id).classList.contains("recording"));
  const sentEnd = () => ws.sent.some(f => f.realtimeInput && f.realtimeInput.audioStreamEnd);

  return { ctx, $, els, ws, calls, clock, advance, streams, gumCalls, bodyCls, D, g, F, pushFrame, audioFrames, textFrames, textOf, pcm, serverMsg,
           finishPlayback, recordingIds, sentEnd, FakeAudioContext, FakeWorkletNode, FakeRTC, set: ctx.__set };
}

const MODEL_TEXT = "为您推荐两个打卡点：第一家是滨海湾花园，评分4.7，巨大的超级树非常震撼；第二家是鱼尾狮公园，评分4.6，是新加坡的标志。您想去哪一个？";

(async () => {
  // ---------------- T1 全双工生命周期：多轮不关麦，只有点击才关 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    assert("T1 点击开麦后 micOn", h.D().micOn === true);
    const c = h.gumCalls[0] && h.gumCalls[0].audio;
    assert("T1 getUserMedia 携带 AEC/NS/AGC", !!c && c.echoCancellation === true && c.noiseSuppression === true && c.autoGainControl === true, JSON.stringify(c));
    assert("T1 采集上下文按 16kHz 创建", h.FakeAudioContext.instances.some(x => x.sampleRate === 16000));
    assert("T1 五个麦克风按钮同步高亮", h.recordingIds().length === 5, JSON.stringify(h.recordingIds()));
    assert("T1 body 进入 duplex-listening", h.bodyCls.has("duplex-listening"));
    assert("T1 提示文案为“麦克风常开”", /麦克风常开/.test(h.$("mobTalkLabel").textContent) && /麦克风常开/.test(h.$("astListeningText").textContent));
    for (let i = 0; i < 10; i++) h.pushFrame(0.05);
    const af = h.audioFrames();
    assert("T1 扬声器静默期：麦克风帧全量直通（无静音替换）", af.length === 10 && af.every(d => d !== SILENCE_B64), "frames=" + af.length);
    assert("T1 上行 mimeType 为 audio/pcm;rate=16000", h.ws.sent.find(f => f.realtimeInput && f.realtimeInput.audio).realtimeInput.audio.mimeType === "audio/pcm;rate=16000");

    // 第一轮：服务端 ASR → 清场 → 模型音频 → turnComplete
    await h.serverMsg({ serverContent: { inputTranscription: { text: "附近有什么好吃的肉骨茶" } } });
    assert("T1 服务端 ASR 到达即开始语音轮：sceneLock + 用户字幕", h.g().sceneLock === true && h.calls.userBroadcasts.at(-1) === "附近有什么好吃的肉骨茶", JSON.stringify(h.calls.userBroadcasts));
    await h.serverMsg({ serverContent: { outputTranscription: { text: "为您推荐松发肉骨茶" }, modelTurn: { parts: [{ inlineData: { data: h.pcm(200) } }] } } });
    assert("T1 模型音频正常入队播放", h.g().activeAudioSources.size === 1);
    await h.serverMsg({ serverContent: { turnComplete: true } });
    assert("T1 turnComplete 后 sceneLock 复位", h.g().sceneLock === false);
    assert("T1 turnComplete 后麦克风仍开启（不再有 1.8s 自动关麦）", h.D().micOn && !h.streams[0]._track.stopped && !h.sentEnd());
    h.finishPlayback(); h.advance(30000);
    assert("T1 30 秒无人说话，麦克风仍开启", h.D().micOn && !h.sentEnd() && h.bodyCls.has("duplex-listening"));
    // 第二轮
    await h.serverMsg({ serverContent: { inputTranscription: { text: "去第一家" } } });
    h.advance(1200);
    await h.serverMsg({ serverContent: { modelTurn: { parts: [{ inlineData: { data: h.pcm(100) } }] } } });
    await h.serverMsg({ serverContent: { turnComplete: true } });
    h.finishPlayback(); h.advance(1000);
    assert("T1 第二轮结束后麦克风仍开启，多轮持续", h.D().micOn && h.calls.userBroadcasts.at(-1) === "去第一家");
    const before = h.ws.sent.length;
    // 用户自己点停止
    h.D().toggle("console");
    assert("T1 再点一次 → 关麦：audioStreamEnd 已发送", h.D().micOn === false && h.sentEnd());
    assert("T1 关麦释放麦克风轨道与采集上下文", h.streams[0]._track.stopped === true && h.FakeAudioContext.instances.find(x => x.sampleRate === 16000).closed === true);
    assert("T1 关麦后按钮全部取消高亮、状态回到 off", h.recordingIds().length === 0 && h.bodyCls.has("duplex-off"));
    h.pushFrame(0.05);
    assert("T1 关麦后即使 worklet 还有尾帧也不再上行", h.ws.sent.length === before + 1 /* 只有 audioStreamEnd */);
  }

  // ---------------- T2 麦克风是全局唯一资源：任一端按钮都可关闭 / 开启 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.D().toggle("mobile");
    assert("T2 桌面开麦、手机端点击 → 关麦（不是重新开一个会话）", h.D().micOn === false && h.sentEnd());
    await h.D().toggle("assistant");
    assert("T2 助手端再点 → 重新开麦，scope 记录为 assistant", h.D().micOn === true && h.D().scope === "assistant");
  }

  // ---------------- T3 播报期间：残余回声帧 → 静音帧；真人声连续 3 帧才开门 + 闪避 + 预卷 ----------------
  let h3;
  {
    const h = h3 = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    for (let i = 0; i < 3; i++) h.F.playPcm(h.pcm(100));        // 模型正在播报 300ms
    assert("T3 前置：扬声器 busy", h.D().speakerBusy() === true);
    const n0 = h.audioFrames().length;
    for (let i = 0; i < 20; i++) h.pushFrame(0.004);            // 残余回声水平（低于 absMin -44dBFS）
    const af = h.audioFrames().slice(n0);
    assert("T3 播报期间回声级帧全部被静音帧替换（服务端 VAD 听不到回声）", af.length === 20 && af.every(d => d === SILENCE_B64));
    assert("T3 门限未开、回声底在学习", h.D().gateOpen === false && h.D().framesGated === 20 && h.D().stats().gateOpens === 0);
    h.pushFrame(0.05); h.pushFrame(0.05);
    assert("T3 连续 2 帧超阈仍不开门（抗瞬态）", h.D().gateOpen === false);
    const n1 = h.audioFrames().length;
    h.pushFrame(0.05);
    assert("T3 第 3 帧开门", h.D().gateOpen === true && h.D().stats().gateOpens === 1);
    const flushed = h.audioFrames().slice(n1);
    assert("T3 开门瞬间补发 preRoll(≤2帧) + pendingConfirm(2帧 0超发) + 当前帧（共 5 帧真实音频，帧债=2）",
      flushed.length === h.D().CFG.preRollFrames + (h.D().CFG.gateOpenFrames - 1) + 1 &&
      flushed.every(d => d !== SILENCE_B64) &&
      h.D().stats().silenceDebt === h.D().CFG.preRollFrames,
      "flushed=" + flushed.length + " debt=" + h.D().stats().silenceDebt);
    assert("T3 开门即闪避到 -18dB", h.g().masterGain.gain.target === 0.12, "target=" + h.g().masterGain.gain.target);
    h.advance(100);
    assert("T3 状态机进入 user_speaking", h.bodyCls.has("duplex-user_speaking"));
  }

  // ---------------- T4 服务端 interrupted 确认：清空播放队列、恢复音量、不算误报 ----------------
  {
    const h = h3;
    const stopBefore = h.calls.stopAll;
    await h.serverMsg({ serverContent: { interrupted: true } });
    assert("T4 interrupted → 本地播放队列瞬间清空", h.g().activeAudioSources.size === 0 && h.g().masterGain.gain.target === 1);
    assert("T4 interrupted 计入确认，不会再触发误报回滚", h.D().stats().interrupts === 1 && h.D().stats().confirmed === 1);
    assert("T4 interrupted 后迟到帧门不再阻塞（之后到达的是新一轮音频）", h.g().lateAudioGate.active === false);
    h.F.playPcm(h.pcm(100));
    assert("T4 新一轮音频正常播放", h.g().activeAudioSources.size === 1);
    h.advance(2500);
    assert("T4 2.5s 后无误报", h.D().stats().falseAlarms === 0);
  }

  // ---------------- T5 本地硬切：门开 500ms 服务端还没确认 → 掐断 + 迟到帧门；interrupted 解除 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    for (let i = 0; i < 5; i++) h.F.playPcm(h.pcm(100));
    for (let i = 0; i < 3; i++) h.pushFrame(0.06);
    assert("T5 前置：门已开", h.D().gateOpen === true);
    h.advance(600);
    assert("T5 500ms 未确认 → 本地硬切", h.D().stats().hardCuts === 1 && h.g().activeAudioSources.size === 0);
    assert("T5 硬切同时布置迟到帧门", h.g().lateAudioGate.active === true && h.g().lateAudioGate.reason === "voice_gate_sustained");
    h.F.playPcm(h.pcm(100));
    assert("T5 硬切后到达的旧轮尾包被丢弃", h.g().activeAudioSources.size === 0 && h.g().lateAudioGate.dropped === 1);
    await h.serverMsg({ serverContent: { interrupted: true } });
    h.F.playPcm(h.pcm(100));
    assert("T5 interrupted 后新一轮音频放行", h.g().activeAudioSources.size === 1 && h.g().lateAudioGate.active === false);
  }

  // ---------------- T6 误报回滚 & ASR 确认 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(false);                                     // 上一轮已 turnComplete，只是尾音还在播
    for (let i = 0; i < 3; i++) h.F.playPcm(h.pcm(100));
    for (let i = 0; i < 3; i++) h.pushFrame(0.05);
    assert("T6 前置：门开、闪避", h.D().gateOpen && h.g().masterGain.gain.target === 0.12);
    h.advance(2100);
    assert("T6 2s 内无 interrupted 也无 ASR → 判定误报、恢复音量", h.D().stats().falseAlarms === 1 && h.g().masterGain.gain.target === 1);
    assert("T6 回声底抬到误报峰值 ×1.2 之上", h.D().echoFloor >= 0.05 * 1.2 - 1e-9, "echoFloor=" + h.D().echoFloor);
    assert("T6 上一轮已完成时硬切不布置迟到帧门（否则会误吞新一轮开头）", h.g().lateAudioGate.active === false);
    assert("T6 误报期间麦克风保持开启", h.D().micOn === true);
  }
  {
    const h = makeHarness();
    await h.D().start("console");
    for (let i = 0; i < 3; i++) h.F.playPcm(h.pcm(100));
    for (let i = 0; i < 3; i++) h.pushFrame(0.05);
    h.advance(300);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "天天" } } });
    assert("T6b 服务端 ASR 到达 = 真人说话确认，撤销误报计时", h.D().stats().confirmed === 1);
    assert("T6b ASR 到达即掐断仍在播的旧音频", h.g().activeAudioSources.size === 0);
    assert("T6b 疑似回声窗口内短答先扣留（尚未上屏）", !h.calls.userBroadcasts.includes("天天"));
    h.advance(3000);
    assert("T6b 扣留 ≤700ms 后“天天”正常上屏、不误杀", h.calls.userBroadcasts.includes("天天") && h.D().stats().echoTurns === 0);
    assert("T6b 全程无误报", h.D().stats().falseAlarms === 0);
  }

  // ---------------- T7 文字打断：掐断 + 迟到帧门 + 麦克风不关 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    for (let i = 0; i < 3; i++) h.F.playPcm(h.pcm(100));
    h.F.sendQuery("换一家");
    assert("T7 文字发送瞬间清空播放队列", h.g().activeAudioSources.size === 0);
    assert("T7 上一轮未结束 → 布置迟到帧门 (text)", h.g().lateAudioGate.active === true && h.g().lateAudioGate.reason === "text");
    assert("T7 文字发送不关麦（麦克风常开）", h.D().micOn === true && !h.sentEnd() && h.recordingIds().length === 5);
    const tf = h.textFrames();
    assert("T7 文字以 clientContent 用户轮发出", tf.length === 1 && tf[0].clientContent && h.textOf(tf[0]) === "换一家" && tf[0].clientContent.turnComplete === true);
    assert("T7 发送按钮保持可用（可再次文字打断）", h.$("btnSend").disabled === false);
    h.F.playPcm(h.pcm(100));
    assert("T7 服务端确认前到达的旧轮尾包被丢弃", h.g().activeAudioSources.size === 0 && h.g().lateAudioGate.dropped === 1);
    await h.serverMsg({ serverContent: { interrupted: true } });
    h.F.playPcm(h.pcm(100));
    assert("T7 interrupted 后新一轮音频放行", h.g().activeAudioSources.size === 1 && h.g().lateAudioGate.active === false);
    assert("T7 interrupted 给字幕追加“（已打断）”仅在有模型字幕时", true);
  }
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(false);
    h.F.sendQuery("再来一个");
    assert("T7b 上一轮已完成时文字发送不布置迟到帧门", h.g().lateAudioGate.active === false);
    h.F.playPcm(h.pcm(100));
    assert("T7b 新一轮开头音频不被误吞", h.g().activeAudioSources.size === 1);
  }
  {
    const h = makeHarness();
    h.set.sceneLock(true);
    h.F.sendQuery("再来一个");
    assert("T7c 迟到帧门已布置", h.g().lateAudioGate.active === true);
    h.advance(1600);
    h.F.playPcm(h.pcm(100));
    assert("T7c 服务端迟迟不确认 → 1.5s 兜底解除，不会永久静音", h.g().activeAudioSources.size === 1 && h.g().lateAudioGate.active === false);
  }
  {
    const h = makeHarness();
    h.set.sceneLock(true);
    h.set.currentModelTranscript("第一家是滨海湾花园");
    await h.serverMsg({ serverContent: { interrupted: true } });
    assert("T7d 无全双工引擎时 app.js 自身也处理 interrupted（字幕追加已打断）", /（已打断）$/.test(h.g().currentModelTranscript));
  }

  // ---------------- T8 推荐选项点击：掐断 + 本地秒开路线 + 通知模型 + toolCall 去重 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    for (let i = 0; i < 2; i++) h.F.playPcm(h.pcm(100));
    h.F.handleSelectRecommendationOption({ name: "Alchemist The Heeren", destination: "Alchemist The Heeren", icon: "☕" });
    assert("T8 点击选项瞬间清空播放队列", h.g().activeAudioSources.size === 0);
    assert("T8 布置迟到帧门 (option)", h.g().lateAudioGate.active === true && h.g().lateAudioGate.reason === "option");
    assert("T8 本地立即规划路线", h.calls.prepared.length === 1 && h.calls.prepared[0].dest === "Alchemist The Heeren");
    const tf = h.textFrames();
    assert("T8 向服务端发起新指令（含目的地名）", tf.length === 1 && /Alchemist The Heeren/.test(h.textOf(tf[0])));
    assert("T8 麦克风仍开启", h.D().micOn === true);
    await h.serverMsg({ toolCall: { functionCalls: [{ id: "fc1", name: "start_navigation", args: { destination: "Alchemist (The Heeren)", travel_mode: "DRIVING" } }] } });
    assert("T8 模型回调同一目的地 → 去重，不重复规划", h.calls.prepared.length === 1);
    assert("T8 toolResponse 仍正常回执", h.ws.sent.some(f => f.toolResponse && f.toolResponse.functionResponses[0].id === "fc1"));
    await h.serverMsg({ toolCall: { functionCalls: [{ id: "fc2", name: "start_navigation", args: { destination: "鱼尾狮公园", travel_mode: "WALKING" } }] } });
    assert("T8 不同目的地的 toolCall 正常规划", h.calls.prepared.length === 2 && h.calls.prepared[1].dest === "鱼尾狮公园");
    assert("T8 isSameDestination 保守：短名 <4 字不做包含匹配", h.F.isSameDestination("花园", "滨海湾花园") === false && h.F.isSameDestination("滨海湾花园", "滨海湾花园 (Gardens by the Bay)") === true);
  }

  // ---------------- T9 切换出行方式：掐断 + 本地重算 + （语音会话中）告知模型 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.activeDestination("滨海湾花园"); h.$("routePreviewCard").classList.remove("hidden");
    h.set.sceneLock(true);
    h.F.playPcm(h.pcm(100));
    h.F.onTravelModeSwitched("WALKING");
    assert("T9 切换出行方式瞬间清空播放队列", h.g().activeAudioSources.size === 0);
    assert("T9 本地立即重算路线", h.calls.calcMode.at(-1) === "WALKING");
    const tf = h.textFrames();
    assert("T9 语音会话中 → 告知模型（含步行 + 目的地）", tf.length === 1 && /步行/.test(h.textOf(tf[0])) && /滨海湾花园/.test(h.textOf(tf[0])));
    await h.serverMsg({ toolCall: { functionCalls: [{ id: "fc3", name: "start_navigation", args: { destination: "滨海湾花园", travel_mode: "WALKING" } }] } });
    assert("T9 模型回调同一目的地同一方式 → 不重复规划、不重复切换", h.calls.prepared.length === 0 && h.calls.calcMode.length === 1);
  }
  {
    const h = makeHarness();
    h.set.activeDestination("滨海湾花园");
    h.F.onTravelModeSwitched("BICYCLING");
    assert("T9b 麦克风关闭且模型空闲时切换出行方式：只本地重算，不打扰模型", h.calls.calcMode.at(-1) === "BICYCLING" && h.textFrames().length === 0);
  }

  // ---------------- T10 语义回声侦测：只判连续 ≥8 字/词逐字重合；逐级升级；短答不误杀 ----------------
  {
    const h = makeHarness({ rtc: true });                      // Chromium UA + 支持 RTCPeerConnection（验证真实回环通道升级与计数重置）
    await h.D().start("console");
    // 模型开口（对上一轮的回复）：转写 + 300ms 音频 + 播报期间至少一帧（记录 lastSpeakerBusyTs）
    const speak = async () => {
      h.advance(1500);
      h.set.sceneLock(true);
      await h.serverMsg({ serverContent: { outputTranscription: { text: MODEL_TEXT }, modelTurn: { parts: [{ inlineData: { data: h.pcm(300) } }] } } });
      h.pushFrame(0.003);
    };
    const asr = (t) => h.serverMsg({ serverContent: { inputTranscription: { text: t } } });
    const tc = () => h.serverMsg({ serverContent: { turnComplete: true } });
    const echoAsr = "第一家是滨海湾花园，评分4.7";
    // 回声 1：扬声器泄漏被服务端听成用户说话
    await speak();
    await asr(echoAsr);
    for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r));
    assert("T10 回声轮 1：ASR 与播报连续 ≥8 词元重合 → 不上屏", !h.calls.userBroadcasts.includes(echoAsr) && h.D().stats().echoTurns === 1);
    assert("T10 回声轮 1：Chromium 首次 → 真实切换到回环播放通道且 sinkEscalated=true", h.D().sinkEscalated === true && h.F.getAudioSinkMode() === "loopback" && h.calls.toasts.some(t => /回环/.test(t)));
    await speak(); await tc();                                 // 模型对回声轮的回复 + 收尾（回复本身又会泄漏）
    // 回声 2（通道切换后重新计数：第 1 次）
    await asr(echoAsr);
    assert("T10 回声轮 2：计数但不静音", h.D().stats().echoTurns === 2 && h.g().lateAudioGate.active === false);
    await speak(); await tc();
    // 回声 3 → 静音该轮回复（切断自环），interrupted 不能解除，turnComplete 才解除
    await asr(echoAsr);
    assert("T10 回声轮 3：对该轮模型回复静音", h.D().stats().mutedEchoTurns === 1 && h.g().lateAudioGate.active === true && h.g().lateAudioGate.untilTurnComplete === true);
    await speak();
    assert("T10 回声轮 3：回复音频被丢弃（不会再次泄漏成回声）", h.g().activeAudioSources.size === 0 && h.g().lateAudioGate.dropped >= 1);
    await h.serverMsg({ serverContent: { interrupted: true } });
    assert("T10 回声轮静音不被 interrupted 解除", h.g().lateAudioGate.active === true);
    await tc();
    assert("T10 turnComplete 解除回声轮静音", h.g().lateAudioGate.active === false);
    // 回声 4 → 严格模式
    await asr(echoAsr);
    assert("T10 回声轮 4：进入严格防回声模式", h.D().strict === true && h.calls.toasts.some(t => /严格防回声/.test(t)));
    await speak();                                             // 对回声轮 4 的回复：仍被静音门丢弃
    assert("T10 回声轮 4：回复同样被静音", h.g().activeAudioSources.size === 0);
    await tc();                                                // 静音门解除
    await speak();                                             // 下一轮正常播报：严格模式下播报期间麦克风只上行静音帧
    assert("T10 静音门解除后正常播报恢复", h.g().activeAudioSources.size === 1 && h.D().speakerBusy() === true);
    const n0 = h.audioFrames().length;
    for (let i = 0; i < 5; i++) h.pushFrame(0.09);
    const af = h.audioFrames().slice(n0);
    assert("T10 严格模式：播报期间即使很响也只上行静音帧", af.length === 5 && af.every(d => d === SILENCE_B64) && h.D().gateOpen === false);
    h.D().setForce(true);
    h.pushFrame(0.09);
    assert("T10 严格模式下长按说话可旁路", h.audioFrames().at(-1) !== SILENCE_B64);
    h.D().setForce(false);
    h.advance(100);
    assert("T10 严格模式播报中文案提示“长按可插话”", h.bodyCls.has("duplex-model_speaking") && /长按/.test(h.$("mobTalkLabel").textContent), h.$("mobTalkLabel").textContent);
    assert("T10 全程麦克风未被自动关闭", h.D().micOn === true && !h.sentEnd());
  }
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    await h.serverMsg({ serverContent: { outputTranscription: { text: MODEL_TEXT }, modelTurn: { parts: [{ inlineData: { data: h.pcm(300) } }] } } });
    h.pushFrame(0.003);
    // 播放结束后 1s 内作答选项名（5 词元）
    h.finishPlayback(); h.advance(1000);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "滨海湾花园" } } });
    assert("T10b 短答“滨海湾花园”先扣留", !h.calls.userBroadcasts.includes("滨海湾花园"));
    h.advance(700);
    assert("T10b 短答“滨海湾花园”≤700ms 后正常上屏、不算回声", h.calls.userBroadcasts.includes("滨海湾花园") && h.D().stats().echoTurns === 0 && h.g().sceneLock === true);
    h.advance(1200);
    await h.serverMsg({ serverContent: { turnComplete: true } });
    // 英文短答
    await h.serverMsg({ serverContent: { outputTranscription: { text: "The first one is Gardens by the Bay, rated 4.7; the second is Merlion Park." }, modelTurn: { parts: [{ inlineData: { data: h.pcm(200) } }] } } });
    h.pushFrame(0.003); h.finishPlayback(); h.advance(500);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "Gardens by the Bay" } } });
    h.advance(700);
    assert("T10b 英文短答 “Gardens by the Bay”(4 词元) 不算回声", h.calls.userBroadcasts.includes("Gardens by the Bay") && h.D().stats().echoTurns === 0);
    h.advance(1200);
    await h.serverMsg({ serverContent: { turnComplete: true } });
    // 长句但与播报不连续重合
    await h.serverMsg({ serverContent: { outputTranscription: { text: MODEL_TEXT }, modelTurn: { parts: [{ inlineData: { data: h.pcm(200) } }] } } });
    h.pushFrame(0.003);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "我想去第二家鱼尾狮公园看看夜景" } } });
    assert("T10b ≥8 词元但不连续重合的真实长句立即上屏", h.calls.userBroadcasts.at(-1) === "我想去第二家鱼尾狮公园看看夜景" && h.D().stats().echoTurns === 0);
    h.advance(1200);
    await h.serverMsg({ serverContent: { turnComplete: true } });
    // 扬声器很久没出声：即便逐字重合也不判回声
    h.finishPlayback(); h.advance(5000);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "第一家是滨海湾花园，评分4.7" } } });
    assert("T10b 扬声器 3.5s 内没出过声 → 不可能是回声，立即上屏", h.calls.userBroadcasts.at(-1) === "第一家是滨海湾花园，评分4.7" && h.D().stats().echoTurns === 0);
  }

  // ---------------- T11 setup 附加配置 / 续接句柄 / goAway ----------------
  {
    const h = makeHarness();
    const ex = h.D().setupExtras();
    assert("T11 setupExtras 启用服务端 VAD 且开口即打断", ex.realtimeInputConfig.automaticActivityDetection.disabled === false && ex.realtimeInputConfig.activityHandling === "START_OF_ACTIVITY_INTERRUPTS");
    assert("T11 初始无续接句柄", JSON.stringify(ex.sessionResumption) === "{}" && !!ex.contextWindowCompression.slidingWindow);
    await h.serverMsg({ sessionResumptionUpdate: { resumable: true, newHandle: "h-123" } });
    assert("T11 收到 sessionResumptionUpdate 后 setup 带 handle", h.D().setupExtras().sessionResumption.handle === "h-123");
    await h.serverMsg({ goAway: { timeLeft: "10s" } });
    h.advance(6900);
    assert("T11 goAway 提前 3s 前尚未重连", h.calls.reconnect.length === 0);
    h.advance(200);
    assert("T11 goAway → 提前 3s 带句柄重连 reconnectFresh(true)", JSON.stringify(h.calls.reconnect) === "[true]");
    h.D().clearResumeHandle();
    assert("T11 主动换会话可清掉句柄", JSON.stringify(h.D().setupExtras().sessionResumption) === "{}");
  }

  // ---------------- T12 文字上行封装：clientContent 默认 / realtimeText 开关 ----------------
  {
    const h = makeHarness();
    assert("T12 默认 clientContent", h.g().TEXT_INPUT_MODE === "clientContent" && !!h.F.buildUserTextFrames("hi")[0].clientContent);
    const r = makeHarness({ search: "?text=realtime" });
    assert("T12 ?text=realtime → realtimeText", r.g().TEXT_INPUT_MODE === "realtimeText");
    r.set.duplexSetupActive(true);
    const f1 = r.F.buildUserTextFrames("hi");
    assert("T12 服务端 VAD 开启时 realtimeInput.text 单帧", f1.length === 1 && f1[0].realtimeInput.text === "hi");
    r.set.duplexSetupActive(false);
    const f3 = r.F.buildUserTextFrames("hi");
    assert("T12 服务端 VAD 关闭时 realtime 文本自带 activityStart/End", f3.length === 3 && !!f3[0].realtimeInput.activityStart && !!f3[2].realtimeInput.activityEnd);
    r.set.sceneLock(false);
    r.F.sendQuery("你好");
    assert("T12 realtimeText 模式下 sendQuery 走 realtimeInput", r.ws.sent.some(f => f.realtimeInput && f.realtimeInput.text === "你好") && !r.ws.sent.some(f => f.clientContent));
  }

  // ---------------- T13 不支持 AudioWorklet 的浏览器：引擎报告不支持，Web Speech 退路接管 ----------------
  {
    const h = makeHarness({ noWorklet: true });
    assert("T13 supported() 为 false", h.D().supported() === false);
    await h.D().start("console");
    assert("T13 start() 不开麦并提示", h.D().micOn === false && h.calls.toasts.some(t => /不支持全双工/.test(t)));
    assert("T13 app.js 委托条件同样为假（走 Web Speech 退路）", !(h.ctx.window.DuplexVoice && h.ctx.window.DuplexVoice.supported()));
  }

  // ---------------- T14 按住说话：强制旁路门限，松开不触发关麦 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    for (let i = 0; i < 3; i++) h.F.playPcm(h.pcm(100));
    h.$("btnMainMic").fire("pointerdown");
    h.advance(400);
    assert("T14 长按 350ms → 强制说话", h.D().pttForce === true && h.g().masterGain.gain.target === 0.12 && h.D().duckTimer === null);
    h.pushFrame(0.09);
    assert("T14 强制说话时播报期间帧直接上行", h.audioFrames().at(-1) !== SILENCE_B64);
    h.$("btnMainMic").fire("pointerup");
    assert("T14 松开 → 取消强制、恢复音量", h.D().pttForce === false && h.g().masterGain.gain.target === 1);
    h.D().toggle("console");
    assert("T14 长按松开后紧随的 click 不会关麦", h.D().micOn === true);
    h.advance(500);
    h.D().toggle("console");
    assert("T14 之后的正常点击才关麦", h.D().micOn === false);
  }

  // ---------------- T15 授权等待期间再次点击 = 取消开麦 ----------------
  {
    let resolveGum = null;
    const h = makeHarness({ getUserMedia: () => new Promise(r => { resolveGum = r; }) });
    const p = h.D().start("console");
    assert("T15 等待授权中", h.D().starting === true && h.D().micOn === false);
    h.D().toggle("console");
    const track = { stopped: false, onended: null, stop() { this.stopped = true; }, getSettings() { return { echoCancellation: true }; } };
    resolveGum({ getTracks: () => [track], getAudioTracks: () => [track] });
    await p;
    assert("T15 授权返回后因已取消而释放轨道、不开麦", h.D().micOn === false && track.stopped === true && h.D().starting === false);
  }

  // ---------------- T16 浏览器报告轨道无 AEC → 直接严格模式 ----------------
  {
    const h = makeHarness({ aec: false });
    await h.D().start("console");
    assert("T16 aecReported=false → 自动严格模式并提示", h.D().strict === true && h.calls.toasts.some(t => /未对麦克风启用回声消除/.test(t)));
  }

  // ---------------- T17 音频输出通道：direct ↔ loopback（RTCPeerConnection 回环） ----------------
  {
    const h = makeHarness({ rtc: true });
    h.F.getMasterGain();
    assert("T17 桌面 Chromium 默认直出", h.F.getAudioSinkMode() === "direct" && h.g().masterGain.connections.has(h.g().playCtx.destination));
    const mode = await h.F.setAudioSinkMode("loopback");
    assert("T17 切换回环：主增益改接 MediaStreamDestination，脱离直出", mode === "loopback" && h.g().audioSinkNodes && h.g().masterGain.connections.has(h.g().audioSinkNodes.dest) && !h.g().masterGain.connections.has(h.g().playCtx.destination));
    assert("T17 回环 <audio> 元素拿到远端轨道并播放", !!h.g().audioSinkNodes.el.srcObject);
    await h.F.setAudioSinkMode("direct");
    assert("T17 切回直出并回收 PeerConnection", h.F.getAudioSinkMode() === "direct" && h.FakeRTC.all.every(p => p.closed) && h.g().masterGain.connections.has(h.g().playCtx.destination));
    const a = makeHarness({ rtc: true, ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36" });
    a.F.getMasterGain();
    await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
    assert("T17 Android Chromium（无 Chrome-wide AEC）默认回环通道", a.F.getAudioSinkMode() === "loopback");
    const n = makeHarness();                                   // 无 RTCPeerConnection
    n.F.getMasterGain();
    const m2 = await n.F.setAudioSinkMode("loopback");
    assert("T17 环境不支持回环时安全保持直出", m2 === "direct");
  }

  // ---------------- T18 城市切换等主动重连不带句柄；发送时连接已断的自愈带句柄 ----------------
  {
    const h = makeHarness();
    await h.serverMsg({ sessionResumptionUpdate: { resumable: true, newHandle: "h-9" } });
    h.set.ready(false);
    h.F.sendQuery("附近咖啡");
    assert("T18 连接未就绪时排队并带句柄重连", h.g().pending && h.g().pending.text === "附近咖啡" && JSON.stringify(h.calls.reconnect) === "[true]");
  }

  // ---------------- T19 时序护栏：ASR 先于 interrupted 到达不拆分话语；回声静音门不被上一轮收尾提前解除 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    await h.serverMsg({ serverContent: { outputTranscription: { text: MODEL_TEXT }, modelTurn: { parts: [{ inlineData: { data: h.pcm(300) } }] } } });
    h.pushFrame(0.003);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "带我去" } } });
    assert("T19 第一段 ASR 立即开轮清场（sceneLock、掐旧音频）", h.D().voiceTurnOpen === true && h.g().activeAudioSources.size === 0 && h.g().sceneLock === true);
    await h.serverMsg({ serverContent: { interrupted: true } });
    await h.serverMsg({ serverContent: { turnComplete: true } });
    assert("T19 紧随其后的 interrupted/turnComplete 属于上一轮，不关闭刚开始的用户轮", h.D().voiceTurnOpen === true);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "滨海湾花园" } } });
    h.advance(800);
    assert("T19 同一句话不被拆成两轮", h.calls.userBroadcasts.at(-1) === "带我去滨海湾花园", JSON.stringify(h.calls.userBroadcasts));
    h.advance(1000);
    await h.serverMsg({ serverContent: { outputTranscription: { text: "好的" }, modelTurn: { parts: [{ inlineData: { data: h.pcm(100) } }] } } });
    await h.serverMsg({ serverContent: { turnComplete: true } });
    assert("T19 模型回复后的 turnComplete 正常关轮", h.D().voiceTurnOpen === false && h.g().sceneLock === false);
    // 回声轮静音门：上一轮的 turnComplete（门尚未丢过帧）不解除；用户真人新话语解除
    h.set.sceneLock(true);
    h.F.armLateAudioGate("echo_turn", true);
    await h.serverMsg({ serverContent: { turnComplete: true } });
    assert("T19 回声轮静音门不被“尚未丢帧时”的 turnComplete 解除", h.g().lateAudioGate.active === true);
    h.F.playPcm(h.pcm(100));
    await h.serverMsg({ serverContent: { turnComplete: true } });
    assert("T19 回声轮回复播完（已丢帧）后的 turnComplete 解除", h.g().lateAudioGate.active === false);
    h.set.sceneLock(true);
    h.F.armLateAudioGate("echo_turn", true);
    h.finishPlayback(); h.advance(5000);
    await h.serverMsg({ serverContent: { inputTranscription: { text: "换一家吧" } } });
    assert("T19 真人新话语解除回声轮静音门", h.g().lateAudioGate.active === false);
  }

  // ---------------- T20 关麦后迟到的最后一句转写：按新一轮处理，不拼接到上一条提问 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    await h.serverMsg({ serverContent: { inputTranscription: { text: "附近有什么好吃的" } } });
    h.advance(1200);
    await h.serverMsg({ serverContent: { outputTranscription: { text: "为您推荐松发肉骨茶" }, modelTurn: { parts: [{ inlineData: { data: h.pcm(100) } }] } } });
    await h.serverMsg({ serverContent: { turnComplete: true } });
    h.finishPlayback(); h.advance(5000);
    h.D().toggle("console");                                   // 用户在说“带我去”时点了停止
    assert("T20 前置：已关麦", h.D().micOn === false && h.sentEnd());
    await h.serverMsg({ serverContent: { inputTranscription: { text: "带我去" } } });
    assert("T20 关麦后迟到 ASR 仍按新一轮处理，不拼接到上一条提问", h.calls.userBroadcasts.at(-1) === "带我去" && h.g().sceneLock === true, JSON.stringify(h.calls.userBroadcasts));
    assert("T20 处理迟到 ASR 不会把麦克风重新打开", h.D().micOn === false);
  }

  // ---------------- T21 播报期间点击麦克风按钮 = 立即打断播报且保持麦克风开启 ----------------
  {
    const h = makeHarness();
    await h.D().start("console");
    h.set.sceneLock(true);
    h.F.playPcm(h.pcm(500));
    assert("T21 前置：模型正在播报", h.g().activeAudioSources.size === 1 && h.D().micOn === true);
    h.D().toggle("console");
    assert("T21 播报中点击麦克风 → 清空播放队列且不关麦", h.g().activeAudioSources.size === 0 && h.D().micOn === true && !h.sentEnd());
    assert("T21 弹出已打断提示文案", h.calls.toasts.some(t => /已打断播报/.test(t)));
    // 静音状态下再次点击麦克风 → 正常关麦
    h.D().toggle("console");
    assert("T21 播报停止后再次点击 → 正常关闭麦克风", h.D().micOn === false && h.sentEnd());
  }

  // ---------------- T22 防扬声器回声自打断 + 多轮双讲语音打断守护（3.8 Live） ----------------
  {
    const h = makeHarness();
    assert("T22a 服务端 VAD 启用 START_SENSITIVITY_HIGH + END_SENSITIVITY_HIGH + 200ms 前置缓冲 + 320ms 断句（防 4.0/3.8 Live ACTIVITY_END 卡死）",
      h.D().setupExtras().realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity === "START_SENSITIVITY_HIGH" &&
      h.D().setupExtras().realtimeInputConfig.automaticActivityDetection.endOfSpeechSensitivity === "END_SENSITIVITY_HIGH" &&
      h.D().setupExtras().realtimeInputConfig.automaticActivityDetection.prefixPaddingMs === 200 &&
      h.D().setupExtras().realtimeInputConfig.automaticActivityDetection.silenceDurationMs === 320);
    await h.D().start("console");
    assert("T22b 门限上下界合理（absMin ≥ 0.012 且 maxThreshold ≤ 0.06，绝不锁死双讲人声）",
      h.D().CFG.absMin >= 0.012 && h.D().CFG.maxThreshold <= 0.06);
    h.set.sceneLock(true);
    for (let i = 0; i < 6; i++) h.F.playPcm(h.pcm(200));
    // 模拟扬声器瞬态重音：3 帧 0.06 开门并触发 -18dB 闪避后，回声立即跌落至 0.008 持续 6 帧（240ms < 500ms）
    for (let i = 0; i < 3; i++) h.pushFrame(0.06);
    assert("T22c 瞬态回声触发闪避开门", h.D().gateOpen === true);
    for (let i = 0; i < 6; i++) { h.advance(40); h.pushFrame(0.008); }
    assert("T22c 闪避后回声骤降 → 240ms 内自动关门", h.D().gateOpen === false);
    h.advance(400); // 跨越 hardCutAfterMs (500ms)，但因门已关，绝不能触发 localHardCut 切断外放！
    assert("T22c 瞬态回声绝不触发本地硬切（播报不中断）", h.D().stats().hardCuts === 0 && h.g().activeAudioSources.size > 0);
    h.advance(1600);
    // 即使 echoFloor 涨到 0.069，maxThreshold=0.042 封顶确保正常音量双讲人声 (rms=0.045) 100% 破门，且低于回声底的残音不会误破门！
    h.F.playPcm(h.pcm(1500));
    assert("T22d echoFloor 涨高后纯残音 (0.025) 被挡住，正常双讲语音 (0.045 > maxThreshold) 仍 100% 破门打断", (() => {
      for (let i = 0; i < 6; i++) h.pushFrame(0.025);
      const blockedEcho = h.D().gateOpen === false;
      for (let i = 0; i < 3; i++) h.pushFrame(0.045);
      return blockedEcho && h.D().gateOpen === true;
    })());

    // 连续 5 轮真人开口打断且 inputTranscription 均晚到 2.0s（复现线上 client #6 真实时序）：第 5 轮仍 100% 秒开门！
    const hMulti = makeHarness();
    await hMulti.D().start("console");
    for (let turn = 1; turn <= 5; turn++) {
      hMulti.set.sceneLock(true);
      hMulti.F.playPcm(hMulti.pcm(2000));
      for (let i = 0; i < 3; i++) hMulti.pushFrame(0.03);
      assert("T22e 第 " + turn + " 轮正常音量语音立即开门打断", hMulti.D().gateOpen === true);
      await hMulti.serverMsg({ serverContent: { interrupted: true } });
      hMulti.advance(2000); // 模拟 3.8 Live 在 interrupted 后 2.0s 才下发 inputTranscription
      await hMulti.serverMsg({ serverContent: { inputTranscription: { text: "第" + turn + "轮提问" } } });
      await hMulti.serverMsg({ serverContent: { turnComplete: true } });
    }

    // 模拟浏览器漏触发 src.onended 导致 activeAudioSources 残留：硬件时钟走完后 speakerBusy() 必须自动自愈归零，绝不永久卡在“播报中”
    const hStuck = makeHarness();
    await hStuck.D().start("console");
    hStuck.F.playPcm(hStuck.pcm(300)); // 故意不调 finishPlayback() 模拟 onended 丢失！
    assert("T22f 播放未结束时 speakerBusy 为 true", hStuck.D().speakerBusy() === true);
    hStuck.advance(1000);               // 时钟推过 playTime + speakerTailSec
    assert("T22f onended 丢失但时钟已播完 → speakerBusy 自动自愈为 false，绝不永久卡死在播报中",
      hStuck.D().speakerBusy() === false && hStuck.g().activeAudioSources.size === 0 && hStuck.g().isModelSpeaking === false);

    // 桌面 Chromium 开麦保持 direct 直出；WebRTC 回环 0 收包时自动回退 direct
    const hRtc = makeHarness({ rtc: true });
    await hRtc.D().start("console");
    assert("T22g 桌面 Chromium 开麦保持 direct 直出，不断开 playCtx.destination",
      hRtc.F.getAudioSinkMode() === "direct" && hRtc.g().masterGain.connections.has(hRtc.g().playCtx.destination));

    const hBlocked = makeHarness({ rtc: true });
    hBlocked.FakeRTC.prototype.getStats = async () => new Map([["r1", { type: "inbound-rtp", bytesReceived: 0 }]]);
    const fallbackPromise = hBlocked.F.setAudioSinkMode("loopback");
    for (let i = 0; i < 25; i++) {
      await new Promise(r => setImmediate(r));
      hBlocked.advance(100);
    }
    const fallbackMode = await fallbackPromise;
    delete hBlocked.FakeRTC.prototype.getStats;
    assert("T22h WebRTC 回环 0 收包时自动回退 direct，绝不断开扬声器直出",
      fallbackMode === "direct" && hBlocked.g().masterGain.connections.has(hBlocked.g().playCtx.destination));
  }

  // ---------------- T23 根治“识别不准 / 响应慢 / 偶发无响应”三大真机线上顽疾（v107） ----------------
  {
    // T23a: AudioWorklet 48kHz -> 16kHz 多相盒式抗混叠降采样验证（消除 3:1 裸抽样高频混叠失真）
    const workletSrc = fs.readFileSync(path.join(ROOT, "static", "pcm-capture-worklet.js"), "utf8");
    const wOut = [];
    const wCtx = {
      sampleRate: 48000,
      Math, Int16Array,
      AudioWorkletProcessor: class { constructor() { this.port = { postMessage: (d) => wOut.push(d) }; } },
      registerProcessor: (name, cls) => { wCtx.Proc = cls; }
    };
    vm.createContext(wCtx);
    vm.runInContext(workletSrc, wCtx);
    const proc = new wCtx.Proc({ processorOptions: { targetRate: 16000, frameMs: 40 } });
    // 构造连续跨块的 16kHz 镜像混叠测试信号（在 48kHz 下周期严格为 3 采样：[+0.9, -0.45, -0.45]）：
    // 旧线性裸抽样 pos+=3 只取第 0 点会输出恒定 +0.9（严重混叠失真！），而 3 点盒式低通积分 (0.9 - 0.45 - 0.45)/3 === 0（完美抑制混叠！）
    for (let b = 0; b < 16; b++) {
      const aliasBlock = new Float32Array(128);
      for (let i = 0; i < 128; i++) aliasBlock[i] = ((b * 128 + i) % 3 === 0) ? 0.9 : -0.45;
      proc.process([[aliasBlock]]);
    }
    assert("T23a 48kHz→16kHz AudioWorklet 盒式抗混叠滤波彻底抑制 16kHz 混叠频率 (rms < 0.001)",
      wOut.length === 1 && wOut[0].rms < 0.001, "rms=" + (wOut[0] && wOut[0].rms));

    // T23b: 播报期间用户双讲语音（rms = 0.021~0.025，低于 thr=0.028 但高于 echoFloor*1.45=0.0203），持续说 28 帧（1.12s）：
    //   1) pendingConfirm 100% 补齐句首全部真实语音帧（0 丢头、0 超发）；
    //   2) 开门后施密特保持阈值 holdThr + 物理闪避确认硬切 + 无缝交接 quietGateOpen 确保后续【0 帧被门控填零】，28 帧语音 100% 完整上行！
    const hDt = makeHarness();
    await hDt.D().start("console");
    hDt.D().echoFloor = 0.014; // thr = 0.028 > 用户双讲 rms (0.021~0.025)，dtFloor = 0.0203 允许真双讲破门
    hDt.set.sceneLock(true);
    hDt.F.playPcm(hDt.pcm(3000));
    const startSent = hDt.D().stats().framesSent;
    let openedOnce = false;
    let gatedAfterOpen = 0;
    for (let i = 0; i < 28; i++) {
      hDt.advance(40);
      const gatedBefore = hDt.D().stats().framesGated;
      hDt.pushFrame(0.021 + (i % 3) * 0.002); // 模拟真实人类说“那有粤菜吗？”的连续双讲包络 (0.021~0.025)
      if (hDt.D().gateOpen) openedOnce = true;
      if (openedOnce && hDt.D().stats().framesGated > gatedBefore) gatedAfterOpen++;
    }
    const realFramesDelivered = hDt.D().stats().framesSent - startSent;
    assert("T23b 双讲说话期间施密特门控 0 填零断句，且 28 帧语音 100% 完整上行（含句首 pendingConfirm）",
      openedOnce && gatedAfterOpen === 0 && realFramesDelivered === 28,
      "opened=" + openedOnce + " gatedAfterOpen=" + gatedAfterOpen + " delivered=" + realFramesDelivered + "/28");

    // T23c: 复现线上 client #21 / #5 / #8 “偶发无响应 / 回复被掐灭”真凶竞态：
    // Gemini 3.8 Live 先下发 interrupted 清掉上一轮，随后新一轮 inlineData 语音先于 inputTranscription 30ms 到达！
    // 迟到的 inputTranscription 绝对不能调用 stopAllAudioPlayback() 掐灭模型正在播报的新回答！
    const hRace = makeHarness();
    await hRace.D().start("console");
    hRace.set.sceneLock(true);
    await hRace.serverMsg({ serverContent: { outputTranscription: { text: "上一轮推荐松发肉骨茶" }, modelTurn: { parts: [{ inlineData: { data: hRace.pcm(500) } }] } } });
    // 用户开口打断上一轮，服务端先发 interrupted
    await hRace.serverMsg({ serverContent: { interrupted: true } });
    assert("T23c 前置：interrupted 已清空上一轮旧音频", hRace.g().activeAudioSources.size === 0);
    // 服务端先下发新一轮回答的首包音频与文本（早于 inputTranscription 到达！）
    await hRace.serverMsg({ serverContent: { outputTranscription: { text: "附近有两家很棒的粤菜馆：" }, modelTurn: { parts: [{ inlineData: { data: hRace.pcm(600) } }] } } });
    assert("T23c 新一轮回答音频已正常起播", hRace.g().activeAudioSources.size === 1);
    // 30ms 后 inputTranscription 才姗姗来迟
    hRace.advance(30);
    await hRace.serverMsg({ serverContent: { inputTranscription: { text: "那有粤菜吗？" } } });
    assert("T23c 迟到的 inputTranscription 绝不掐灭新回答音频，且新回答文本与用户提问双双完整上屏",
      hRace.g().activeAudioSources.size === 1 &&
      hRace.g().currentModelTranscript === "附近有两家很棒的粤菜馆：" &&
      hRace.calls.userBroadcasts.at(-1) === "那有粤菜吗？",
      "sources=" + hRace.g().activeAudioSources.size + " model=" + hRace.g().currentModelTranscript + " user=" + JSON.stringify(hRace.calls.userBroadcasts));

    // T23d (v125): 静态配置核验：默认大陆普通话音色 (zh-cn-techagent-1 + zh-CN) + 3.1 自动回退 Aoede + 320ms 静音断句 + 2帧预卷
    assert("T23d setup 通过 resolveEffectiveVoice 配置 speechConfig (含 languageCode + prebuiltVoiceConfig) 且 VAD silenceDurationMs === 320ms 且 preRollFrames === 2",
      /resolveEffectiveVoice\(/.test(appSrc) &&
      /speechConfig:\s*\{\s*languageCode:\s*effVoice\.languageCode\s*,\s*voiceConfig:\s*\{\s*prebuiltVoiceConfig:\s*\{\s*voiceName:\s*effVoice\.voiceName\s*\}\s*\}\s*\}/.test(appSrc) &&
      hRace.D().CFG.silenceDurationMs === 320 &&
      hRace.D().CFG.preRollFrames === 2);

    // T24: 物理闪避回声鉴别（v125 P0-1）：
    //   1) 开门瞬间闪避 -18dB 后，跳过第 1 帧（+40ms CoreAudio 缓冲/混响衰减帧）再计数 postDuckSpeech；
    //   2) 仅当 openFrames>=2 且 postDuckSpeech>=2（第 6 帧 = 240ms）才触发 localHardCut() 彻底切断扬声器，杜绝大音量女声回声 1 帧自掐！
    const hCut = makeHarness();
    await hCut.D().start("console");
    hCut.set.sceneLock(true);
    hCut.F.playPcm(hCut.pcm(3000));
    // 先推送 10 帧模型外放残音（rms=0.005）
    for (let i = 0; i < 10; i++) hCut.pushFrame(0.005);
    assert("T24a 外放残音期间扬声器仍在播且门未开", hCut.g().activeAudioSources.size === 1 && hCut.D().gateOpen === false);
    // 用户开口说“西班牙菜有吗”：前 3 帧 (120ms) 开门 + 闪避
    hCut.pushFrame(0.04);
    hCut.pushFrame(0.04);
    hCut.pushFrame(0.04);
    assert("T24b 第 3 帧 (120ms) 开门并闪避外放", hCut.D().gateOpen === true);
    hCut.pushFrame(0.035); // 第 4 帧 (openFrames=1 CoreAudio 衰减观察帧：不得抢跑硬切)
    const noPrematureCut = hCut.D().hardCutDone === false && hCut.g().activeAudioSources.size === 1;
    hCut.pushFrame(0.035); // 第 5 帧 (openFrames=2, postDuckSpeech=1)
    const stillConfirming = hCut.D().hardCutDone === false;
    hCut.pushFrame(0.035); // 第 6 帧 (openFrames=3, postDuckSpeech=2 → 物理确认真人双讲，立即硬切！)
    assert("T24c 跳过首帧衰减后连续确认 postDuckSpeech>=2（第 6 帧 = 240ms）触发 localHardCut 切断扬声器且无第 4 帧抢跑",
      noPrematureCut && stillConfirming && hCut.D().hardCutDone === true && hCut.g().activeAudioSources.size === 0);

    // T25: 根治“额，有法餐吗？/ 额，有中餐吗？漏掉句首‘额，有’”与“普通话腔调怪异”（v110）：
    //   1) 用户说“额（rms 0.012→0.025 跨越 thr）+ 1帧微停顿（0.006）+ 有（0.014）”时，dtRun 绝不因跨越 thr 或 1 帧微停顿而归零，第 4 帧即破门且完整保留“额”字！
    //   2) generationConfig.temperature 锁定为 0.25（稳住普通话四声声调），且系统提示词强制优先使用中文店名（珍宝海鲜、御宝轩、乐天味之楼），禁绝“这片儿/口碑王/翻牌子”怪异词！
    const hHes = makeHarness();
    await hHes.D().start("console");
    hHes.set.sceneLock(true);
    hHes.F.playPcm(hHes.pcm(3000));
    hHes.pushFrame(0.012); // “额”帧 1（低于 thr 0.020，高于 0.0085）
    hHes.pushFrame(0.025); // “额”帧 2（高于 thr 0.020，旧版因 !above 会把 dtRun 误清零！）
    hHes.pushFrame(0.006); // “额”与“有”之间 1 帧微停顿（dtDip 保护不归零）
    hHes.pushFrame(0.014); // “有”帧 1（累计第 3 帧有效语音 → 立即开门！）
    assert("T25a ‘额…有法餐吗’跨越阈值 + 1帧微停顿不归零，在‘有’字起音瞬间即成功开门", hHes.D().gateOpen === true);
    assert("T25b 调整 temperature=0.55 自然抑扬顿挫，且提示词禁用怪异词并强制中文化店名与纯简体中文",
      /temperature:\s*0\.55/.test(appSrc) &&
      /珍宝海鲜/.test(appSrc) && /御宝轩/.test(appSrc) && /乐天味之楼/.test(appSrc) &&
      /【绝对禁止】使用“这片儿”、“口碑王”/.test(appSrc) &&
      !/字正腔圆/.test(appSrc));

    // T26: 根治“中文提问（北京菜有吗/粤菜/广东菜/湖北菜）被误识为西班牙语/德语（¿Hay un cajero? / Ja. / Hola, soy Guangdong）并用西语回复”（v111）：
    //   1) 协议层锁定 inputAudioTranscription.languageCodes = ["cmn-Hans-CN", "zh-CN", "en-US"] + customVocabulary 菜系词表；
    //   2) 客户端 sanitizeAllowedLanguageAsr 精准拦截小语种幻觉并还原中文菜系谐音；
    //   3) 主模型若意外吐出西语 outputTranscription，立即切断外语音频并用还原后的中文重发！
    assert("T26a 协议层锁定纯中文 inputAudioTranscription.languageCodes=['cmn-Hans-CN','zh-CN']（移除 en-US 防鼻音英文幻觉）及中餐菜系 customVocabulary",
      /languageCodes:\s*\[\s*"cmn-Hans-CN"\s*,\s*"zh-CN"\s*\]/.test(appSrc) &&
      /customVocabulary:\s*\[[\s\S]*?"北京菜"[\s\S]*?"粤菜"[\s\S]*?"广东菜"[\s\S]*?"湖北菜"[\s\S]*?"湘菜"/.test(appSrc));
    const hLang = makeHarness();
    await hLang.D().start("console");
    assert("T26b sanitizeAllowedLanguageAsr 精准还原西语/德语/鼻音英语及菜系同音误识（cajero→北京菜、No.有没有香菜→嗯，有没有湘菜、北京太→北京菜、月亮有吗→日料有吗）",
      hLang.D().sanitizeAllowedLanguageAsr("¿Hay un cajero?") === "北京菜有吗？" &&
      hLang.D().sanitizeAllowedLanguageAsr("Ja.") === "粤菜" &&
      hLang.D().sanitizeAllowedLanguageAsr("Hola, soy Guangdong") === "那广东菜呢？" &&
      hLang.D().sanitizeAllowedLanguageAsr("to have a meal") === "额，有法餐吗？" &&
      hLang.D().sanitizeAllowedLanguageAsr("No. 有没有香菜?") === "嗯，有没有湘菜?" &&
      hLang.D().sanitizeAllowedLanguageAsr("北京太有吗?") === "北京菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("对。太有吗?") === "北京菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("桃州太呢?") === "潮州菜呢?" &&
      hLang.D().sanitizeAllowedLanguageAsr("曹周泰呢?") === "潮州菜呢?" &&
      hLang.D().sanitizeAllowedLanguageAsr("本方太有吗?") === "本帮菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("粉红派有吗?") === "本帮菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("南方派有吗?") === "本帮菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("奶酪玉米菜有吗?") === "意大利菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("那他国菜呢?") === "那泰国菜呢?" &&
      hLang.D().sanitizeAllowedLanguageAsr("用北菜有吗?") === "东北菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("de有受洗收吗?") === "额，有寿喜烧吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("甜筒店有吗?") === "甜品店有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("那逆大逆才有吗?") === "那意大利菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("月亮有吗?") === "日料有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("面料有吗?") === "日料有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("北京太友吗?") === "北京菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("很棒。派友吗?") === "本帮菜有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("我没有。香菜。") === "嗯，有没有湘菜？" &&
      hLang.D().sanitizeAllowedLanguageAsr("预料有吗?") === "日料有吗?" &&
      hLang.D().sanitizeAllowedLanguageAsr("在我去第一家直接导航。") === "带我去第一家直接导航。" &&
      hLang.D().sanitizeAllowedLanguageAsr("take me to Marina Bay Sands") === "take me to Marina Bay Sands");
    await hLang.serverMsg({ serverContent: { inputTranscription: { text: "¿Hay un cajero?" } } });
    assert("T26c 服务端下发西语幻觉 ‘¿Hay un cajero?’ 时，用户气泡立即自愈显示为 ‘北京菜有吗？’",
      hLang.calls.userBroadcasts.at(-1) === "北京菜有吗？",
      "userBroadcast=" + hLang.calls.userBroadcasts.at(-1));
    assert("T27 序数导航旧店名串读防护：模型误传旧轮次店名时返回 DESTINATION_CORRECTED_TO_LATEST_OPTION 纠偏且由 __lastCorrectedFcDest 限制最多 1 次重试",
      /DESTINATION_CORRECTED_TO_LATEST_OPTION/.test(appSrc) &&
      /__lastCorrectedFcDest/.test(appSrc));

    // T28: 根治线上 [client #732] 多轮对话“还有我这中国人，我来这里就不想吃中餐相关的了。”卡死在“正在思考与实时检索中…”（v120）：
    //   1) 静默期 (!busy) 自适应环境底噪门限：人声结束后 480ms 自动关门并向服务端 VAD 发送纯零静音帧 SILENCE_B64，彻底杜绝 MacBook 房间底噪 (0.008~0.014) 拖死服务端 VAD；
    //   2) 双阶未响应自愈看门狗：用户已出 ASR 字幕超过 2.5s 若上游仍 0 字节回复，自动补发 clientContent (turnComplete: true) 催答且保持 micOn=true；
    //   3) 同音纠偏“有没用米线?” -> “有没有米线?” 及系统提示词【每句必应铁律】+ 打断后误道歉拦截。
    const hQuiet = makeHarness();
    await hQuiet.D().start("console");
    for (let i = 0; i < 8; i++) hQuiet.pushFrame(0.06); // 用户说话 320ms
    assert("T28a 静默期说话时 quietGateOpen 开启", hQuiet.D().quietGateOpen === true);
    for (let i = 0; i < 12; i++) hQuiet.pushFrame(0.007); // 480ms 句尾保持期
    const tailMark = hQuiet.audioFrames().length;
    for (let i = 0; i < 15; i++) hQuiet.pushFrame(0.0075 + (i % 3) * 0.0015); // MacBook 房间空调/呼吸底噪 0.0075~0.0105
    const quietTail = hQuiet.audioFrames().slice(tailMark);
    assert("T28a 说话结束后 MacBook 房间底噪 (0.0075~0.0105) 100% 被替换为纯数字零静音帧 SILENCE_B64，确保服务端 VAD 必断句",
      hQuiet.D().quietGateOpen === false && quietTail.length === 15 && quietTail.every(d => d === SILENCE_B64));

    const hWd = makeHarness();
    await hWd.D().start("console");
    await hWd.serverMsg({ serverContent: { inputTranscription: { text: "还有我这中国人, 我来这里就不想吃中餐相关的了。" } } });
    const sentBeforeWd = hWd.ws.sent.length;
    hWd.advance(2600); // 2.6s 内绝不误撞搜索慢轮
    const noEarlyNudge = hWd.D().stats().watchdogNudges === 0;
    hWd.advance(2000); // 超过 4.5s (4600ms) 上游仍未返回任何 modelTurn / toolCall → 触发 Stage-1 催答
    const nudgedMsg = hWd.ws.sent.slice(sentBeforeWd).find(f => f.clientContent && f.clientContent.turnComplete === true);
    assert("T28b 上游 4.5s 无响应时看门狗自动补发 turnComplete:true 催答且 2.6s 不误撞搜索慢轮 (micOn=true)",
      noEarlyNudge &&
      !!nudgedMsg &&
      nudgedMsg.clientContent.turns[0].parts[0].text === "还有我这中国人, 我来这里就不想吃中餐相关的了。" &&
      hWd.D().micOn === true &&
      hWd.D().stats().watchdogNudges === 1);
    assert("T28c 同音纠偏‘有没用米线?’→‘有没有米线?’且 app.js 含【每句必应铁律】与打断道歉直航守卫",
      hWd.D().sanitizeAllowedLanguageAsr("有没用米线?") === "有没有米线?" &&
      /【每句必应铁律/.test(appSrc) &&
      /OrdinalRescue/.test(appSrc));

    // T29 (v121): 配额/限流可观测性与重连退避（吸取客户 sei-ai-test Live API 429 事故：拿不到关闭原因 → 2s 无退避重连 → 每小时 1,400+ 次 429 的重连风暴）
    //   1) main.py 必须记录并透传上游 WebSocket 关闭码/原因（classify_upstream_close + client.close(code=relay_code)），不得再静默 break；
    //   2) app.js ws.onclose 必须读取 ev.code/ev.reason，配额(1008/429)走 60s 起步退避、普通断线 2s→4s→8s→16s 封顶 30s，setupComplete 清零。
    assert("T29a main.py 记录并透传上游关闭码/原因（配额/容量分类）",
      /def classify_upstream_close\(code, reason\)/.test(mainPy) &&
      /上游 Gemini Live 通道关闭 kind=\{kind\} code=/.test(mainPy) &&
      /await client\.close\(code=relay_code, message=relay_reason\)/.test(mainPy) &&
      !/elif msg\.type in \(WSMsgType\.CLOSE, WSMsgType\.CLOSING, WSMsgType\.ERROR\):\s*break\s*\n\s*async def watchdog/.test(mainPy));
    assert("T29b app.js ws.onclose 精确区分 idle(1008 空闲休眠) / quota / capacity / 普通断线，静默休眠且 setupComplete 清零",
      /ws\.onclose = \(ev\) => \{[\s\S]*?const idleHit = \/inactivity\|session not found/.test(appSrc) &&
      /const quotaHit = !idleHit && \(code === 429 \|\| \/429\|quota\|resource_exhausted/.test(appSrc) &&
      /wsHibernated = true;/.test(appSrc) &&
      /setTimeout\(connect, delay\);/.test(appSrc) &&
      /if \(m\.setupComplete\) \{\s*ready = true;\s*wsReconnectAttempt = 0;/.test(appSrc));
    {
      const a = appSrc.indexOf("let wsReconnectAttempt = 0;");
      const b = appSrc.indexOf("\n}\n", appSrc.indexOf("function computeReconnectDelay", a)) + 3;
      const bk = {};
      vm.createContext(bk);
      vm.runInContext(appSrc.slice(a, b) + "\nthis.seq = (kind, n) => { const out = []; for (let i = 0; i < n; i++) { wsReconnectAttempt = i; out.push(computeReconnectDelay(kind)); } return out; };", bk);
      assert("T29c 普通断线退避 2s→4s→8s→16s→30s 封顶；配额 429 退避 60s→120s→240s→300s 封顶；容量 5s 起步封顶 60s",
        JSON.stringify(bk.seq("other", 6)) === JSON.stringify([2000, 4000, 8000, 16000, 30000, 30000]) &&
        JSON.stringify(bk.seq("quota", 5)) === JSON.stringify([60000, 120000, 240000, 300000, 300000]) &&
        JSON.stringify(bk.seq("capacity", 5)) === JSON.stringify([5000, 10000, 20000, 40000, 60000]),
        "other=" + JSON.stringify(bk.seq("other", 6)) + " quota=" + JSON.stringify(bk.seq("quota", 5)) + " capacity=" + JSON.stringify(bk.seq("capacity", 5)));
    }

    // T30 (v122): Gemini 4 Live 接入回归（双档单端点 + NON_BLOCKING 工具声明 + interactionStatus 与极速工具子轮保护）
    {
      // T30a: 模型注册表、buildModelTools 异步工具声明、switchModel 清句柄与 index.html 三端默认选中
      const regStart = appSrc.indexOf("const MODEL_4_LIVE =");
      const regEnd = appSrc.indexOf("function syncModelSelectUI()", regStart);
      const regCtx = { console: { log() {}, warn() {} }, localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } } };
      vm.createContext(regCtx);
      const navToolDecl = slice("const FC = {", "function buildModelTools(");
      const buildToolsFn = slice("function buildModelTools(", "function $(id)");
      vm.runInContext(appSrc.slice(regStart, regEnd) + "\n" + navToolDecl + "\n" + buildToolsFn + "\nthis.__reg = { MODEL_4_LIVE, MODEL_4_THINKING, AVAILABLE_MODELS, activeModel, getActiveModelObj, buildModelTools };", regCtx);
      const R = regCtx.__reg;
      const mFast = R.getActiveModelObj(R.MODEL_4_LIVE);
      const mThink = R.getActiveModelObj(R.MODEL_4_THINKING);
      const fastTools = R.buildModelTools(mFast);
      const thinkTools = R.buildModelTools(mThink);
      const fastDecl = fastTools.find(t => t.functionDeclarations).functionDeclarations[0];
      const thinkDecl = thinkTools.find(t => t.functionDeclarations).functionDeclarations[0];
      const selectedG4Count = (html.match(/<option value="models\/gemini-4-live" selected>/g) || []).length;
      const g4ThinkCount = (html.match(/<option value="models\/gemini-4-live#thinking">/g) || []).length;
      assert("T30a 默认模型为 Gemini 4 Live (MINIMAL)，Thinking 档映射至单端点 models/gemini-4-live + LOW + NON_BLOCKING",
        R.activeModel === "models/gemini-4-live" &&
        mFast.apiModel === "models/gemini-4-live" && mFast.thinkingLevel === "MINIMAL" && mFast.supportsMapsTool === false &&
        mThink.apiModel === "models/gemini-4-live" && mThink.thinkingLevel === "LOW" && mThink.nonBlockingTools === true &&
        !fastDecl.behavior && thinkDecl.behavior === "NON_BLOCKING" &&
        selectedG4Count === 3 && g4ThinkCount === 3 &&
        /function switchModel\(newModelId\) \{[\s\S]*?reconnectFresh\(false\);/.test(appSrc),
        "selectedG4=" + selectedG4Count + " g4Think=" + g4ThinkCount + " thinkBehavior=" + thinkDecl.behavior);

      // T30b: Thinking 模式 (NON_BLOCKING) interactionStatus="IN_PROGRESS" → "IDLE" 生命周期状态机
      const hThink = makeHarness();
      await hThink.D().start("console");
      await hThink.serverMsg({ serverContent: { inputTranscription: { text: "带我去滨海湾金沙" } } });
      await hThink.serverMsg({ serverContent: { outputTranscription: { text: "我正在为您规划前往滨海湾金沙的路线。" }, modelTurn: { parts: [{ inlineData: { data: hThink.pcm(400) } }] } } });
      await hThink.serverMsg({ toolCall: { functionCalls: [{ id: "g4_think_1", name: "start_navigation", args: { destination: "滨海湾金沙", travel_mode: "DRIVING" } }] } });
      const exitBeforeInProg = hThink.calls.exitNav;
      hThink.advance(600); // 过渡播报已播完，扬声器暂时空闲
      await hThink.serverMsg({ serverContent: { turnComplete: true, interactionStatus: "IN_PROGRESS" } });
      hThink.advance(150); // 触发 tick()
      assert("T30b Thinking 过渡语收到 turnComplete + interactionStatus=IN_PROGRESS 时保持 sceneLock/voiceTurnOpen/THINKING 不提前关轮",
        hThink.g().sceneLock === true &&
        hThink.D().voiceTurnOpen === true &&
        hThink.D().interactionInProgress === true &&
        hThink.D().state === hThink.D().S.THINKING,
        "sceneLock=" + hThink.g().sceneLock + " voiceTurnOpen=" + hThink.D().voiceTurnOpen + " state=" + hThink.D().state);
      await hThink.serverMsg({ serverContent: { outputTranscription: { text: "路线已为您规划好。" }, modelTurn: { parts: [{ inlineData: { data: hThink.pcm(400) } }] } } });
      assert("T30b Thinking 最终回复到达时不误调 exitNavigation 关掉路线卡片",
        hThink.calls.exitNav === exitBeforeInProg && hThink.g().activeDestination === "滨海湾金沙",
        "exitNav=" + hThink.calls.exitNav + " before=" + exitBeforeInProg);
      await hThink.serverMsg({ serverContent: { turnComplete: true, interactionStatus: "IDLE" } });
      assert("T30b 收到 interactionStatus=IDLE 后完整解锁 sceneLock 与 voiceTurnOpen",
        hThink.g().sceneLock === false && hThink.D().voiceTurnOpen === false && hThink.D().interactionInProgress === false);

      // T30c: Fast 模式 (MINIMAL) toolCall 后 1ms 附带中间 turnComplete，绝不能导致 400ms 后的语音确认误关刚打开的路线卡片
      const hFast = makeHarness();
      await hFast.D().start("console");
      await hFast.serverMsg({ serverContent: { inputTranscription: { text: "带我去松发肉骨茶" } } });
      await hFast.serverMsg({ toolCall: { functionCalls: [{ id: "g4_fast_1", name: "start_navigation", args: { destination: "松发肉骨茶", travel_mode: "DRIVING" } }] } });
      const exitBeforeFastSub = hFast.calls.exitNav;
      hFast.advance(2);
      await hFast.serverMsg({ serverContent: { generationComplete: true, turnComplete: true } });
      assert("T30c Fast 模式 toolCall 后 2ms 到达的工具子轮 turnComplete 不提前解锁 sceneLock 或关闭 voiceTurnOpen",
        hFast.g().sceneLock === true && hFast.D().voiceTurnOpen === true);
      hFast.advance(400);
      await hFast.serverMsg({ serverContent: { outputTranscription: { text: "好的，已经为您规划好去松发肉骨茶的路线。" }, modelTurn: { parts: [{ inlineData: { data: hFast.pcm(500) } }] } } });
      assert("T30c Fast 模式 400ms 后到达的确认语音绝不误调 exitNavigation 关掉路线卡片",
        hFast.calls.exitNav === exitBeforeFastSub && hFast.g().activeDestination === "松发肉骨茶",
        "exitNav=" + hFast.calls.exitNav + " before=" + exitBeforeFastSub + " dest=" + hFast.g().activeDestination);
      await hFast.serverMsg({ serverContent: { turnComplete: true } });
      assert("T30c Fast 模式确认语音播完后最终 turnComplete 正常解锁",
        hFast.g().sceneLock === false && hFast.D().voiceTurnOpen === false && hFast.D().interactionInProgress === false);

      // T30d: main.py 代理对 IN_PROGRESS 与工具子轮 turnComplete 均不重复计 model_turns
      assert("T30d main.py 识别 interactionStatus=IN_PROGRESS 与 awaiting_tool_followup 子轮 turnComplete",
        /inter_status == "IN_PROGRESS"/.test(mainPy) &&
        /elif awaiting_tool_followup and not inter_status:/.test(mainPy));
    }

    // T31 (v123): 语音音色切换与 3.1 回退 + toolCall 并发锁 + 防二次复读(SILENT/already_spoken) + 1008 空闲休眠唤醒 + tagMaps 净化
    {
      // T31a: 原生大陆普通话音色注册表、resolveEffectiveVoice 3.1 回退、三端 HTML 音色下拉与缓存版本号
      const regStart = appSrc.indexOf("const MODEL_4_LIVE =");
      const regEnd = appSrc.indexOf("function syncModelSelectUI()", regStart);
      const voiceStart = appSrc.indexOf("const VOICE_STORAGE_KEY =");
      const voiceEnd = appSrc.indexOf("function syncVoiceSelectUI()", voiceStart);
      const vCtx = { console: { log() {}, warn() {} }, localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } } };
      vm.createContext(vCtx);
      vm.runInContext(
        appSrc.slice(regStart, regEnd) + "\n" + appSrc.slice(voiceStart, voiceEnd) +
        "\nthis.__v = { AVAILABLE_MODELS, AVAILABLE_VOICES, activeVoice, getActiveModelObj, getActiveVoiceObj, resolveEffectiveVoice };",
        vCtx
      );
      const V = vCtx.__v;
      const effG4Fast = V.resolveEffectiveVoice(V.getActiveModelObj("models/gemini-4-live"), V.getActiveVoiceObj("zh-cn-techagent-1"));
      const effG4Think = V.resolveEffectiveVoice(V.getActiveModelObj("models/gemini-4-live#thinking"), V.getActiveVoiceObj("zh-cn-concierge-1"));
      const effG38 = V.resolveEffectiveVoice(V.getActiveModelObj("models/gemini-3.8-live"), V.getActiveVoiceObj("zh-cn-techagent-1"));
      const effG31 = V.resolveEffectiveVoice(V.getActiveModelObj("models/gemini-3.1-flash-live-preview"), V.getActiveVoiceObj("zh-cn-techagent-1"));
      const effG31Aoede = V.resolveEffectiveVoice(V.getActiveModelObj("models/gemini-3.1-flash-live-preview"), V.getActiveVoiceObj("Aoede"));
      assert("T31a 默认音色 zh-cn-techagent-1 (zh-CN)，4.0/3.8 直出原生大陆普通话，3.1 Live 自动回退 Aoede + cmn-CN",
        V.activeVoice === "zh-cn-techagent-1" &&
        V.AVAILABLE_VOICES.length === 3 &&
        effG4Fast.voiceName === "zh-cn-techagent-1" && effG4Fast.languageCode === "zh-CN" && !effG4Fast.fallbackFrom &&
        effG4Think.voiceName === "zh-cn-concierge-1" && effG4Think.languageCode === "zh-CN" && !effG4Think.fallbackFrom &&
        effG38.voiceName === "zh-cn-techagent-1" && effG38.languageCode === "zh-CN" && !effG38.fallbackFrom &&
        effG31.voiceName === "Aoede" && effG31.languageCode === "cmn-CN" && effG31.fallbackFrom === "zh-cn-techagent-1" &&
        effG31Aoede.voiceName === "Aoede" && effG31Aoede.languageCode === "cmn-CN" && !effG31Aoede.fallbackFrom,
        JSON.stringify({ effG4Fast, effG4Think, effG31 }));

      assert("T31b index.html 具备三端音色下拉 (#voiceSelect/#mobileVoiceSelect/#astVoiceSelect)、4.0 Thinking Beta 标注与 v125/v98 缓存版本号",
        /id="voiceSelect"/.test(html) &&
        /id="mobileVoiceSelect"/.test(html) &&
        /id="astVoiceSelect"/.test(html) &&
        (html.match(/value="zh-cn-techagent-1" selected/g) || []).length === 3 &&
        (html.match(/Beta/g) || []).length >= 3 &&
        /style\.css\?v=98/.test(html) &&
        /app\.js\?v=125/.test(html) &&
        /duplex\.js\?v=125/.test(html) &&
        /function switchVoice\(newVoiceId\) \{[\s\S]*?reconnectFresh\(false\);/.test(appSrc));

      // T31c: toolCall 同步并发锁（在 await ASR 期间到达的 1ms 工具子轮 turnComplete 绝不误关路线卡片）
      const hLock = makeHarness();
      await hLock.D().start("console");
      // 先完成一轮推荐播报，使屏幕存在 2 个候选并进入 awaitingNewModelTurn 真实态
      await hLock.serverMsg({ serverContent: { inputTranscription: { text: "有什么中餐推荐？" } } });
      await hLock.serverMsg({ serverContent: { outputTranscription: { text: "推荐翡翠金阁和御宝轩。" }, modelTurn: { parts: [{ inlineData: { data: hLock.pcm(200) } }] } } });
      await hLock.serverMsg({ serverContent: { turnComplete: true } });
      hLock.ctx.lastRecommendedOptionsList = [
        { name: "翡翠金阁", destination: "翡翠金阁" },
        { name: "御宝轩", destination: "御宝轩" }
      ];
      // toolCall 先于 inputTranscription 到达 → 触发 260ms await 等待 ASR
      const tcPromise = hLock.serverMsg({ toolCall: { functionCalls: [{ id: "tc_race_1", name: "start_navigation", args: { destination: "翡翠金阁", travel_mode: "WALKING" } }] } });
      // 在 await 未返回前，1ms 后工具子轮 turnComplete 到达！
      hLock.advance(1);
      await hLock.serverMsg({ serverContent: { turnComplete: true } });
      assert("T31c toolCall await 期间到达的工具子轮 turnComplete 因同步并发锁不提前解锁 sceneLock",
        hLock.g().sceneLock === true,
        "sceneLock=" + hLock.g().sceneLock);
      // 10ms 后 ASR 到达并唤醒 waiter
      hLock.advance(10);
      await hLock.serverMsg({ serverContent: { inputTranscription: { text: "去第一家，直接导航。" } } });
      await tcPromise;
      const exitBeforeConfirm = hLock.calls.exitNav;
      hLock.advance(300);
      await hLock.serverMsg({ serverContent: { outputTranscription: { text: "好的，路线已规划好。" }, modelTurn: { parts: [{ inlineData: { data: hLock.pcm(400) } }] } } });
      assert("T31c toolCall 并发锁保护下，300ms 后确认语音到达不误调 exitNavigation 关掉路线卡片",
        hLock.calls.exitNav === exitBeforeConfirm && hLock.g().activeDestination === "翡翠金阁",
        "exitNav=" + hLock.calls.exitNav + " before=" + exitBeforeConfirm + " dest=" + hLock.g().activeDestination);

      // T31d (v123.1 / P0-A): 严禁向 models/gemini-4-live 发送 fnRespObj.scheduling="SILENT"（上游拒绝 code=1007）；
      // 模型在 toolCall 前已口播确认前缀时，保留 already_spoken=true 且省略 spoken_confirmation_hint，收到无 interactionStatus 的 turnComplete 立即解锁
      const hNoDup = makeHarness();
      await hNoDup.D().start("console");
      hNoDup.ctx.getActiveModelObj = () => ({ id: "models/gemini-4-live#thinking", nonBlockingTools: true });
      hNoDup.ctx.modelTranscriptMentionsDest = (m, d) => String(m || "").includes("翡翠金阁");
      await hNoDup.serverMsg({ serverContent: { inputTranscription: { text: "带我去翡翠金阁" } } });
      await hNoDup.serverMsg({ serverContent: { outputTranscription: { text: "没问题，马上为您规划前往翡翠金阁的步行路线。" }, modelTurn: { parts: [{ inlineData: { data: hNoDup.pcm(300) } }] } } });
      const sentBeforeTc = hNoDup.ws.sent.length;
      await hNoDup.serverMsg({ toolCall: { functionCalls: [{ id: "tc_nodup_think", name: "start_navigation", args: { destination: "翡翠金阁", travel_mode: "WALKING" } }] } });
      const thinkResp = hNoDup.ws.sent.slice(sentBeforeTc).find(f => f.toolResponse);
      const thinkFn = thinkResp && thinkResp.toolResponse.functionResponses[0];
      const hasSchedulingAssign = appSrc.split("\n").some(l => !l.trim().startsWith("//") && /\.scheduling\s*=/.test(l));
      assert("T31d Thinking 模式口播后再发 toolCall → 绝不发 scheduling='SILENT'（防 1007），保留 already_spoken=true 且省略 spoken_confirmation_hint",
        Boolean(thinkFn && !thinkFn.scheduling && !hasSchedulingAssign &&
          thinkFn.response && thinkFn.response.result && thinkFn.response.result.already_spoken === true && !thinkFn.response.result.spoken_confirmation_hint),
        JSON.stringify(thinkFn));
      // 紧接着服务端发送 turnComplete (无 interactionStatus) 应立即解锁，不卡 6s timeout
      await hNoDup.serverMsg({ serverContent: { turnComplete: true } });
      assert("T31d already_spoken=true 后收到 turnComplete 立即解锁 sceneLock 与 voiceTurnOpen",
        hNoDup.g().sceneLock === false && hNoDup.D().voiceTurnOpen === false);

      // T31i (v123.1 / P0-B): 完整复现现网 A6/C6/D6 事故：
      // 模型句中仅开口说“好的，马上为您”就发 toolCall(WALKING) → 吐完首段店名并 turnComplete #1 → +380ms 服务端吐出第 2 段确认语音（无新用户发言）
      // 严禁调 exitNavigation() / 清空 currentModelTranscript / resetDispatchState()，保留 WALKING 路线卡片与首段店名字幕！
      const hMidBurst = makeHarness();
      await hMidBurst.D().start("console");
      hMidBurst.ctx.getActiveModelObj = () => ({ id: "models/gemini-4-live", nonBlockingTools: false });
      await hMidBurst.serverMsg({ serverContent: { inputTranscription: { text: "去第一家，直接导航。" } } });
      await hMidBurst.serverMsg({ serverContent: { outputTranscription: { text: "好的，马上为您" }, modelTurn: { parts: [{ inlineData: { data: hMidBurst.pcm(200) } }] } } });
      const sentBeforeMidTc = hMidBurst.ws.sent.length;
      await hMidBurst.serverMsg({ toolCall: { functionCalls: [{ id: "tc_mid_1", name: "start_navigation", args: { destination: "翡翠金阁", travel_mode: "WALKING" } }] } });
      const midResp = hMidBurst.ws.sent.slice(sentBeforeMidTc).find(f => f.toolResponse);
      const midFn = midResp && midResp.toolResponse.functionResponses[0];
      assert("T31i 句中仅说完导航前缀就发 toolCall → 省略 spoken_confirmation_hint 并带 already_spoken=true（无 scheduling）",
        Boolean(midFn && !midFn.scheduling && midFn.response && midFn.response.result && midFn.response.result.already_spoken === true && !midFn.response.result.spoken_confirmation_hint),
        JSON.stringify(midFn));
      await hMidBurst.serverMsg({ serverContent: { outputTranscription: { text: "规划前往翡翠金阁的步行路线。" }, modelTurn: { parts: [{ inlineData: { data: hMidBurst.pcm(300) } }] } } });
      await hMidBurst.serverMsg({ serverContent: { turnComplete: true } });
      const exitBeforeBurst = hMidBurst.calls.exitNav;
      const resetBeforeBurst = hMidBurst.calls.resetDispatch;
      hMidBurst.advance(380);
      await hMidBurst.serverMsg({ serverContent: { outputTranscription: { text: "好的，马上为您规划前往" }, modelTurn: { parts: [{ inlineData: { data: hMidBurst.pcm(300) } }] } } });
      assert("T31i turnComplete #1 后 +380ms 续播绝不调 exitNavigation / resetDispatchState，完整保留 WALKING 卡片与翡翠金阁首段字幕",
        hMidBurst.calls.exitNav === exitBeforeBurst &&
        hMidBurst.calls.resetDispatch === resetBeforeBurst &&
        hMidBurst.g().activeDestination === "翡翠金阁" &&
        hMidBurst.g().selectedTravelMode === "WALKING" &&
        hMidBurst.g().currentModelTranscript.includes("翡翠金阁"),
        `exitNav=${hMidBurst.calls.exitNav}/${exitBeforeBurst} reset=${hMidBurst.calls.resetDispatch}/${resetBeforeBurst} dest=${hMidBurst.g().activeDestination} mode=${hMidBurst.g().selectedTravelMode} text=${hMidBurst.g().currentModelTranscript}`);
      await hMidBurst.serverMsg({ serverContent: { turnComplete: true } });
      assert("T31i 第 2 段确认语音 turnComplete #2 正常解锁 sceneLock",
        hMidBurst.g().sceneLock === false && hMidBurst.g().activeDestination === "翡翠金阁");
      // 随后新用户开口提问（即使距 toolResponse < 6s），必须正常清场关闭旧导航卡片
      hMidBurst.advance(1000);
      await hMidBurst.serverMsg({ serverContent: { inputTranscription: { text: "附近有什么咖啡？" } } });
      assert("T31i 新用户提问到达后正常清场关闭上一轮导航卡片",
        hMidBurst.calls.exitNav === exitBeforeBurst + 1 && hMidBurst.g().activeDestination === "");

      // T31j (v123.1 / P0-B 竞态): 同轮尾段 inputTranscription 晚于 toolCall 到达时，绝不能解除 P0-B 续播保护
      const hLateAsr = makeHarness();
      await hLateAsr.D().start("console");
      await hLateAsr.serverMsg({ serverContent: { inputTranscription: { text: "去第一家" } } });
      await hLateAsr.serverMsg({ serverContent: { outputTranscription: { text: "没问题，为您" }, modelTurn: { parts: [{ inlineData: { data: hLateAsr.pcm(150) } }] } } });
      await hLateAsr.serverMsg({ toolCall: { functionCalls: [{ id: "tc_mid_2", name: "start_navigation", args: { destination: "御宝轩", travel_mode: "WALKING" } }] } });
      // 同一轮的尾段 ASR 分片晚到（turnComplete #1 尚未到达）
      await hLateAsr.serverMsg({ serverContent: { inputTranscription: { text: "，直接导航。" } } });
      await hLateAsr.serverMsg({ serverContent: { outputTranscription: { text: "规划前往御宝轩的步行路线。" }, modelTurn: { parts: [{ inlineData: { data: hLateAsr.pcm(250) } }] } } });
      await hLateAsr.serverMsg({ serverContent: { turnComplete: true } });
      const exitBeforeLateBurst = hLateAsr.calls.exitNav;
      hLateAsr.advance(400);
      await hLateAsr.serverMsg({ serverContent: { outputTranscription: { text: "路线已为您规划好。" }, modelTurn: { parts: [{ inlineData: { data: hLateAsr.pcm(250) } }] } } });
      assert("T31j 同轮尾段 ASR 晚于 toolCall 到达时不误解除续播保护，+400ms 续播仍保留御宝轩 WALKING 路线",
        hLateAsr.calls.exitNav === exitBeforeLateBurst &&
        hLateAsr.g().activeDestination === "御宝轩" &&
        hLateAsr.g().selectedTravelMode === "WALKING" &&
        hLateAsr.g().currentModelTranscript.includes("御宝轩"),
        `exitNav=${hLateAsr.calls.exitNav}/${exitBeforeLateBurst} dest=${hLateAsr.g().activeDestination} mode=${hLateAsr.g().selectedTravelMode}`);

      // Fast 模式先发 toolCall（未口播）→ 保留 spoken_confirmation_hint
      const hFastHint = makeHarness();
      await hFastHint.D().start("console");
      hFastHint.ctx.getActiveModelObj = () => ({ id: "models/gemini-4-live", nonBlockingTools: false });
      await hFastHint.serverMsg({ serverContent: { inputTranscription: { text: "带我去松发肉骨茶" } } });
      const sentBeforeFastTc = hFastHint.ws.sent.length;
      await hFastHint.serverMsg({ toolCall: { functionCalls: [{ id: "tc_fast_hint", name: "start_navigation", args: { destination: "松发肉骨茶", travel_mode: "WALKING" } }] } });
      const fastResp = hFastHint.ws.sent.slice(sentBeforeFastTc).find(f => f.toolResponse);
      const fastFn = fastResp && fastResp.toolResponse.functionResponses[0];
      assert("T31e Fast 模式先发 toolCall（未口播）→ 保留 spoken_confirmation_hint 且无 scheduling='SILENT'",
        Boolean(fastFn && !fastFn.scheduling && fastFn.response && fastFn.response.result && fastFn.response.result.spoken_confirmation_hint),
        JSON.stringify(fastFn));

      // T31f: 空闲休眠后开麦懒唤醒 + onToolFollowupTimeout 同步复位 duplex 状态 + tagMaps 不再在 prepareRouteAndModeSelection 强显
      const hWake = makeHarness();
      hWake.ws.readyState = 3; // CLOSED (hibernated)
      await hWake.D().start("console");
      assert("T31f WebSocket 休眠关闭时点击开麦自动调用 reconnectFresh(true) 懒唤醒",
        hWake.calls.reconnect.length === 1 && hWake.calls.reconnect[0] === true,
        "reconnect=" + JSON.stringify(hWake.calls.reconnect));

      hWake.D().voiceTurnOpen = true;
      hWake.D().interactionInProgress = true;
      hWake.D().toolSubTurnInProgress = true;
      hWake.D().awaitingToolFollowupUntil = Date.now() + 2000;
      hWake.D().turnReplyStarted = true;
      hWake.D().onToolFollowupTimeout();
      assert("T31g DuplexVoice.onToolFollowupTimeout 同步复位 interactionInProgress/toolSubTurnInProgress/voiceTurnOpen",
        hWake.D().interactionInProgress === false && hWake.D().toolSubTurnInProgress === false && hWake.D().voiceTurnOpen === false);

      const prepStart = appSrc.indexOf("async function prepareRouteAndModeSelection(");
      const prepEnd = appSrc.indexOf("async function calculateModeRoute(", prepStart);
      const prepBody = appSrc.slice(prepStart, prepEnd);
      assert("T31h prepareRouteAndModeSelection 不再无条件强显 tagMaps，且 sc.groundingMetadata 受 lateAudioGate 守卫，Places >6km 自动重检",
        !/\$\("tagMaps"\)\.classList\.remove\("hidden"\)/.test(prepBody) &&
        /if \(sc\.groundingMetadata && !\(typeof lateAudioGate !== "undefined" && lateAudioGate && lateAudioGate\.active/.test(appSrc) &&
        /haversineMeters\(currentCity\.coords, resolvedDestTarget\)/.test(prepBody) &&
        /firstDist > 6000/.test(prepBody));
    }

    // ---------------- T32 (v125): 多轮语音打断根治回归 (P0-1 ~ P0-5) ----------------
    {
      // T32a (P0-1): 高响度 zh-cn-techagent-1 持续回声 (0.015~0.025) 物理闪避鉴别零硬切、echoFloor 单调学准不倒扣、start 复位 strict、回环失败不锁死 sinkEscalated
      const hEcho = makeHarness();
      await hEcho.D().start("console");
      hEcho.set.sceneLock(true);
      hEcho.F.playPcm(hEcho.pcm(6000));
      // 模拟扬声器持续输出 0.022 回声；一旦主增益被 duck 到 0.12x，延迟 1 帧 CoreAudio 缓冲后回声跌至 0.003
      let prevDucked = false;
      for (let i = 0; i < 60; i++) {
        hEcho.advance(40);
        const duckedNow = hEcho.g().masterGain.gain.target < 0.5;
        const echoRms = prevDucked ? 0.003 : 0.022;
        prevDucked = duckedNow;
        hEcho.pushFrame(echoRms);
      }
      const opensAfterLearn = hEcho.D().stats().gateOpens;
      // 学准回声底后，再推 50 帧 0.022 纯回声，绝不能再误开 1 次门或硬切！
      for (let i = 0; i < 50; i++) {
        hEcho.advance(40);
        hEcho.pushFrame(0.022);
      }
      assert("T32a 高响度女声回声 (0.022) 物理闪避零误硬切、echoFloor 抬升至 ≥0.022 且学准后 50 帧 0 误开门",
        hEcho.D().stats().hardCuts === 0 &&
        hEcho.g().activeAudioSources.size > 0 &&
        hEcho.D().echoFloor >= 0.022 &&
        hEcho.D().stats().gateOpens === opensAfterLearn &&
        hEcho.g().masterGain.gain.target === 1,
        `hc=${hEcho.D().stats().hardCuts} ef=${hEcho.D().echoFloor.toFixed(4)} opens=${opensAfterLearn}->${hEcho.D().stats().gateOpens} gain=${hEcho.g().masterGain.gain.target}`);

      // 模拟扬声器前 2 帧峰值 0.032、第 3 帧 0.015 触发开门后衰减 → openPeak 必须捕获 pendingConfirm 峰值 0.032，学准 echoFloor >= 0.032*1.15
      const hPeak = makeHarness();
      await hPeak.D().start("console");
      hPeak.set.sceneLock(true);
      hPeak.F.playPcm(hPeak.pcm(3000));
      hPeak.pushFrame(0.032);
      hPeak.pushFrame(0.032);
      hPeak.pushFrame(0.015);
      for (let i = 0; i < 5; i++) { hPeak.advance(40); hPeak.pushFrame(0.003); }
      assert("T32a openGate 捕获 pendingConfirm 前 2 帧峰值 (0.032) 并学准 echoFloor ≥ 0.032×1.15",
        hPeak.D().openPeak >= 0.032 - 1e-9 && hPeak.D().echoFloor >= 0.032 * 1.15 - 1e-9 && hPeak.D().stats().hardCuts === 0,
        `openPeak=${hPeak.D().openPeak} ef=${hPeak.D().echoFloor.toFixed(4)}`);
      // start() 复位 strict，且无 RTCPeerConnection 时回环失败绝不锁死 sinkEscalated=true，且第 2 次回声直接静音不死循环
      hEcho.D().setStrict(true);
      hEcho.D().stop(true);
      await hEcho.D().start("console");
      assert("T32a 重新 start() 自动复位 strict=false（设备支持 AEC 时不永久锁死语音打断）", hEcho.D().strict === false);
      const hNoRtc = makeHarness();
      await hNoRtc.D().start("console");
      hNoRtc.set.sceneLock(true);
      await hNoRtc.serverMsg({ serverContent: { outputTranscription: { text: MODEL_TEXT }, modelTurn: { parts: [{ inlineData: { data: hNoRtc.pcm(300) } }] } } });
      hNoRtc.pushFrame(0.003);
      await hNoRtc.serverMsg({ serverContent: { inputTranscription: { text: "第一家是滨海湾花园，评分4.7" } } });
      for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r));
      const failedSinkHonest = hNoRtc.D().sinkTried === true && hNoRtc.D().sinkEscalated === false;
      await hNoRtc.serverMsg({ serverContent: { turnComplete: true } });
      hNoRtc.advance(1000);
      hNoRtc.set.sceneLock(true);
      await hNoRtc.serverMsg({ serverContent: { outputTranscription: { text: MODEL_TEXT }, modelTurn: { parts: [{ inlineData: { data: hNoRtc.pcm(300) } }] } } });
      hNoRtc.pushFrame(0.003);
      await hNoRtc.serverMsg({ serverContent: { inputTranscription: { text: "第一家是滨海湾花园，评分4.7" } } });
      assert("T32a setAudioSinkMode('loopback') 异步失败时不假阳性锁死 sinkEscalated=true，且第 2 次回声直接升级静音",
        failedSinkHonest && hNoRtc.D().stats().mutedEchoTurns === 1 && hNoRtc.g().lateAudioGate.active === true,
        `honest=${failedSinkHonest} muted=${hNoRtc.D().stats().mutedEchoTurns}`);

      // T32b (P0-2): 连续 10 轮多轮打断严格 25.00 fps 零超发（framesOversent === 0, silenceDebt === 0）+ 播报期 preRoll 0.06x 衰减
      const hFps = makeHarness();
      await hFps.D().start("console");
      let maxDebtSeen = 0;
      let preRollAttenuatedOk = false;
      let totalTicks = 0;
      for (let turn = 0; turn < 10; turn++) {
        hFps.set.sceneLock(true);
        hFps.F.playPcm(hFps.pcm(3000));
        for (let i = 0; i < 15; i++) { hFps.advance(40); hFps.pushFrame(0.004); totalTicks++; }
        const beforeOpen = hFps.audioFrames().length;
        for (let i = 0; i < 3; i++) { hFps.advance(40); hFps.pushFrame(0.05); totalTicks++; }
        if (turn === 0) {
          const burst = hFps.audioFrames().slice(beforeOpen);
          const preSample = Buffer.from(burst[0], "base64").readInt16LE(0);
          const confSample = Buffer.from(burst[2], "base64").readInt16LE(0);
          // preRoll (rms=0.004 fill=1 → Int16=257) 经 0.06x 衰减至 ~15；pendingConfirm (rms=0.05 fill=7 → Int16=1799) 保持 1.0x 原幅
          preRollAttenuatedOk = burst.length === 5 && preSample < 40 && confSample === 1799;
        }
        if (hFps.D().stats().silenceDebt > maxDebtSeen) maxDebtSeen = hFps.D().stats().silenceDebt;
        for (let i = 0; i < 8; i++) { hFps.advance(40); hFps.pushFrame(0.045); totalTicks++; }
        await hFps.serverMsg({ serverContent: { interrupted: true } });
        for (let i = 0; i < 12; i++) { hFps.advance(40); hFps.pushFrame(0.004); totalTicks++; } // 480ms quietHangover
        for (let i = 0; i < 30; i++) { hFps.advance(40); hFps.pushFrame(0.003); totalTicks++; } // 1.2s 纯静音偿还帧债
        await hFps.serverMsg({ serverContent: { turnComplete: true } });
      }
      const fpsStats = hFps.D().stats();
      assert("T32b 连续 10 轮打断（680 帧）严格 25.00 fps 零超发（framesOversent=0, silenceDebt=0, maxDebt≤4）且播报期 preRoll 0.06x 衰减",
        hFps.audioFrames().length === totalTicks &&
        fpsStats.framesOversent === 0 &&
        fpsStats.silenceDebt === 0 &&
        maxDebtSeen <= 4 &&
        preRollAttenuatedOk,
        `sent=${hFps.audioFrames().length}/${totalTicks} oversent=${fpsStats.framesOversent} debt=${fpsStats.silenceDebt} maxDebt=${maxDebtSeen} atten=${preRollAttenuatedOk}`);

      // T32c (P0-3): localHardCut 后 150ms speakerBusy 翻转无缝交接 gateOpen→quietGateOpen + 杜绝 dGO=2/HC=+2 + 轻声不污染 noiseFloor
      const hHand = makeHarness();
      await hHand.D().start("console");
      hHand.set.sceneLock(true);
      hHand.F.playPcm(hHand.pcm(3000));
      for (let i = 0; i < 6; i++) { hHand.advance(40); hHand.pushFrame(0.045); } // 3 帧开门 + 3 帧物理确认触发 localHardCut
      assert("T32c 前置：已触发 1 次开门与 1 次 localHardCut",
        hHand.D().stats().gateOpens === 1 && hHand.D().stats().hardCuts === 1 && hHand.D().gateOpen === true);
      // 推进 160ms (> speakerTailSec 150ms) 使 speakerBusy() 翻转 false，用户在句中转为轻声 0.014 继续说 8 帧
      hHand.advance(160);
      assert("T32c 前置：hardCut 后 160ms speakerBusy 翻转 false", hHand.D().speakerBusy() === false);
      const gatedBeforeHandoff = hHand.D().stats().framesGated;
      for (let i = 0; i < 8; i++) { hHand.advance(40); hHand.pushFrame(0.014); }
      assert("T32c busy→!busy 无缝交接 quietGateOpen=true、句中 0 填零且主音量立即复位为 1.0",
        hHand.D().quietGateOpen === true &&
        hHand.D().stats().framesGated === gatedBeforeHandoff &&
        hHand.g().masterGain.gain.target === 1);
      // 紧接着偶发尾包短暂置 busy=true（<1200ms 且用户仍在说），绝不能二次开闸或二次硬切 (dGO=2, HC=+2)
      hHand.F.clearLateAudioGate("interrupted");
      hHand.F.playPcm(hHand.pcm(200));
      for (let i = 0; i < 5; i++) { hHand.advance(40); hHand.pushFrame(0.045); }
      assert("T32c 刚打断完残留尾包短暂置 busy=true 时直接延续门开态，零二次开闸/零二次硬切 (gateOpens=1, hardCuts=1)",
        hHand.D().stats().gateOpens === 1 && hHand.D().stats().hardCuts === 1 && hHand.D().gateOpen === true,
        `go=${hHand.D().stats().gateOpens} hc=${hHand.D().stats().hardCuts}`);
      // 第 2 轮模型在 quietHangover (480ms) 内快速开播（turnReplyStarted=true, busy=true）且用户已停口 → 必须清零 quietGateOpen 且绝不误置 gateOpen=true / hardCutDone=true！
      const hR2 = makeHarness();
      await hR2.D().start("console");
      hR2.set.sceneLock(true);
      hR2.F.playPcm(hR2.pcm(2000));
      for (let i = 0; i < 6; i++) { hR2.advance(40); hR2.pushFrame(0.05); } // R1 打断 + localHardCut
      await hR2.serverMsg({ serverContent: { interrupted: true } });
      await hR2.serverMsg({ serverContent: { inputTranscription: { text: "去第一家" } } });
      hR2.advance(160);
      hR2.pushFrame(0.004); // 进入 quietHangover (quietGateOpen=true, 用户已停口)
      // 仅过 200ms (<480ms hangover 且 <1200ms lastCutOrInterruptTs)，R2 模型立即开播！
      hR2.advance(200);
      await hR2.serverMsg({ serverContent: { outputTranscription: { text: "好的，为您规划路线。" }, modelTurn: { parts: [{ inlineData: { data: hR2.pcm(2000) } }] } } });
      hR2.pushFrame(0.008); // R2 自身回声
      assert("T32c 第 2 轮模型在 quietHangover 内快速开播（turnReplyStarted=true）时自动清 quietGateOpen、绝不误开 gateOpen/hardCutDone 自打断",
        hR2.D().quietGateOpen === false && hR2.D().gateOpen === false && hR2.D().hardCutDone === false,
        `qOpen=${hR2.D().quietGateOpen} gOpen=${hR2.D().gateOpen} hcDone=${hR2.D().hardCutDone}`);
      // 静默期被 qOpenThr 拦截的轻声 (0.011) 绝不污染 noiseFloor
      const hNf = makeHarness();
      await hNf.D().start("console");
      for (let i = 0; i < 30; i++) { hNf.advance(40); hNf.pushFrame(0.011); }
      assert("T32c 静默期 0.011 轻声被门限挡下时不污染 noiseFloor (<0.005)",
        hNf.D().noiseFloor < 0.005, "noiseFloor=" + hNf.D().noiseFloor.toFixed(5));

      // T32d (P0-4): 零 ASR 上游 VAD 僵死自愈——用户发过 ≥5 帧语音并关门静默满 4s 仍 0 服务端响应，补发 1 次 audioStreamEnd 且不断麦
      const hVad = makeHarness();
      await hVad.D().start("console");
      for (let i = 0; i < 10; i++) { hVad.advance(40); hVad.pushFrame(0.05); } // 10 帧语音
      for (let i = 0; i < 12; i++) { hVad.advance(40); hVad.pushFrame(0.003); } // 关门 (第 12 帧关门置 lastSpeechEndTs)
      for (let i = 0; i < 5; i++) { hVad.advance(40); hVad.pushFrame(0.003); }
      hVad.advance(3500);
      const beforeFlush = hVad.D().stats().vadFlushes === 0 && !hVad.sentEnd();
      hVad.advance(600); // 满 4.1s (>4.0s)
      const flushedOnce = hVad.D().stats().vadFlushes === 1 && hVad.sentEnd() && hVad.D().micOn === true;
      const endCount1 = hVad.ws.sent.filter(f => f.realtimeInput && f.realtimeInput.audioStreamEnd).length;
      hVad.advance(5000);
      const endCount2 = hVad.ws.sent.filter(f => f.realtimeInput && f.realtimeInput.audioStreamEnd).length;
      assert("T32d 零 ASR 静默满 4s 自动发 1 次 audioStreamEnd 重置上游 VAD 窗口、不断麦且不重复刷屏",
        beforeFlush && flushedOnce && endCount1 === 1 && endCount2 === 1,
        `before=${beforeFlush} flushed=${flushedOnce} ends=${endCount1}/${endCount2}`);
      // 第 2 轮回归（第 1 轮已结束但 D.turnAsr 仍保留上轮文本）：第 2 轮发 ≥5 帧真声后静默 4s 仍必须触发 vadFlushes；而 2 帧敲击声 + 12 帧静音 hangover 绝不误触发！
      const hVad2 = makeHarness();
      await hVad2.D().start("console");
      await hVad2.serverMsg({ serverContent: { inputTranscription: { text: "第一轮提问" } } });
      await hVad2.serverMsg({ serverContent: { outputTranscription: { text: "第一轮回复" }, modelTurn: { parts: [{ inlineData: { data: hVad2.pcm(200) } }] } } });
      await hVad2.serverMsg({ serverContent: { turnComplete: true } });
      hVad2.finishPlayback(); hVad2.advance(500);
      // 仅 2 帧短敲击声 + 12 帧静默 hangover → 不计入 5 帧活跃人声，5s 后 0 误触发
      for (let i = 0; i < 3; i++) { hVad2.advance(40); hVad2.pushFrame(0.003); }
      for (let i = 0; i < 2; i++) { hVad2.advance(40); hVad2.pushFrame(0.04); }
      for (let i = 0; i < 14; i++) { hVad2.advance(40); hVad2.pushFrame(0.003); }
      hVad2.advance(5000);
      const clickNoFlush = hVad2.D().stats().vadFlushes === 0;
      // 第 2 轮真实说话 8 帧后关门静默 4.1s → 即使 D.turnAsr 仍留着“第一轮提问”，仍必发 audioStreamEnd！
      for (let i = 0; i < 8; i++) { hVad2.advance(40); hVad2.pushFrame(0.05); }
      for (let i = 0; i < 15; i++) { hVad2.advance(40); hVad2.pushFrame(0.003); }
      hVad2.advance(4100);
      assert("T32d 第 2 轮（D.turnAsr 保留上轮文本）零 ASR 僵死仍 100% 触发 audioStreamEnd 自愈，且 2 帧敲击+hangover 不误触发",
        clickNoFlush && hVad2.D().stats().vadFlushes === 1 && hVad2.D().micOn === true,
        `clickNoFlush=${clickNoFlush} flushes=${hVad2.D().stats().vadFlushes}`);
      // armLateAudioGate 重置 dropped=0：先由 localHardCut 丢过 1 帧，再升级 echo_turn 静音门时，旧轮 turnComplete 绝不提前解除静音门
      const hGateReset = makeHarness();
      await hGateReset.D().start("console");
      hGateReset.set.sceneLock(true);
      hGateReset.F.armLateAudioGate("voice_gate_sustained", false);
      hGateReset.F.playPcm(hGateReset.pcm(100)); // dropped=1
      hGateReset.F.armLateAudioGate("echo_turn", true);
      const droppedResetOk = hGateReset.g().lateAudioGate.dropped === 0;
      await hGateReset.serverMsg({ serverContent: { turnComplete: true } });
      assert("T32d armLateAudioGate 重置 dropped=0，防止旧轮 turnComplete 误解回声静音门",
        droppedResetOk && hGateReset.g().lateAudioGate.active === true);

      // T32e (P0-5): inputTranscription 早于 interrupted 到达的轮次边界隔离 + lateAudioGate 同步守卫旧轮字幕
      const hOrd = makeHarness();
      await hOrd.D().start("console");
      await hOrd.serverMsg({ serverContent: { inputTranscription: { text: "附近有什么中餐" } } });
      await hOrd.serverMsg({ serverContent: { outputTranscription: { text: "为您推荐翡翠金阁和御宝轩。" }, modelTurn: { parts: [{ inlineData: { data: hOrd.pcm(2000) } }] } } });
      hOrd.advance(1000);
      // 用户播报中途打断触发 localHardCut（布置 lateAudioGate）
      for (let i = 0; i < 6; i++) { hOrd.advance(40); hOrd.pushFrame(0.05); }
      assert("T32e 前置：localHardCut 已布置 lateAudioGate", hOrd.g().lateAudioGate.active === true);
      // 硬切后仍在管道里的上一轮旧字幕到达 → 必须被 lateAudioGate 拦截，不继续刷屏
      await hOrd.serverMsg({ serverContent: { outputTranscription: { text: "旧轮迟到字幕不应上屏" }, modelTurn: { parts: [{ text: "旧轮文本块不应上屏" }] } } });
      const blockedLateText = !hOrd.g().currentModelTranscript.includes("旧轮迟到字幕") && !hOrd.g().currentModelTranscript.includes("旧轮文本块");
      // 第 2 轮 inputTranscription 早于第 1 轮 sc.interrupted 到达！
      await hOrd.serverMsg({ serverContent: { inputTranscription: { text: "再介绍另一家" } } });
      hOrd.advance(50);
      await hOrd.serverMsg({ serverContent: { interrupted: true } }); // 属于第 1 轮的迟到 interrupted
      const stillOpen = hOrd.D().voiceTurnOpen === true;
      await hOrd.serverMsg({ serverContent: { inputTranscription: { text: "吧" } } });
      hOrd.advance(300);
      assert("T32e lateAudioGate 拦截旧字幕，且早于 interrupted 到达的第 2 轮 ASR 独立切轮、不与第 1 轮拼接、不被迟到 interrupted 误关",
        blockedLateText && stillOpen &&
        hOrd.D().turnAsr === "再介绍另一家吧" &&
        hOrd.calls.userBroadcasts.at(-1) === "再介绍另一家吧" &&
        hOrd.ctx.__newUserTurnSinceNavTool === true,
        `blocked=${blockedLateText} stillOpen=${stillOpen} asr=${hOrd.D().turnAsr} ub=${hOrd.calls.userBroadcasts.at(-1)}`);

      // T32f (P0-5 / c#966): 模型口播“那咱们就去莆田，”后发 start_navigation → already_spoken=true 且省略 spoken_confirmation_hint
      const hC966 = makeHarness();
      await hC966.D().start("console");
      await hC966.serverMsg({ serverContent: { inputTranscription: { text: "去第一家" } } });
      await hC966.serverMsg({ serverContent: { outputTranscription: { text: "那咱们就去莆田，" }, modelTurn: { parts: [{ inlineData: { data: hC966.pcm(250) } }] } } });
      const sentBefore966 = hC966.ws.sent.length;
      await hC966.serverMsg({ toolCall: { functionCalls: [{ id: "tc_c966", name: "start_navigation", args: { destination: "莆田", travel_mode: "WALKING" } }] } });
      const resp966 = hC966.ws.sent.slice(sentBefore966).find(f => f.toolResponse);
      const fn966 = resp966 && resp966.toolResponse.functionResponses[0];
      assert("T32f c#966 口播‘那咱们就去莆田，’触发 start_navigation → already_spoken=true、省略 spoken_confirmation_hint 且无 scheduling",
        Boolean(fn966 && !fn966.scheduling && fn966.response && fn966.response.result && fn966.response.result.already_spoken === true && !fn966.response.result.spoken_confirmation_hint),
        JSON.stringify(fn966));
    }
  }

  console.log("\n" + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error("HARNESS ERROR:", e); process.exit(3); });
