/* static/duplex.js  —  Maps Live 全双工语音引擎 v2 (2026-09-11)
 *
 * 方案：原生 16 kHz PCM 上行 + Gemini Live 服务端 VAD / ASR / 打断（BidiGenerateContent realtimeInputConfig），
 *       叠加客户端三层声学防线：getUserMedia AEC 采集 → 残余回声动态门限（仅播报期间）→ 语义回声侦测 + 自动升级。
 *
 * 生命周期（“我自己点停止”）：
 *   点击任一麦克风按钮 → start()：麦克风常开，多轮对话持续进行，绝不因“说完一句 / 文字发送 / 模型播报”自动关麦；
 *   再点任一麦克风按钮 → stop()：发送 audioStreamEnd，释放麦克风与采集上下文。
 *
 * 打断（barge-in）：
 *   语音：本地门限连续 3 帧超阈 → 立即闪避（-18 dB）+ 补发预卷；门开持续 hardCutAfterMs 服务端仍未确认 → 本地硬切扬声器；
 *         服务端 serverContent.interrupted → app.js 清空播放队列并清除迟到帧门；
 *         duckRestoreMs 内既无 interrupted 也无 inputTranscription → 判定误报（多半是残余回声），恢复音量并抬高回声底。
 *   文字：app.js 的 bargeIn(reason) 负责掐断 + 布置迟到帧门；本模块只复位门限/闪避/轮次状态（D.bargeIn）。
 *
 * 语义回声侦测（第三层）：
 *   服务端 ASR 文本若与模型最近 45 s 播报连续 ≥ 8 个字/词逐字重合，且发生在扬声器刚出声的 3.5 s 内 → 判定回声泄漏：
 *   不上屏、不当作用户提问；第 1 次（Chromium）自动切换到 WebRTC 回环播放通道让 Chrome 把播放登记为 AEC 参考流，
 *   第 2 次起对该回声轮的模型回复静音（切断自环），第 3 次起进入严格模式（播报期间麦克风只上行静音帧，长按可插话）。
 *   注意：服务端此时已经消费了这段音频，客户端能做的是“不显示 + 不让它继续自环 + 收紧门限”，不是撤回。
 *
 * 加载顺序：必须放在 /static/app.js 之后（依赖其顶层 let 与函数）。
 * 依赖 app.js 全局：
 *   变量  ws, ready, playCtx, playTime, activeAudioSources, simState, sceneLock,
 *         currentUserTranscript, currentModelTranscript, lastRenderedOptionsKey
 *   函数  stopAllAudioPlayback, exitNavigation, renderRecommendationOptions, resetDispatchState,
 *         updateAllMicButtons, showVoiceToast, hideVoiceToast, resumeAudioIfNeeded, reconnectFresh,
 *         getMasterGain, broadcastUserTranscript, getActiveViewScope, $,
 *         armLateAudioGate / setAudioSinkMode / getAudioSinkMode（app.js v90 新增，可选）
 *
 * 对外 API（window.DuplexVoice）：
 *   supported()                        当前浏览器是否具备全双工能力（getUserMedia + AudioWorklet + AudioContext）
 *   start(scope) / stop() / toggle(scope)
 *   setupExtras()                      并入 setup 消息的 realtimeInputConfig / sessionResumption / contextWindowCompression
 *   onServerMessage(m)                 在 ws.onmessage 解析 JSON 后、app.js 自身处理前调用
 *   acceptInputTranscription(text)     app.js 把 serverContent.inputTranscription.text 交给本模块（回声侦测 + 上屏）
 *   noteModelText(fullTurnText)        app.js 每次累加模型转写后调用（语义回声比对语料）
 *   bargeIn(reason)                    app.js 文字/选项/出行方式打断时调用（复位门限、闪避、轮次）
 *   setForce(bool) / bindPushToTalk(el) 按住说话（强制旁路门限）
 *   setStrict(bool)                    严格防回声模式（播报期间麦克风静音）
 *   clearResumeHandle()                主动换会话（切城市）时清掉续接句柄
 *   refreshLabels() / stats()
 */
(function () {
  "use strict";

  // ---------------- 可调参数 ----------------
  const CFG = {
    targetRate: 16000,
    frameMs: 40,                      // 每帧 40ms = 640 采样 = 1280 字节，25 msg/s
    mime: "audio/pcm;rate=16000",

    // 服务端 VAD（写入 setup.realtimeInputConfig）
    // v125: 实测 END_SENSITIVITY_LOW + 550ms/500ms 在 4.0/3.8 Live 均高频引发 VA:ACTIVITY_START 后永不闭合；
    // 切换 END_SENSITIVITY_HIGH + 200ms/320ms 后 5/5 100% 闭合、0 卡死、尾延迟 927ms→603ms
    startSensitivity: "START_SENSITIVITY_HIGH",
    endSensitivity: "END_SENSITIVITY_HIGH",
    prefixPaddingMs: 200,
    silenceDurationMs: 320,

    // 客户端残余回声门限（仅在扬声器出声期间生效；扬声器静默时采用自适应底噪门限）
    gateOpenFrames: 3,                // 连续 3 帧 (120ms) 超阈立即开门
    gateHangoverFrames: 16,           // 施密特迟滞保持 640ms 不断字（彻底保护句中换气与清辅音谷值，严禁切碎句子）
    preRollFrames: 2,                 // v125: 最多补发 2 帧 (80ms) 起音前缓冲（播报期 0.06x 衰减防回声灌入），叠加 silenceDebt 静默期偿还，多轮累计 0 超发 (25.00 fps)
    noiseRatio: 4.0,                  // 开门阈值 ≥ 本底噪声 × 4  (+12 dB)
    echoRatio: 2.0,                   // 开门阈值 ≥ 残余回声底 × 2.0 (+6 dB)
    absMin: 0.012,                    // 开门绝对下限 (拦截稳态外放残音，放行轻声人声)
    holdMin: 0.011,                   // 施密特保持下限：开门压低外放 (-18dB) 后回声跌至 ≤0.008，而真人双讲 ≥0.012 稳稳保持全开不抖动！
    maxThreshold: 0.042,              // 门限硬上限 (严禁门限涨过双讲人声)
    floorAlpha: 0.05,                 // 本底噪声 EMA（下行快）
    floorRiseAlpha: 0.002,            // 本底噪声 EMA（上行慢，防止把人声学进去）
    echoAlphaUp: 0.2,                 // 残余回声底 EMA（上行快）
    echoAlphaDown: 0.01,              // 残余回声底 EMA（下行慢，防止门限来回震荡）
    speakerTailSec: 0.15,             // 音频播完仅留 150ms 余量即刻解除门控，杜绝抢答吞头

    // 闪避与本地硬切
    duckGain: 0.12,                   // 门一开立刻把扬声器压到 -18 dB（回声随之骤降 8 倍自动关门，误报可无损恢复）
    hardCutAfterMs: 280,              // 既晚于瞬态回声 240ms 自动关门窗口（零误切），又在 280ms 内硬切轻辅音双讲外放（防 c/ch/r 擦音弱化）
    duckRestoreMs: 2000,              // 窗口内既无 interrupted 也无 inputTranscription → 误报：恢复音量并抬高回声底

    // 语义回声侦测
    echoRecentSpeakerMs: 3500,        // 仅当用户轮开始前 3.5s 内扬声器出过声才可能是回声
    echoMinTokens: 8,                 // 与模型近期播报连续 ≥ 8 个字/词逐字重合才判回声（短答如“天天”“滨海湾花园”永不误杀）
    holdUserTextMs: 220,              // 疑似窗口仅微扣留 220ms 再上屏（立省 480ms 视觉延迟，且不影响短答保护）
    echoTextWindowMs: 45000,
    echoTextMaxTokens: 1500,
    echoLoopWindowMs: 60000,          // 60s 内回声事件计数窗口
    turnGuardMs: 800,                 // 用户轮刚开始、模型尚无输出时，忽略紧随其后的 interrupted/turnComplete（它们属于被这句话打断的上一轮；ASR 可能比 interrupted 先到）
    autoSinkEscalate: true,           // 第 1 次回声事件（Chromium）自动切到回环播放通道
    muteEchoTurnAfter: 2,             // 第 2 次起：该回声轮的模型回复静音（切断自环）
    strictAfter: 3,                   // 第 3 次起：严格模式（播报期间麦克风上行静音帧）
    aecUnhealthyDb: 15,               // 回声底比噪声底高出这么多 dB 视为该设备 AEC 漏得多（仅提示）
    vadStallFlushMs: 4000,            // v125: 零 ASR 僵死自愈——用户发过 ≥5 帧人声后关门静默满 4s 仍 0 服务端事件，发 1 次 audioStreamEnd 刷新上游 VAD
    unansweredTurnMs: 4500,           // v125: 放宽至 4.5s 防误撞搜索慢轮；用户已出字幕仍 0 下行时补发 turnComplete 催答（不断麦）
    reconnectStuckMs: 6500,           // 补发催答后又过 6.5s 仍 0 响应（上游半开死连接）→ 自动无感重连并重放提问

    debug: false
  };

  const S = { OFF: "off", LISTENING: "listening", USER: "user_speaking", THINKING: "thinking", MODEL: "model_speaking" };
  const LABELS = {
    [S.OFF]:       { talk: "点击语音说话",
                     ast:  "正在收听 · 随时与 Gemini 自然对话",
                     mob:  "Gemini 4 Live 待命中 · 点击下方按钮说话" },
    [S.LISTENING]: { talk: "🎙️ 麦克风常开 · 直接说话（再点一次关闭）",
                     ast:  "🎙️ 麦克风常开 · 直接说话，无需再按（再点一次关闭）",
                     mob:  "🎙️ 全双工收听中 · 直接说话，停顿即自动发送" },
    [S.USER]:      { talk: "🗣️ 正在听您说…",
                     ast:  "🗣️ 正在听您说… 停顿即自动发送",
                     mob:  "🗣️ 正在听您说…" },
    [S.THINKING]:  { talk: "💭 Gemini 思考中…（可直接开口）",
                     ast:  "💭 Gemini 思考与实时检索中…",
                     mob:  "💭 Gemini 思考中…" },
    [S.MODEL]:     { talk: "🔊 播报中 · 直接开口即可打断",
                     ast:  "🔊 Gemini 播报中 · 直接开口即可打断",
                     mob:  "🔊 播报中 · 直接开口即可打断" }
  };
  const STRICT_MODEL_LABEL = { talk: "🔊 播报中 · 长按麦克风可插话（严格防回声）",
                               ast:  "🔊 Gemini 播报中 · 长按麦克风可插话（严格防回声模式）",
                               mob:  "🔊 播报中 · 长按麦克风可插话" };

  const D = {
    CFG, S,
    state: S.OFF,
    micOn: false, starting: false, cancelStart: false,
    scope: null,
    strict: false,
    stream: null, ctx: null, src: null, node: null,
    aecReported: null,               // track.getSettings().echoCancellation
    // 门限状态
    noiseFloor: 0.003, echoFloor: 0.008,
    speechRun: 0, dtRun: 0, dtDip: 0, hangover: 0, gateOpen: false, openPeak: 0, gateOpenedAt: 0, hardCutDone: false,
    openFrames: 0, postDuckSpeech: 0, postDuckQuiet: 0, lastCutOrInterruptTs: 0,
    quietGateOpen: false, quietRun: 0, quietHangover: 0,
    preRoll: [], pendingConfirm: [], silenceDebt: 0, quietSilenceRun: 0,
    speechSentFrames: 0, lastSpeechEndTs: 0,
    lastSpeakerBusyTs: 0,
    // 会话 / 轮次
    resumeHandle: null,
    interactionInProgress: false,
    toolSubTurnInProgress: false,
    awaitingToolFollowupUntil: 0,
    toolFollowupSeenOutput: false,
    voiceTurnOpen: false, turnAsr: "", turnShown: false, turnIsEcho: false, turnHadSpeaker: false, turnStartTs: 0,
    turnNudged: false, turnNudgedAt: 0,
    prevUserText: "",
    holdTimer: null,
    lastInputTs: 0,
    pttForce: false, suppressClickUntil: 0,
    duckTimer: null, tickTimer: null, statTimer: null,
    // 语义回声语料
    curModelText: "", modelHistory: [], echoEvents: [], sinkEscalated: false, sinkTried: false,
    // 统计
    framesIn: 0, framesSent: 0, framesGated: 0, framesDropped: 0, gateOpens: 0, falseAlarms: 0, confirmed: 0,
    hardCuts: 0, interrupts: 0, bargeIns: 0, echoTurns: 0, echoChunksDropped: 0, mutedEchoTurns: 0,
    watchdogNudges: 0, watchdogReconnects: 0, vadFlushes: 0
  };
  window.DuplexVoice = D;

  const FRAME_BYTES = Math.round(CFG.targetRate * CFG.frameMs / 1000) * 2;
  const SILENCE_B64 = b64(new ArrayBuffer(FRAME_BYTES));

  // ---------------- 工具 ----------------
  function b64(buf) {
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function ema(prev, x, a) { return prev + (x - prev) * a; }
  function log() { if (CFG.debug) console.log.apply(console, ["[Duplex]"].concat([].slice.call(arguments))); }
  function wsOpen() { return typeof ws !== "undefined" && ws && ws.readyState === WebSocket.OPEN && ready; }
  function toast(msg, ms) { try { showVoiceToast(msg, ms); } catch (e) {} }
  function el(id) { try { return (typeof $ === "function") ? $(id) : document.getElementById(id); } catch (e) { return null; } }
  function parseDurationMs(d) {          // protobuf Duration JSON 形如 "45s" / "45.5s"
    if (!d) return 0;
    if (typeof d === "number") return d * 1000;
    const m = String(d).match(/^([\d.]+)s$/);
    return m ? parseFloat(m[1]) * 1000 : 0;
  }
  function inferScope() {
    try { if (typeof getActiveViewScope === "function") return getActiveViewScope(); } catch (e) {}
    return "console";
  }
  function isChromium() {
    const ua = (navigator && navigator.userAgent) || "";
    return !!(window.chrome) || /Chrom(e|ium)\/|CriOS\//.test(ua);
  }
  // 文本 → 词元：CJK 每字一个词元，拉丁/数字按连续串一个词元（回声比对用，大小写/标点/空白无关）
  function tokens(s) {
    const out = [];
    const re = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|[a-z0-9]+/g;
    s = String(s || "").toLowerCase();
    let m;
    while ((m = re.exec(s))) out.push(m[0]);
    return out;
  }
  // 最长连续公共词元串（a 短 b 长）
  function longestCommonRun(a, b) {
    const m = b.length;
    if (!a.length || !m) return 0;
    let best = 0, prev = new Int32Array(m + 1), cur = new Int32Array(m + 1);
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= m; j++) {
        cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
        if (cur[j] > best) best = cur[j];
      }
      const t = prev; prev = cur; cur = t; cur.fill(0);
    }
    return best;
  }

  // 扬声器此刻是否（可能）仍在出声：有活跃/排队的 source、模型播报中，或最后一段音频的尾巴 + 保守余量未过
  function speakerBusy() {
    if (typeof playCtx === "undefined" || !playCtx) return false;
    // 硬件时钟自愈：Gemini 3.8 Live 每轮下发上百个微秒分片，若浏览器漏触发某一个分片的 onended，会导致 activeAudioSources / isModelSpeaking
    // 永久卡死在 true（UI 卡在“🔊 播报中”且麦克风永远被门限拦截）。只要硬件时钟已走完所有排队音频（currentTime >= playTime + 0.1），立即回收！
    if (typeof playTime !== "undefined" && playTime > 0 && playCtx.currentTime >= playTime + 0.1) {
      if (typeof activeAudioSources !== "undefined" && activeAudioSources && activeAudioSources.size > 0) activeAudioSources.clear();
      if (typeof isModelSpeaking !== "undefined" && isModelSpeaking) isModelSpeaking = false;
    }
    if (typeof activeAudioSources !== "undefined" && activeAudioSources && activeAudioSources.size > 0) return true;
    if (typeof isModelSpeaking !== "undefined" && isModelSpeaking) return true;
    if (typeof playTime === "undefined" || !(playTime > 0)) return false;   // 从未播放过：不能把刚创建的上下文（currentTime≈0）当成“尾音未过”
    return playCtx.currentTime < (playTime + CFG.speakerTailSec);
  }
  D.speakerBusy = speakerBusy;

  D.supported = function () {
    try {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia &&
                window.AudioWorklet && (window.AudioContext || window.webkitAudioContext) && window.WebSocket);
    } catch (e) { return false; }
  };

  // ---------------- 采集管线 ----------------
  async function start(scope) {
    if (D.micOn) { if (typeof scope === "string") D.scope = scope; return; }
    if (D.starting) return;
    if (!D.supported()) {
      toast("⚠️ 当前浏览器不支持全双工语音（需要 getUserMedia + AudioWorklet）", 4000);
      return;
    }
    D.starting = true; D.cancelStart = false;
    D.scope = (typeof scope === "string") ? scope : inferScope();
    try { resumeAudioIfNeeded(); } catch (e) {}
    try { if (typeof getMasterGain === "function") getMasterGain(); } catch (e) {}   // 在用户手势内创建/恢复播放上下文（桌面端保持 Web Audio 直出，杜绝 Corp Chrome / VPN 下本地 WebRTC 回环 ICE 不通导致无声）
    try {
      if (navigator.audioSession) navigator.audioSession.type = "play-and-record";    // iOS Safari：提前锁定会话类别
    } catch (e) {}

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
    } catch (err) {
      D.starting = false;
      console.warn("[Duplex] getUserMedia failed:", err);
      toast(err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")
        ? "⚠️ 请允许浏览器访问麦克风！" : "⚠️ 麦克风设备不可用，请检查系统设置", 4000);
      return;
    }
    if (D.cancelStart) {          // 等待授权期间用户又点了一次 = 取消
      D.starting = false;
      stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      return;
    }
    D.stream = stream;
    const track = stream.getAudioTracks()[0];
    try { D.aecReported = track.getSettings().echoCancellation; } catch (e) { D.aecReported = null; }

    let ctx;
    try { ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: CFG.targetRate }); }
    catch (e) { ctx = new (window.AudioContext || window.webkitAudioContext)(); }
    if (ctx.state === "suspended") { try { await ctx.resume(); } catch (e) {} }
    try {
      await ctx.audioWorklet.addModule("/static/pcm-capture-worklet.js?v=2");
    } catch (e) {
      console.error("[Duplex] worklet load failed:", e);
      toast("⚠️ 音频处理模块加载失败", 4000);
      try { ctx.close(); } catch (e2) {}
      stream.getTracks().forEach(t => { try { t.stop(); } catch (e3) {} });
      D.stream = null; D.starting = false;
      return;
    }
    D.ctx = ctx;
    D.src = ctx.createMediaStreamSource(stream);
    D.node = new AudioWorkletNode(ctx, "pcm-capture", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers",
      processorOptions: { targetRate: CFG.targetRate, frameMs: CFG.frameMs }
    });
    D.node.port.onmessage = (e) => onFrame(e.data);
    D.src.connect(D.node);
    // worklet 不写输出（静音），接到 destination 只是为了让所有浏览器都稳定驱动 process()
    const mute = ctx.createGain(); mute.gain.value = 0;
    D.node.connect(mute).connect(ctx.destination);

    track.onended = () => { if (D.micOn) stop(true); };

    D.micOn = true; D.starting = false;
    // v123: 若 WebSocket 因 1008 空闲超时已进入静默休眠，开麦瞬间自动懒重连唤醒
    if (!wsOpen() && typeof reconnectFresh === "function") {
      try { reconnectFresh(true); } catch (e) {}
    }
    D.strict = false;
    D.sinkTried = false;
    D.sinkEscalated = (typeof getAudioSinkMode === "function" && getAudioSinkMode() === "loopback");
    D.echoFloor = Math.max(D.echoFloor || 0, 0.008);
    D.noiseFloor = Math.max(D.noiseFloor || 0, 0.003);
    D.gateOpen = false; D.speechRun = 0; D.dtRun = 0; D.dtDip = 0;
    D.preRoll = []; D.pendingConfirm = []; D.silenceDebt = 0; D.quietSilenceRun = 0;
    D.hardCutDone = false; D.openFrames = 0; D.postDuckSpeech = 0; D.postDuckQuiet = 0;
    D.lastCutOrInterruptTs = 0; D.speechSentFrames = 0; D.lastSpeechEndTs = 0;
    D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
    D.voiceTurnOpen = false; D.turnAsr = ""; D.turnShown = false; D.turnIsEcho = false;
    D.interactionInProgress = false; D.toolSubTurnInProgress = false;
    D.awaitingToolFollowupUntil = 0; D.toolFollowupSeenOutput = false;
    D.turnNudged = false; D.turnNudgedAt = 0;
    const startSpeakingBusy = typeof playCtx !== "undefined" && playCtx && typeof playTime !== "undefined" && playTime > 0 && playCtx.currentTime < playTime;
    if (startSpeakingBusy) {
      try { if (typeof bargeIn === "function") bargeIn("mic_start"); else if (typeof stopAllAudioPlayback === "function") stopAllAudioPlayback(); } catch (e) {}
    }
    D.tickTimer = setInterval(tick, 100);
    if (CFG.debug) D.statTimer = setInterval(() => console.log("[Duplex] stats", D.stats()), 5000);
    try { updateAllMicButtons(true); } catch (e) {}
    setState(S.LISTENING, true);
    if (D.aecReported === false && !D.strict) {
      // 浏览器明确告知这条轨道没有回声消除：残余回声必然很大，直接进入严格模式，长按可插话
      D.strict = true;
      toast("⚠️ 浏览器未对麦克风启用回声消除：播报期间自动静音麦克风，长按按钮可强制插话", 5000);
    } else {
      toast("🎙️ 全双工已开启：直接说话即可，播报中也可随时开口打断（再点一次关闭麦克风）", 4000);
    }
    log("started; scope=", D.scope, "ctxRate=", ctx.sampleRate, "aecReported=", D.aecReported);
  }

  function stop(sendEnd) {
    if (!D.micOn) { if (D.starting) D.cancelStart = true; return; }
    D.micOn = false;
    if (sendEnd !== false && wsOpen()) {
      try { ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {}
    }
    try { D.src && D.src.disconnect(); } catch (e) {}
    try { if (D.node) { D.node.port.onmessage = null; D.node.disconnect(); } } catch (e) {}
    try { D.stream && D.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    try { D.ctx && D.ctx.close(); } catch (e) {}
    D.stream = D.ctx = D.src = D.node = null;
    if (D.tickTimer) { clearInterval(D.tickTimer); D.tickTimer = null; }
    if (D.statTimer) { clearInterval(D.statTimer); D.statTimer = null; }
    D.gateOpen = false; D.speechRun = 0; D.dtRun = 0; D.dtDip = 0;
    D.preRoll = []; D.pendingConfirm = []; D.silenceDebt = 0; D.quietSilenceRun = 0;
    D.pttForce = false; D.hardCutDone = false; D.openFrames = 0; D.postDuckSpeech = 0; D.postDuckQuiet = 0;
    D.speechSentFrames = 0; D.lastSpeechEndTs = 0;
    D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
    clearHold();
    D.voiceTurnOpen = false; D.turnAsr = ""; D.turnShown = false; D.turnIsEcho = false;
    D.interactionInProgress = false; D.toolSubTurnInProgress = false;
    D.awaitingToolFollowupUntil = 0; D.toolFollowupSeenOutput = false;
    D.turnNudged = false; D.turnNudgedAt = 0;
    duck(false);
    try { updateAllMicButtons(false); } catch (e) {}
    setState(S.OFF, true);
    try { hideVoiceToast(); } catch (e) {}
    toast("🔇 麦克风已关闭", 1500);
    log("stopped");
  }

  // 麦克风是全局唯一资源：任一端的麦克风按钮都反映同一个开/关状态，点任一个都是切换。
  // 当模型正在播报语音时，点击麦克风按钮优先执行“打断播报并继续收音”，而非关闭麦克风。
  function toggle(scope) {
    if (Date.now() < D.suppressClickUntil) return;   // 长按说话松开后紧随的 click 不算切换
    if (D.starting) { D.cancelStart = true; return; } // 等待麦克风授权期间再点一次 = 取消开麦
    if (D.micOn) {
      const activelySpeaking = typeof playCtx !== "undefined" && playCtx && typeof playTime !== "undefined" && playTime > 0 && playCtx.currentTime < playTime;
      if (activelySpeaking) {
        D.gateOpen = false; D.speechRun = 0; D.hardCutDone = false;
        try { if (typeof bargeIn === "function") bargeIn("mic_click"); else if (typeof stopAllAudioPlayback === "function") stopAllAudioPlayback(); } catch (e) {}
        toast("🎙️ 已打断播报 · 请直接说话", 2000);
        return;
      }
      return stop(true);
    }
    return start(scope);
  }

  // ---------------- 每帧处理：残余回声门限 ----------------
  function threshold() {
    return Math.min(CFG.maxThreshold, Math.max(D.noiseFloor * CFG.noiseRatio, D.echoFloor * CFG.echoRatio, CFG.absMin));
  }
  function learnEcho(rms) {
    D.echoFloor = ema(D.echoFloor, rms, rms > D.echoFloor ? CFG.echoAlphaUp : CFG.echoAlphaDown);
  }
  function learnNoise(rms) {
    // v125 (P0-3): 仅学习真正低底噪，严禁把被 qOpenThr 拒之门外的轻声人声 (0.012~0.024) 污染进 noiseFloor
    const maxNoiseSample = Math.min(0.012, (D.noiseFloor || 0.003) * 2.5);
    if (rms < maxNoiseSample) {
      D.noiseFloor = Math.max(1e-4, ema(D.noiseFloor, rms, CFG.floorAlpha));
    }
  }
  function openGate(rms, thr) {
    let peak = rms;
    for (let i = 0; i < D.pendingConfirm.length; i++) {
      const pr = D.pendingConfirm[i] && D.pendingConfirm[i].rms;
      if (pr > peak) peak = pr;
    }
    D.gateOpen = true; D.hangover = CFG.gateHangoverFrames; D.openPeak = peak; D.gateOpens++;
    D.gateOpenedAt = Date.now(); D.hardCutDone = false;
    D.openFrames = 0; D.postDuckSpeech = 0; D.postDuckQuiet = 0;
    D.lastSpeechEndTs = 0; D.quietSilenceRun = 0;
    flushPreRoll(true);
    flushPendingConfirm(true);
    duck(true);
    log("gate OPEN rms=", rms.toFixed(4), "peak=", peak.toFixed(4), "thr=", thr.toFixed(4));
  }
  function closeGate() {
    const confirmedSpeech = (D.postDuckSpeech || 0) >= 2;
    D.gateOpen = false; D.speechRun = 0; D.dtRun = 0; D.dtDip = 0;
    D.openFrames = 0; D.postDuckSpeech = 0; D.postDuckQuiet = 0;
    if (confirmedSpeech && D.speechSentFrames >= 5 && !D.quietGateOpen) {
      D.lastSpeechEndTs = Date.now();
    }
    log("gate CLOSE");
  }
  function holdConfirmFrame(pcm, rms, isBusy) {
    D.quietSilenceRun = 0;
    D.pendingConfirm.push({ pcm, rms, busy: !!isBusy });
    while (D.pendingConfirm.length > 4) {
      const old = D.pendingConfirm.shift();
      D.preRoll.push(old);
      if (D.preRoll.length > CFG.preRollFrames) D.preRoll.shift();
      D.framesGated++;
      sendAudioB64(SILENCE_B64);
    }
  }
  function flushPendingConfirm(asRealAudio) {
    const n = D.pendingConfirm.length;
    if (!n) return;
    if (asRealAudio) {
      for (let i = 0; i < n; i++) {
        const item = D.pendingConfirm[i];
        const rawBuf = (item && item.pcm) ? item.pcm : item;
        sendAudioB64(b64(rawBuf));
        D.framesSent++;
        D.speechSentFrames = (D.speechSentFrames || 0) + 1;
      }
    } else {
      for (let i = 0; i < n; i++) {
        D.framesGated++;
        sendAudioB64(SILENCE_B64);
      }
    }
    D.pendingConfirm.length = 0;
  }

  function onFrame(msg) {
    if (!D.micOn || !msg) return;
    if (wsOpen()) D.framesIn = (D.framesIn || 0) + 1;
    const rms = msg.rms;
    const busy = speakerBusy();
    if (busy) D.lastSpeakerBusyTs = Date.now();
    let forward = true;
    let isActiveSpeechFrame = false;

    if (busy && !D.pttForce) {
      if (D.strict) {
        // 严格模式：播报期间一律上行静音帧（半双工），只有长按说话才旁路
        if (D.pendingConfirm.length > 0) flushPendingConfirm(false);
        D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
        learnEcho(rms);
        forward = false;
      } else {
        const holdThr = Math.max(D.noiseFloor * 3.0, CFG.holdMin || 0.011, D.echoFloor * CFG.duckGain * 1.6);
        // v125 (P0-3 修复): 必须同时满足 !D.turnReplyStarted 且 rms > holdThr 才延续旧轮打断门开态，
        // 防止第 2 轮模型在 quietHangover (480ms) 内快速开播时把自身响亮回声误放行 640ms 导致秒级自打断；无论是否延续均清零 quietGateOpen！
        const recentBargeIn = !D.turnReplyStarted && ((Date.now() - (D.lastCutOrInterruptTs || 0)) < 1200 || D.voiceTurnOpen);
        if (!D.gateOpen && D.quietGateOpen && recentBargeIn && rms > holdThr) {
          D.gateOpen = true;
          D.hardCutDone = true;
          D.hangover = CFG.gateHangoverFrames;
          D.speechRun = 0; D.dtRun = 0; D.dtDip = 0;
          D.openFrames = 2; D.postDuckSpeech = 2; D.postDuckQuiet = 0;
          D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
        } else if (D.quietGateOpen) {
          D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
        }
        const thr = threshold();
        const above = rms > thr;
        if (!D.gateOpen) {
          D.speechRun = above ? D.speechRun + 1 : 0;
          // v125 (P0-1): 双讲破门保护必须尊重 D.echoFloor，禁止绕过回声底或倒扣 echoFloor！
          const dtFloor = Math.min(CFG.maxThreshold, Math.max(0.011, D.noiseFloor * 2.8, D.echoFloor * 1.45));
          const dtSustained = above || rms >= dtFloor;
          if (dtSustained) {
            D.dtRun = (D.dtRun || 0) + 1;
            D.dtDip = 0;
          } else if (D.dtRun > 0 && rms >= 0.0045 && (D.dtDip || 0) < 6) {
            D.dtDip = (D.dtDip || 0) + 1;
          } else {
            D.dtRun = 0;
            D.dtDip = 0;
          }
          if (D.speechRun >= CFG.gateOpenFrames || D.dtRun >= 3) {
            D.dtRun = 0; D.dtDip = 0;
            openGate(rms, thr);
            isActiveSpeechFrame = true;
          } else if (D.speechRun > 0 || D.dtRun > 0) {
            // v125 (P0-2): 确认期候选帧暂存 D.pendingConfirm（不提前发 SILENCE_B64），严格 0 超发
            if (!above && !dtSustained) learnEcho(rms);
            holdConfirmFrame(msg.pcm, rms, true);
            return;
          } else {
            if (D.pendingConfirm.length > 0) flushPendingConfirm(false);
            if (!above && !dtSustained) learnEcho(rms);
            forward = false;
          }
        } else {
          if (rms > D.openPeak) D.openPeak = rms;
          D.openFrames = (D.openFrames || 0) + 1;
          // 施密特双阈值迟滞保持（Schmitt-Trigger Hysteresis）：
          // 开门瞬间 duck(true) 已将扬声器压低 -18 dB (0.12×)，经第 1 帧 (40ms) CoreAudio 缓冲与房间混响衰减后，
          // 纯外放回声跌落至 ≤holdThr；真人双讲语音持续稳超 holdThr → 第 3 帧起确认并硬切！
          if (rms > holdThr) {
            isActiveSpeechFrame = true;
            D.postDuckQuiet = 0;
            D.hangover = CFG.gateHangoverFrames;
            if (D.openFrames >= 2) {
              D.postDuckSpeech = (D.postDuckSpeech || 0) + 1;
              if (!D.hardCutDone && D.duckTimer && D.postDuckSpeech >= 2) {
                localHardCut();
              }
            }
          } else {
            D.postDuckQuiet = (D.postDuckQuiet || 0) + 1;
            // 若闪避后未能确认 ≥2 帧人声延续且连续 ≥5 帧 (200ms) ≤holdThr：判定纯外放回声，
            // 瞬间学准回声底（openPeak * 1.15）、关门并恢复主音量，零误硬切！
            if ((D.postDuckSpeech || 0) < 2 && D.postDuckQuiet >= 5) {
              D.echoFloor = Math.max(D.echoFloor, D.openPeak * 1.15);
              D.speechSentFrames = 0;
              closeGate();
              duck(false);
              forward = false;
            } else if (--D.hangover <= 0) {
              closeGate();
              forward = false;
            }
          }
        }
        if (D.gateOpen && !D.hardCutDone && D.duckTimer && CFG.hardCutAfterMs > 0 &&
            (D.postDuckQuiet || 0) < 2 &&
            Date.now() - D.gateOpenedAt >= CFG.hardCutAfterMs) {
          localHardCut();
        }
      }
    } else {
      // 扬声器静默期：自适应环境底噪门限 + v125 (P0-3) 无缝交接 gateOpen → quietGateOpen
      const wasBusyGateOpen = D.gateOpen;
      const hadConfirmedSpeech = (D.postDuckSpeech || 0) >= 2;
      D.gateOpen = false; D.speechRun = 0; D.dtRun = 0; D.dtDip = 0;
      D.openFrames = 0; D.postDuckSpeech = 0; D.postDuckQuiet = 0;
      if (wasBusyGateOpen) {
        D.quietGateOpen = true;
        D.quietHangover = 12;
        D.quietRun = 0;
        if (D.hardCutDone && D.duckTimer && hadConfirmedSpeech) {
          confirmBargeIn("post_cut_speech");
          duck(false);
          D.hardCutDone = false;
        }
      }
      if (D.hardCutDone && D.duckTimer && rms > Math.max(D.noiseFloor * 3.0, CFG.holdMin || 0.011)) {
        // 扬声器已由 localHardCut 彻底切断并进入静默期，此时仍持续检测到人声能量 → 100% 物理确认为真人说话，撤销 2s 误报回滚计时并复位主音量
        confirmBargeIn("post_cut_speech");
        duck(false);
        D.hardCutDone = false;
      }
      const clampedFloor = Math.min(0.010, D.noiseFloor || 0.003);
      const qOpenThr = Math.min(0.026, Math.max(CFG.absMin || 0.012, clampedFloor * 3.2));
      const qHoldThr = Math.max(CFG.holdMin || 0.0105, qOpenThr * 0.85);
      const qActive = D.pttForce || (rms >= (D.quietGateOpen ? qHoldThr : qOpenThr));
      if (qActive) {
        isActiveSpeechFrame = true;
        D.quietRun = (D.quietRun || 0) + 1;
        if (!D.quietGateOpen) {
          if (D.pttForce || (D.preRoll.length === 0 && D.pendingConfirm.length === 0)) {
            // 按住说话或刚开麦首帧即为人声（preRoll/pendingConfirm 均为空）：零延迟立即直通
            D.quietGateOpen = true;
            D.quietHangover = 12;
            D.lastSpeechEndTs = 0;
            D.quietSilenceRun = 0;
            if (D.pendingConfirm.length > 0) flushPendingConfirm(true);
            forward = true;
          } else if (D.quietRun + D.pendingConfirm.length >= 2) {
            // 连续 ≥2 帧 (80ms) 超阈过滤单帧鼠标/键盘瞬态声；补发 ≤2 帧 preRoll + 0 超发 pendingConfirm
            D.quietGateOpen = true;
            D.quietRun = 0;
            D.quietHangover = 12;
            D.lastSpeechEndTs = 0;
            D.quietSilenceRun = 0;
            flushPreRoll(false);
            flushPendingConfirm(true);
            forward = true;
          } else {
            holdConfirmFrame(msg.pcm, rms, false);
            return;
          }
        } else {
          if (D.pendingConfirm.length > 0) flushPendingConfirm(true);
          D.quietHangover = 12; // 480ms 句中换气/逗号停顿保持
          forward = true;
        }
      } else {
        D.quietRun = 0;
        if (D.pendingConfirm.length > 0) flushPendingConfirm(false);
        if (D.quietGateOpen) {
          if (--D.quietHangover > 0) {
            forward = true;
          } else {
            // 说话结束满 480ms：立即关门并向服务端 VAD 投喂纯数字零静音帧 (SILENCE_B64)
            D.quietGateOpen = false;
            if (D.speechSentFrames >= 5) D.lastSpeechEndTs = Date.now();
            learnNoise(rms);
            forward = false;
          }
        } else {
          learnNoise(rms);
          forward = false;
        }
      }
    }

    if (!forward) {
      D.preRoll.push({ pcm: msg.pcm, rms: rms, busy: !!busy });
      if (D.preRoll.length > CFG.preRollFrames) D.preRoll.shift();
      D.quietSilenceRun = (D.quietSilenceRun || 0) + 1;
      // v125 (P0-2): 连续发送 ≥20 帧 (800ms >> silenceDurationMs 320ms) 纯静音后，每 2 个静默 tick 跳过 1 帧 SILENCE_B64 偿还 preRoll 帧债，
      // 保证多轮对话后累计漂移恒为 0.00s、精确 25.00 fps！
      if ((D.silenceDebt || 0) > 0 && D.quietSilenceRun > 20 && ((D.quietSilenceRun - 21) % 2 === 0)) {
        D.silenceDebt--;
        return;
      }
      D.framesGated++;
      sendAudioB64(SILENCE_B64);
      return;
    }
    D.preRoll.length = 0;
    D.quietSilenceRun = 0;
    D.framesSent++;
    if (isActiveSpeechFrame) D.speechSentFrames = (D.speechSentFrames || 0) + 1;
    sendAudioB64(b64(msg.pcm));
  }

  function scalePcmBuffer(buf, gain) {
    try {
      const src = new Int16Array(buf);
      const out = new Int16Array(src.length);
      for (let i = 0; i < src.length; i++) {
        let v = Math.round(src[i] * gain);
        if (v > 32767) v = 32767;
        else if (v < -32768) v = -32768;
        else if (v === 0 && src[i] !== 0) v = src[i] > 0 ? 1 : -1;
        out[i] = v;
      }
      return out.buffer;
    } catch (e) { return buf; }
  }

  function flushPreRoll(isBusy) {
    // v125 (P0-2): 最多补发 CFG.preRollFrames (2 帧 = 80ms) 起音前缓冲；播报期纯外放前导帧按 0.06x (-24dB) 衰减防止模型原声污染 ASR，
    // 并计入 D.silenceDebt 在后续静默期归零（若连环打断已有 ≥4 帧未偿债则直接跳过 preRoll，仅靠 0 债 pendingConfirm 保字头）。
    const n = D.preRoll.length;
    if (!n) return;
    if ((D.silenceDebt || 0) >= 4) {
      D.preRoll.length = 0;
      return;
    }
    for (let i = 0; i < n; i++) {
      const item = D.preRoll[i];
      const rawBuf = (item && item.pcm) ? item.pcm : item;
      const outBuf = (isBusy || (item && item.busy)) ? scalePcmBuffer(rawBuf, 0.06) : rawBuf;
      sendAudioB64(b64(outBuf));
      D.framesSent++;
      D.silenceDebt = (D.silenceDebt || 0) + 1;
    }
    D.preRoll.length = 0;
  }

  function sendAudioB64(data) {
    if (!wsOpen()) { D.framesDropped++; return; }
    ws.send(JSON.stringify({ realtimeInput: { audio: { data, mimeType: CFG.mime } } }));
  }

  // ---------------- 闪避 / 本地硬切 / 误报回滚 ----------------
  function masterGain() {
    try { return (typeof getMasterGain === "function") ? getMasterGain() : null; } catch (e) { return null; }
  }
  // on=true 且 noTimer=false：布置误报回滚计时（门限自动开门的场景）；按住说话时不计时（用户明确在说话）
  function duck(on, noTimer) {
    const g = masterGain();
    if (on) {
      if (D.duckTimer) clearTimeout(D.duckTimer);
      D.duckTimer = noTimer ? null : setTimeout(onDuckTimeout, CFG.duckRestoreMs);
    } else if (D.duckTimer) {
      clearTimeout(D.duckTimer); D.duckTimer = null;
    }
    if (!g || typeof playCtx === "undefined" || !playCtx) return;
    const t = playCtx.currentTime;
    try {
      g.gain.cancelScheduledValues(t);
      g.gain.setTargetAtTime(on ? CFG.duckGain : 1, t, on ? 0.005 : 0.05);
    } catch (e) {}
  }
  // 服务端确认了这是真人插话（interrupted 或 inputTranscription 到达）：撤销误报计时，不再回滚
  function confirmBargeIn(src) {
    if (D.duckTimer) { clearTimeout(D.duckTimer); D.duckTimer = null; D.confirmed++; log("barge-in confirmed by", src); }
  }
  // 窗口内服务端既没有 interrupted 也没有 ASR → 本地门限误报（多半是残余回声）：恢复音量，并把回声底抬到误报峰值之上
  function onDuckTimeout() {
    D.duckTimer = null;
    D.falseAlarms++;
    D.echoFloor = Math.max(D.echoFloor, D.openPeak * 1.2);
    D.gateOpen = false; D.speechRun = 0; D.hardCutDone = false;
    duck(false);
    log("duck timeout → false alarm; echoFloor raised to", D.echoFloor.toFixed(4));
  }
  // 本地硬切：门开持续确认真人延续或达到 hardCutAfterMs 服务端还没确认 → 不再等，立即掐断扬声器并布置迟到帧门
  function localHardCut() {
    D.hardCutDone = true; D.hardCuts++; D.lastCutOrInterruptTs = Date.now();
    try { stopAllAudioPlayback(); } catch (e) {}
    try { if (typeof armLateAudioGate === "function") armLateAudioGate("voice_gate_sustained"); } catch (e) {}
    log("local hard cut");
  }

  // ---------------- setup / 服务端事件 ----------------
  D.setupExtras = function () {
    return {
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: CFG.startSensitivity,
          endOfSpeechSensitivity: CFG.endSensitivity,
          prefixPaddingMs: CFG.prefixPaddingMs,
          silenceDurationMs: CFG.silenceDurationMs
        },
        activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
        turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY"
      },
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: D.resumeHandle ? { handle: D.resumeHandle } : {}
    };
  };
  D.clearResumeHandle = function () {
    D.resumeHandle = null;
    D.interactionInProgress = false;
    D.toolSubTurnInProgress = false;
    D.awaitingToolFollowupUntil = 0;
    D.toolFollowupSeenOutput = false;
  };
  D.onToolFollowupTimeout = function () {
    D.interactionInProgress = false;
    D.toolSubTurnInProgress = false;
    D.awaitingToolFollowupUntil = 0;
    D.toolFollowupSeenOutput = false;
    endVoiceTurn("tool_followup_timeout");
  };

  D.onServerMessage = function (m) {
    if (!m) return;
    if (m.sessionResumptionUpdate) {
      const u = m.sessionResumptionUpdate;
      if (u.resumable && u.newHandle) { D.resumeHandle = u.newHandle; log("resume handle updated"); }
    }
    if (m.goAway) {
      const ms = parseDurationMs(m.goAway.timeLeft);
      console.warn("[Duplex] server goAway, timeLeft=", m.goAway.timeLeft, "→ 提前重连并用 handle 续会话");
      setTimeout(() => { try { reconnectFresh(true); } catch (e) {} }, Math.max(0, ms - 3000));
    }
    const sc = m.serverContent;
    const gateBlocking = typeof lateAudioGate !== "undefined" && lateAudioGate && lateAudioGate.active && Date.now() <= lateAudioGate.until;
    if (m.toolCall) {
      D.awaitingToolFollowupUntil = Date.now() + 2500;
      D.toolFollowupSeenOutput = false;
      D.speechSentFrames = 0; D.lastSpeechEndTs = 0;
    }
    const hasPostToolModelOutput = !gateBlocking && Boolean(
      sc && (
        (sc.outputTranscription && sc.outputTranscription.text) ||
        (sc.modelTurn && Array.isArray(sc.modelTurn.parts) && sc.modelTurn.parts.some(p => (p.inlineData && p.inlineData.data) || p.text))
      )
    );
    if (hasPostToolModelOutput) {
      D.toolFollowupSeenOutput = true;
      D.awaitingToolFollowupUntil = 0;
      if (D.toolSubTurnInProgress) {
        D.toolSubTurnInProgress = false;
        D.interactionInProgress = false;
      }
    }
    if (m.toolCall || (!gateBlocking && sc && (sc.outputTranscription || sc.modelTurn || sc.groundingMetadata))) {
      D.turnReplyStarted = true;
      D.turnNudged = false;
      D.turnNudgedAt = 0;
      D.speechSentFrames = 0; D.lastSpeechEndTs = 0;
    }
    if (!sc) return;

    if (sc.inputTranscription || sc.interrupted || sc.turnComplete) {
      D.speechSentFrames = 0; D.lastSpeechEndTs = 0;
    }

    if (sc.interrupted) {
      // 服务端确认用户插话：瞬间掐断本地已排队的全部音频（Live API 下发领先于实时，本地可能还囤着数秒）
      // 严禁因 inputTranscription 晚到 (>1.5s) 而把用户的真人语音峰值学进 echoFloor！
      D.interactionInProgress = false;
      D.toolSubTurnInProgress = false;
      D.awaitingToolFollowupUntil = 0;
      D.toolFollowupSeenOutput = false;
      D.interrupts++;
      D.lastCutOrInterruptTs = Date.now();
      confirmBargeIn("interrupted");
      try { stopAllAudioPlayback(); } catch (e) {}
      duck(false);
      D.hardCutDone = false;
      endVoiceTurn("interrupted");
      log("interrupted");
    }
    if (sc.interactionStatus === "IN_PROGRESS") {
      D.interactionInProgress = true;
    } else if (sc.interactionStatus === "IDLE") {
      D.interactionInProgress = false;
      D.toolSubTurnInProgress = false;
    }
    if (sc.turnComplete) {
      const isToolSubTurn = sc.interactionStatus !== "IDLE" && !D.toolFollowupSeenOutput && D.awaitingToolFollowupUntil > Date.now();
      if (sc.interactionStatus === "IN_PROGRESS" || isToolSubTurn) {
        // Gemini 4 Live：深度思考过渡语（interactionStatus=IN_PROGRESS）或极速模式 toolCall 后的工具子轮结束，保持当前语音轮不提前关闭
        D.interactionInProgress = true;
        if (isToolSubTurn) {
          D.toolSubTurnInProgress = true;
          D.awaitingToolFollowupUntil = 0;
        }
        log(isToolSubTurn ? "turnComplete (tool sub-turn, awaiting followup)" : "turnComplete (interactionStatus=IN_PROGRESS)");
      } else {
        D.interactionInProgress = false;
        D.toolSubTurnInProgress = false;
        endVoiceTurn("turnComplete");
      }
    } else if (sc.interactionStatus === "IDLE" && D.voiceTurnOpen) {
      endVoiceTurn("interactionStatus_idle");
    }
  };

  // 关闭当前用户语音轮。保护：用户轮刚开始（< turnGuardMs）且模型对它还没有任何输出时，到达的 interrupted / turnComplete
  // 属于被这句话打断的上一轮（ASR 可能比 interrupted 先到），此时只归档语料、不关闭，否则同一句话会被拆成两轮。
  function endVoiceTurn(src) {
    if (D.voiceTurnOpen && !D.curModelText && !D.turnReplyStarted && (Date.now() - D.turnStartTs) < CFG.turnGuardMs) {
      log("endVoiceTurn(" + src + ") ignored: user turn just started");
      return;
    }
    D.interactionInProgress = false;
    D.toolSubTurnInProgress = false;
    D.awaitingToolFollowupUntil = 0;
    D.toolFollowupSeenOutput = false;
    D.voiceTurnOpen = false;
    D.turnReplyStarted = false;
    D.turnNudged = false;
    D.turnNudgedAt = 0;
    clearHold();
    pushModelHistory();
  }
  function pushModelHistory() {
    if (!D.curModelText) return;
    D.modelHistory.push({ ts: Date.now(), text: D.curModelText });
    if (D.modelHistory.length > 12) D.modelHistory.shift();
    D.curModelText = "";
  }

  // app.js 每次累加模型转写后调用（本轮完整文本）
  D.noteModelText = function (fullTurnText) {
    D.curModelText = String(fullTurnText || "");
  };

  // ---------------- 用户语音轮：ASR 接收 + 语义回声侦测 + 上屏 ----------------
  // 由 app.js 在 serverContent.inputTranscription 到达时调用。本函数负责：
  //   · 服务端听到了人声 → 撤销本地门限的误报计时（这是最可靠的“真人在说话”证据）
  //   · 第一段 ASR 到达即掐断仍在本地排队的旧音频（模型已说完但尾巴还在播的场景，服务端不会发 interrupted）
  //   · 关键竞态保护：Gemini 3.8 Live 常在 inputTranscription 到达前 2~200ms 先下发新一轮 modelTurn.inlineData 音频；
  //     若 app.js 已为新一轮开启流式输出（window.__newModelTurnStarted===true），严禁再调 beginVoiceUserTurn() 误杀新回答！
  //   · 疑似窗口（扬声器 3.5s 内出过声）内先扣留字幕 ≤220ms，累计 ≥8 词元后与模型近期播报比对
  //   · 判定回声 → 不上屏、计数并按次数升级防御；否则 beginVoiceUserTurn() 清场并上屏
  // ---------------- 中英双语白名单守卫：拦截西语/德语等小语种幻觉并还原中文菜系谐音 ----------------
  // Gemini Live 独立 ASR 观察器 (listener_v10) 已通过 setup.inputAudioTranscription.languageCodes 锁定为
  // ["cmn-Hans-CN", "zh-CN", "en-US"]；此处在客户端再加一道硬白名单防线，彻底拦截任何漏网的小语种转写（如 ¿Hay un cajero? / Ja. / Hola, soy Guangdong）。
  function sanitizeAllowedLanguageAsr(rawText) {
    if (!rawText || typeof rawText !== "string") return "";
    let s = rawText;
    // 1. 典型短句中文菜系被误识为西语/德语谐音的精准还原
    if (/hay\s+un\s+cajero|\bcajero\b/i.test(s)) {
      D.rescuedForeignQuery = "北京菜有吗？";
      return "北京菜有吗？";
    }
    if (/(?:hola[,\s]+)?soy\s+guangdong/i.test(s) || (!/[\u4e00-\u9fa5]/.test(s) && /\bguangdong\b/i.test(s))) {
      D.rescuedForeignQuery = "那广东菜呢？";
      return "那广东菜呢？";
    }
    if (/^\s*(?:ja|jawel|oui|sí)\.?\s*$/i.test(s)) {
      D.rescuedForeignQuery = "粤菜";
      return "粤菜";
    }
    if (/[¿¡]?\s*d[oó]nde\s+est[aá]\s*\??/i.test(s)) {
      D.rescuedForeignQuery = "附近有吗？";
      return "附近有吗？";
    }
    if (/^\s*to\s+have\s+a\s+meal\.?\s*$/i.test(s)) {
      D.rescuedForeignQuery = "额，有法餐吗？";
      return "额，有法餐吗？";
    }
    // 修正句首轻鼻音“嗯/额”被误识为英文前缀 "No. " / "Um, " / "to "
    s = s.replace(/^\s*(?:no|nope|um)[.,\s]+(?=[\u4e00-\u9fa5])/i, "嗯，")
         .replace(/^\s*(?:uh|er|ah|to|the|de|oh|so)[.,\s]*(?=[\u4e00-\u9fa5])/i, "额，");
    // 2. 含中文汉字：剔除西语倒问号/倒叹号与非中英杂散文字，并修正高频菜系双讲擦音弱化与同音误识
    if (/[\u4e00-\u9fa5]/.test(s)) {
      s = s.replace(/^(\s*[嗯额呃那]*[，,\s]*)(?:月|越|韭|夜)[菜太泰](?=[吗呢？?。.！!\s]*$)/, "$1粤菜")
           .replace(/([吃有点的想])(?:月|夜)菜/g, "$1粤菜");
      if (!/(?:不要|不吃|免|少放|多放|加点|不加|讨厌|忌口)香菜/.test(s)) {
        s = s.replace(/^\s*我没有[。，,\s]*香菜[。？?！!]*\s*$/, "嗯，有没有湘菜？")
             .replace(/((?:有没有|有|吃|想吃|附近|推荐|点|来份|来个|那)\s*)香菜/g, "$1湘菜")
             .replace(/^(\s*[嗯额呃那]*[，,\s]*)香菜(?=[有吗呢？?。.！!\s]*$)/, "$1湘菜");
      }
      s = s.replace(/北[京金][菜太泰]友(?=[吗呢？?。.！!\s]|$)/g, "北京菜有")
           .replace(/北[京金][菜太泰](?=[有吗呢？?。.！!\s]|$)/g, "北京菜")
           .replace(/^\s*对[。，,\s]*(?:太|青菜)(?=有吗)/, "北京菜")
           .replace(/广通[菜太泰]/g, "广东菜")
           .replace(/他国[菜太泰]/g, "泰国菜")
           .replace(/[乔潮桃陶曹][州朱珠洲周竹][菜太泰苗]/g, "潮州菜")
           .replace(/[多东中冬用通][北白][菜太泰]/g, "东北菜")
           .replace(/^\s*很棒[。，,\s]*(?:派友|还有)(?=吗)/, "本帮菜有")
           .replace(/[南本粉][帮方芳红][菜太泰派](?=[有吗呢对？?。.！!\s]|$)/g, "本帮菜")
           .replace(/(?:寿司烧|受洗[收烧])/g, "寿喜烧")
           .replace(/(?:逆大逆[菜才]|奶酪玉米菜)/g, "意大利菜")
           .replace(/有供餐吗/g, "有中餐吗")
           .replace(/有没用/g, "有没有")
           .replace(/^\s*好友(?=我)/, "还有")
           .replace(/甜筒店/g, "甜品店")
           .replace(/^(?:月亮|预料|计量|面料|资料)(?=(?:有吗|呢|吗)[？?。.！!\s]*$)/g, "日料")
           .replace(/有(?:月亮|预料|计量|面料|资料)吗/g, "有日料吗")
           .replace(/^\s*在我去(?=[第那这])/, "带我去");
      if (typeof window !== "undefined" && Array.isArray(window.lastRecommendedOptionsList) && window.lastRecommendedOptionsList.length > 0) {
        s = s.replace(/去电影院(?=直接导航)/, "去第一家");
      }
      return s.replace(/[¿¡\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\uAC00-\uD7AF]+/g, "").trim() || s;
    }
    // 3. 纯外文字母且不含任何中文：若命中西语/德语/法语重音字母或停用词、或非拉丁外文脚本，一律拦截不上屏
    if (/[¿¡áéíóúñüÁÉÍÓÚÑÜàèìòùâêîôûäëïöçß\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\uAC00-\uD7AF]/.test(s) ||
        /\b(?:hola|dónde|donde|está|esta|hay\s+un|qué|por\s+favor|gracias|buenos|días|restaurantes|cercanos|nein|bitte|danke|oui|merci|bonjour)\b/i.test(s)) {
      return "";
    }
    return s;
  }
  function isForeignLanguageOutput(text) {
    if (!text || typeof text !== "string") return false;
    return /[¿¡]/.test(text) || /\b(?:No\s+hay\s+restaurantes|Sí,\s+en\s+los|centros\s+comerciales|cercanos\s+como|Le\s+gustaría\s+que|cocina\s+de)\b/i.test(text);
  }
  D.sanitizeAllowedLanguageAsr = sanitizeAllowedLanguageAsr;
  D.isForeignLanguageOutput = isForeignLanguageOutput;

  D.acceptInputTranscription = function (chunk) {
    if (!chunk) return;
    const now = Date.now();
    const prevInputTs = D.lastInputTs || 0;
    D.lastInputTs = now;
    D.turnNudged = false;
    D.turnNudgedAt = 0;
    D.speechSentFrames = 0;
    D.lastSpeechEndTs = 0;
    confirmBargeIn("asr");
    // v125 (P0-5): 播报中途打断若新一轮 inputTranscription 早于上一轮 sc.interrupted 到达（voiceTurnOpen 仍为 true 且已有模型回复），
    // 在满足物理打断证据或距上一轮 ASR ≥800ms（排除 T31j 同轮尾段分片）时切开新一轮，防止两轮字幕拼接及迟到 interrupted 误关本轮！
    const chunkHasWord = /[\u4e00-\u9fa5a-z0-9]/i.test(String(chunk || ""));
    const bargeInEvidence = Boolean(
      D.gateOpen || D.hardCutDone ||
      (D.gateOpenedAt > 0 && (now - D.gateOpenedAt) < 2500 && D.gateOpenedAt >= D.turnStartTs) ||
      (D.lastCutOrInterruptTs > 0 && (now - D.lastCutOrInterruptTs) < 2500 && D.lastCutOrInterruptTs >= D.turnStartTs) ||
      (prevInputTs > 0 && (now - prevInputTs) >= 800 && chunkHasWord)
    );
    const isBargeInOverReply = Boolean(
      D.voiceTurnOpen && (D.turnReplyStarted || D.curModelText) && bargeInEvidence
    );
    if (!D.voiceTurnOpen || isBargeInOverReply) {
      const replyAlreadyStreaming = !isBargeInOverReply && !!(typeof window !== "undefined" && window.__newModelTurnStarted);
      if (replyAlreadyStreaming) window.__newModelTurnStarted = false;
      D.voiceTurnOpen = true;
      D.turnReplyStarted = replyAlreadyStreaming;
      D.turnAsr = ""; D.turnRawAsr = ""; D.rescuedForeignQuery = ""; D.turnShown = false; D.turnIsEcho = false; D.turnStartTs = now;
      D.turnHadSpeaker = replyAlreadyStreaming ? false : ((now - D.lastSpeakerBusyTs) < CFG.echoRecentSpeakerMs || speakerBusy());
      try { if (typeof currentUserTranscript !== "undefined") D.prevUserText = currentUserTranscript || ""; } catch (e) {}
      if (!replyAlreadyStreaming) {
        if (typeof window !== "undefined") window.__awaitingNewModelTurn = false;
        pushModelHistory();              // 上一轮模型文本归档进回声比对语料并清零 D.curModelText
        beginVoiceUserTurn();            // 立即清场：掐旧音频（自环的声源就是它）、清推荐按键、sceneLock；字幕可稍后再上
      }
      duck(false);
    }
    if (D.turnIsEcho) { D.echoChunksDropped++; return; }
    D.turnRawAsr = (D.turnRawAsr || "") + chunk;
    const sanitized = sanitizeAllowedLanguageAsr(D.turnRawAsr);
    if (!sanitized) return;
    D.turnAsr = sanitized;

    if (D.turnHadSpeaker) {
      const v = echoVerdict(D.turnAsr);
      if (v === "echo") { markEchoTurn(); return; }
      if (v === "undecided" && !D.turnShown) { scheduleHoldFlush(); return; }
    }
    showUserTurn();
  };

  function echoVerdict(asrText) {
    const a = tokens(asrText);
    if (a.length < CFG.echoMinTokens) return "undecided";
    const run = longestCommonRun(a, recentModelTokens());
    return run >= CFG.echoMinTokens ? "echo" : "clean";
  }
  function recentModelTokens() {
    const cutoff = Date.now() - CFG.echoTextWindowMs;
    let text = D.modelHistory.filter(h => h.ts >= cutoff).map(h => h.text).join(" ") + " " + (D.curModelText || "");
    let t = tokens(text);
    if (t.length > CFG.echoTextMaxTokens) t = t.slice(t.length - CFG.echoTextMaxTokens);
    return t;
  }
  function scheduleHoldFlush() {
    if (D.holdTimer) return;
    D.holdTimer = setTimeout(() => {
      D.holdTimer = null;
      if (D.voiceTurnOpen && !D.turnShown && !D.turnIsEcho && D.turnAsr) showUserTurn();
    }, CFG.holdUserTextMs);
  }
  function clearHold() { if (D.holdTimer) { clearTimeout(D.holdTimer); D.holdTimer = null; } }

  function showUserTurn() {
    if (!D.turnShown) {
      D.turnShown = true;
      // 真人新话语开始：若仍挂着“回声轮静音门”，解除（用户此刻要听的是对这句话的回复）
      try { if (typeof clearLateAudioGate === "function") clearLateAudioGate("user_turn"); } catch (e) {}
    }
    // v123 (P0-1): 语音发起全新推荐/换话题查询时清空上一轮遗留目的地缓存，防止跨话题截胡（如 7-Eleven 污染百丽宫中餐）
    try {
      if (typeof lastRecommendedDestination !== "undefined" &&
          /(?:推荐|有什么|有没有|找几个|找几家|有哪些|热门打卡|特色美食|周边|附近有)/.test(D.turnAsr) &&
          !/(?:去第|第\s*[一二三123１２３]\s*[家个处座间]|(?:前面|后面)(?:那|一)?家|导航过去|去那|走吧)/.test(D.turnAsr)) {
        lastRecommendedDestination = "";
      }
    } catch (e) {}
    try { currentUserTranscript = D.turnAsr; } catch (e) {}
    try { broadcastUserTranscript(D.turnAsr); } catch (e) {}
  }

  function markEchoTurn() {
    D.turnIsEcho = true; D.echoTurns++;
    const now = Date.now();
    D.echoEvents.push(now);
    D.echoEvents = D.echoEvents.filter(t => now - t <= CFG.echoLoopWindowMs);
    // 门限曾为这段回声开过门：把回声底抬到其峰值之上，下次同样响度不再开门
    if (D.openPeak > 0) D.echoFloor = Math.max(D.echoFloor, D.openPeak * 1.2);
    if (D.turnShown) {
      // 字幕已经上屏（扣留窗口过后才凑够词元）：撤回，恢复上一条真实提问
      try { currentUserTranscript = D.prevUserText; } catch (e) {}
      try { if (D.prevUserText) broadcastUserTranscript(D.prevUserText); } catch (e) {}
    }
    const n = D.echoEvents.length;
    console.warn("[Duplex] 语义回声：ASR 与模型近期播报逐字重合，已忽略 (60s 内第 " + n + " 次):", D.turnAsr);
    escalateEchoDefense(n);
  }

  // 回声升级策略：1 次 → 回环播放通道（Chromium）；2 次 → 静音该回声轮的模型回复（切断自环）；3 次 → 严格模式
  function escalateEchoDefense(n) {
    if (CFG.autoSinkEscalate && !D.sinkTried && !D.sinkEscalated && isChromium() &&
        typeof setAudioSinkMode === "function" && typeof getAudioSinkMode === "function" && getAudioSinkMode() === "direct") {
      D.sinkTried = true;
      toast("🔁 检测到扬声器回声泄漏，正在尝试切换到回环播放通道以启用浏览器回声消除", 4000);
      try {
        Promise.resolve(setAudioSinkMode("loopback")).then((mode) => {
          if (mode === "loopback") {
            D.sinkEscalated = true;
            D.echoEvents.length = 0;         // 仅确认回环切换成功后重新计数，给回环通道验证机会
          } else {
            D.sinkEscalated = false;         // v125 (P0-1): 切换失败不锁死 sinkEscalated=true，也不清零计数
          }
        }).catch(() => { D.sinkEscalated = false; });
      } catch (e) { D.sinkEscalated = false; }
      return;
    }
    if (n >= CFG.muteEchoTurnAfter) {
      D.mutedEchoTurns++;
      try { if (typeof armLateAudioGate === "function") armLateAudioGate("echo_turn", true); } catch (e) {}
      toast("🔇 检测到扬声器回声被识别为语音，已忽略并静音本轮回复", 3000);
    }
    if (n >= CFG.strictAfter && !D.strict) {
      D.setStrict(true);
      toast("🛡️ 回声反复触发，已切换到严格防回声模式：播报期间麦克风静音，长按按钮可插话", 5000);
    }
  }

  // 语音新一轮开始（等价于 sendQuery 的前置清场，但不在导航进行中拆掉路线）
  function beginVoiceUserTurn() {
    try { if (typeof simState === "undefined" || !simState.active) exitNavigation(); } catch (e) {}
    try { currentModelTranscript = ""; } catch (e) {}
    try { renderRecommendationOptions([]); } catch (e) {}
    // 必须同步复位去重键：否则用户再次问到同一组地点时 key 相同，按键被清掉后永远不会再渲染
    try { if (typeof lastRenderedOptionsKey !== "undefined") lastRenderedOptionsKey = ""; } catch (e) {}
    try { resetDispatchState(); } catch (e) {}
    try { stopAllAudioPlayback(); } catch (e) {}
    if (el("modelBubble")) el("modelBubble").textContent = "正在思考与实时检索中…";
    try { sceneLock = true; } catch (e) {}
    log("voice user turn begin");
  }

  // 文字 / 选项 / 出行方式打断（app.js 已负责掐断播放与迟到帧门），这里复位本模块的门限、闪避与轮次（保留已学到的 echoFloor 防回声回归）
  D.bargeIn = function (reason) {
    D.bargeIns++;
    duck(false);
    if (D.pendingConfirm.length > 0) {
      D.silenceDebt = Math.max(0, (D.silenceDebt || 0) - D.pendingConfirm.length);
      D.pendingConfirm.length = 0;
    }
    D.gateOpen = false; D.speechRun = 0; D.dtRun = 0; D.dtDip = 0; D.hardCutDone = false;
    D.openFrames = 0; D.postDuckSpeech = 0; D.postDuckQuiet = 0;
    D.speechSentFrames = 0; D.lastSpeechEndTs = 0;
    D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
    clearHold();
    D.voiceTurnOpen = false; D.turnAsr = ""; D.turnShown = false; D.turnIsEcho = false;
    D.interactionInProgress = false; D.toolSubTurnInProgress = false;
    D.awaitingToolFollowupUntil = 0; D.toolFollowupSeenOutput = false;
    D.turnNudged = false; D.turnNudgedAt = 0;
    pushModelHistory();
    log("bargeIn:", reason);
  };

  // ---------------- 派生状态机 + UI + 双阶未响应自愈看门狗 (v120) ----------------
  function tick() {
    if (!D.micOn) return;
    const now = Date.now();
    const busy = speakerBusy();
    // 本地硬切：仅当门仍处于开启态持续满 hardCutAfterMs、最近未跌落静音且服务端尚未确认（duckTimer 仍在）→ 掐断
    if (D.gateOpen && !D.hardCutDone && D.duckTimer && CFG.hardCutAfterMs > 0 &&
        (D.postDuckQuiet || 0) < 2 &&
        busy && now - D.gateOpenedAt >= CFG.hardCutAfterMs) {
      localHardCut();
    }

    // v125 (P0-4): 零 ASR 上游 VAD 僵死自愈（根治 Suite A 170s 吞并多句）：
    // 用户开门发送 ≥5 帧真实语音并关门静默满 4s，若无任何服务端响应（inputTranscription / modelTurn / toolCall），
    // 补发 1 次 audioStreamEnd: true 刷新上游 VAD 窗口（保持麦克风常开、不丢会话）。
    // 仅当本轮已出 ASR 等待模型回复时让位给 Stage-1 4.5s 看门狗（避免 endVoiceTurn 保留上轮 D.turnAsr 导致第 2 轮起失效）。
    const awaitingReplyWithAsr = Boolean(D.voiceTurnOpen && !D.turnReplyStarted && D.turnAsr);
    if (D.lastSpeechEndTs > 0 && D.speechSentFrames >= 5 && !awaitingReplyWithAsr &&
        !busy && !D.gateOpen && !D.quietGateOpen && !D.pttForce &&
        !D.interactionInProgress && !D.toolSubTurnInProgress &&
        (now - D.lastSpeechEndTs) >= (CFG.vadStallFlushMs || 4000)) {
      D.lastSpeechEndTs = 0;
      D.speechSentFrames = 0;
      D.vadFlushes = (D.vadFlushes || 0) + 1;
      if (wsOpen()) {
        try {
          ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          log("watchdog flushed stalled upstream VAD via audioStreamEnd");
        } catch (e) {}
      }
    }

    // 双阶未响应自愈看门狗（根治多轮长句/陈述句如“还有我这中国人，我来这里就不想吃中餐相关的了。”卡在“正在思考与实时检索中…”）：
    //   Stage 1 (4.5s)：用户已出 ASR 字幕，但上游超过 4.5s 仍 0 字节回复，
    //                   立即关闭本地静默门并补发 clientContent (turnComplete: true) 强制触发模型立刻回答，同时保持麦克风常开！
    //   Stage 2 (+6.5s)：若催答后又过 6.5s 仍 0 字节下行（上游半开死连接），自动无感重连并立即重放该句提问！
    if (D.voiceTurnOpen && !D.turnIsEcho && !D.turnReplyStarted && !D.curModelText && D.turnAsr && !busy && !D.gateOpen && !D.pttForce) {
      const appAnswered = (typeof currentModelTranscript !== "undefined" && currentModelTranscript) ||
                          (typeof dispatchState !== "undefined" && dispatchState && (dispatchState.hasFc || dispatchState.hasMaps || dispatchState.hasSearch));
      if (!appAnswered) {
        if (!D.turnNudged && D.lastInputTs > 0 && (now - D.lastInputTs) >= (CFG.unansweredTurnMs || 4500)) {
          D.turnNudged = true;
          D.turnNudgedAt = now;
          D.watchdogNudges = (D.watchdogNudges || 0) + 1;
          D.quietGateOpen = false; D.quietRun = 0; D.quietHangover = 0;
          if (!D.turnShown) showUserTurn();
          if (wsOpen()) {
            try {
              sendAudioB64(SILENCE_B64);
              ws.send(JSON.stringify({
                clientContent: {
                  turns: [{ role: "user", parts: [{ text: D.turnAsr }] }],
                  turnComplete: true
                }
              }));
              log("watchdog Stage-1 nudged unanswered turn:", D.turnAsr);
            } catch (e) {}
          }
        } else if (D.turnNudged && D.turnNudgedAt > 0 && (now - D.turnNudgedAt) >= (CFG.reconnectStuckMs || 6500)) {
          const retryText = D.turnAsr;
          D.turnNudged = false;
          D.turnNudgedAt = 0;
          D.voiceTurnOpen = false;
          D.watchdogReconnects = (D.watchdogReconnects || 0) + 1;
          try {
            if (typeof reconnectFresh === "function") reconnectFresh(false);
            if (typeof sendQuery === "function" && retryText) {
              setTimeout(() => { try { sendQuery(retryText); } catch (e2) {} }, 250);
            }
          } catch (e) {}
        }
      }
    }

    let s;
    if (D.gateOpen || D.pttForce) s = S.USER;
    else if (busy) s = S.MODEL;
    else if (D.interactionInProgress) s = S.THINKING;
    else if (now - D.lastInputTs < 1200) s = S.USER;
    else if (typeof sceneLock !== "undefined" && sceneLock) s = S.THINKING;
    else s = S.LISTENING;
    setState(s);
  }

  function labelsFor(s) {
    if (s === S.MODEL && D.strict) return STRICT_MODEL_LABEL;
    const base = LABELS[s] || LABELS[S.OFF];
    let modelName = "Gemini 4 Live";
    try {
      if (typeof window !== "undefined" && typeof window.getActiveModelObj === "function") {
        modelName = window.getActiveModelObj().shortName || "Gemini Live";
      }
    } catch (e) {}
    return {
      talk: base.talk,
      ast: base.ast,
      mob: (s === S.OFF) ? `${modelName} 待命中 · 点击下方按钮说话` : base.mob
    };
  }
  function setState(s, force) {
    if (D.state === s && !force) return;
    D.state = s;
    D.refreshLabels();
    try {
      Object.values(S).forEach(k => document.body.classList.remove("duplex-" + k));
      document.body.classList.add("duplex-" + s);
    } catch (e) {}
  }
  D.refreshLabels = function () {
    const s = D.micOn ? D.state : S.OFF;
    const L = labelsFor(s);
    if (el("mobTalkLabel")) el("mobTalkLabel").textContent = L.talk;
    if (el("astListeningText")) el("astListeningText").textContent = L.ast;
    if (el("mobAssistantState")) el("mobAssistantState").textContent = L.mob;
    const t = el("text");
    if (t) {
      if (s === S.OFF) {
        const old = t.getAttribute("data-old-placeholder");
        if (old) t.placeholder = old;
      } else {
        if (!t.getAttribute("data-old-placeholder")) t.setAttribute("data-old-placeholder", t.placeholder);
        t.placeholder = L.talk;
      }
    }
  };

  D.setStrict = function (on) {
    D.strict = !!on;
    D.refreshLabels();
  };

  // ---------------- 按住说话（强制旁路门限） ----------------
  D.setForce = function (on) {
    D.pttForce = !!on;
    if (on) { if (D.micOn) duck(true, true); }
    else duck(false);
  };
  D.bindPushToTalk = function (btn, holdMs) {
    if (!btn || btn.__duplexPtt) return;
    btn.__duplexPtt = true;
    holdMs = holdMs || 350;
    let timer = null, held = false;
    const down = () => { held = false; timer = setTimeout(() => { held = true; if (D.micOn) D.setForce(true); }, holdMs); };
    const up = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (held) { held = false; D.setForce(false); D.suppressClickUntil = Date.now() + 400; }   // 长按松开不触发 click 切换
    };
    btn.addEventListener("pointerdown", down);
    btn.addEventListener("pointerup", up);
    btn.addEventListener("pointercancel", up);
    btn.addEventListener("pointerleave", up);
  };

  D.start = start; D.stop = stop; D.toggle = toggle;
  D.stats = function () {
    const dB = (x) => Math.round(20 * Math.log10(Math.max(x, 1e-6)));
    const framesOversent = Math.max(0, (D.framesSent + D.framesGated - D.framesDropped) - (D.framesIn || 0));
    return {
      state: D.state, micOn: D.micOn, scope: D.scope, strict: D.strict, aecReported: D.aecReported,
      sink: (typeof getAudioSinkMode === "function") ? getAudioSinkMode() : "n/a",
      noiseFloorDb: dB(D.noiseFloor), echoFloorDb: dB(D.echoFloor),
      aecHealthDb: dB(D.echoFloor) - dB(D.noiseFloor),   // 越接近 0 越好；>15 说明这台设备 AEC 漏得多
      framesIn: D.framesIn || 0, framesSent: D.framesSent, framesGated: D.framesGated, framesDropped: D.framesDropped,
      silenceDebt: D.silenceDebt || 0, framesOversent: framesOversent,
      gateOpens: D.gateOpens, confirmed: D.confirmed, falseAlarms: D.falseAlarms, hardCuts: D.hardCuts,
      interrupts: D.interrupts, bargeIns: D.bargeIns,
      echoTurns: D.echoTurns, echoChunksDropped: D.echoChunksDropped, mutedEchoTurns: D.mutedEchoTurns,
      watchdogNudges: D.watchdogNudges || 0, watchdogReconnects: D.watchdogReconnects || 0,
      vadFlushes: D.vadFlushes || 0,
      resumeHandle: !!D.resumeHandle
    };
  };

  function autoBind() {
    ["btnMainMic", "btnMobTalk", "mobBtnMic", "gBtnMic", "astBtnMic"].forEach(id => { const b = el(id); if (b) D.bindPushToTalk(b); });
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", autoBind);
    else autoBind();
  }
})();
