// tests/smart_nav_test.js
const fs = require('fs');
const path = require('path');

const appCode = fs.readFileSync(path.join(__dirname, '../static/app.js'), 'utf-8');

let activeDestination = "";
let selectedTravelMode = "";
let lastRecommendedDestination = "";
let dispatchState = { hasFc: false, fcArgs: "" };
let routePrepared = null;

function updateDispatchUI() {}
const $ = () => ({ textContent: "", classList: { remove() {}, add() {}, contains() { return false; } } });

function prepareRouteAndModeSelection(dest, mode) {
  activeDestination = dest;
  selectedTravelMode = mode;
  routePrepared = { dest, mode };
}

function remoteLog() {}

const sanMatch = appCode.match(/function sanitizeDestinationName\(name\) \{([\s\S]*?)\n\}/);
const sanitizeDestinationName = sanMatch ? new Function('name', sanMatch[1]) : (n) => String(n || '').trim();

const modeMatch = appCode.match(/function inferTravelMode\(uText, mText\) \{([\s\S]*?)\n\}/);
if (!modeMatch) throw new Error("inferTravelMode not found in app.js");
const inferTravelMode = new Function('uText', 'mText', modeMatch[1]);

const valMatch = appCode.match(/function isValidDestinationName\(dest\) \{([\s\S]*?)\n\}/);
if (!valMatch) throw new Error("isValidDestinationName not found in app.js");
const isValidDestinationName = (dest) => new Function('dest', 'sanitizeDestinationName', valMatch[1])(dest, sanitizeDestinationName);

const lmMatch = appCode.match(/const CANONICAL_LANDMARKS = (\[[\s\S]*?\n\];)/);
if (!lmMatch) throw new Error("CANONICAL_LANDMARKS not found in app.js");
const CANONICAL_LANDMARKS = eval(lmMatch[1]);

const funcMatch = appCode.match(/function checkAndTriggerSmartNavigation\(userText, modelText, gm, isFinal\) \{([\s\S]*?)\n  \}/);
if (!funcMatch) throw new Error("checkAndTriggerSmartNavigation not found in app.js");

const mockWindow = { lastRecommendedOptionsList: [] };
const rawFunc = new Function(
  'userText', 'modelText', 'gm', 'isFinal',
  'CANONICAL_LANDMARKS', 'dispatchState', 'activeDestination', 'lastRecommendedDestination',
  'prepareRouteAndModeSelection', 'updateDispatchUI', '$', 'isValidDestinationName', 'remoteLog',
  'sanitizeDestinationName', 'inferTravelMode', 'window',
  `
  function extractRealtimeOptions(t) {
    if (t.includes("第一家是") && t.includes("第二家是")) return [{name:"A"},{name:"B"}];
    return [];
  }
  ` + funcMatch[1]
);

function runTest(u, m, gm, isFinal) {
  rawFunc(u, m, gm, isFinal, CANONICAL_LANDMARKS, dispatchState, activeDestination, lastRecommendedDestination, prepareRouteAndModeSelection, updateDispatchUI, $, isValidDestinationName, remoteLog, sanitizeDestinationName, inferTravelMode, mockWindow);
  return { routePrepared, activeDestination, dispatchState, lastRecommendedDestination };
}

let passed = 0;
let failed = 0;

function assert(name, condition, details = "") {
  if (condition) {
    console.log(`PASS [${name}] ${details}`);
    passed++;
  } else {
    console.error(`FAIL [${name}] ${details}`);
    failed++;
  }
}

// Test 1: 用户核心水幕秀 Case
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "搜索一下滨海湾金沙今晚水幕灯光秀几点开始，并规划路线带我去最佳观赏点。";
  const modelReply = "滨海湾金沙的水幕灯光秀“幻彩生辉”今晚有两场，分别在晚上8点和9点开始。 最佳观赏点在金沙酒店门口的活动广场 (Event Plaza)，您可以近距离感受水幕投影和激光的震撼。 我现在就规划路线带您过去。 您是想开车、走路还是骑车去呢？";

  const res = runTest(userQuery, modelReply, null, false);

  assert(
    "水幕秀+规划路线 (流式阶段即时命中)",
    res.routePrepared && res.routePrepared.dest.includes("滨海湾金沙活动广场") && res.dispatchState.hasFc === true,
    `dest="${res.routePrepared && res.routePrepared.dest}" mode="${res.routePrepared && res.routePrepared.mode}"`
  );
}

// Test 2: 肉骨茶规划路线
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "搜索乌节路附近评价最高的新加坡地道肉骨茶名店，规划路线带我过去。";
  const modelReply = "为您规划前往乌节路附近评价最高的松发肉骨茶克拉码头总店，我现在为您规划路线带您过去。";

  const res = runTest(userQuery, modelReply, null, false);

  assert(
    "肉骨茶规划路线",
    res.routePrepared && res.routePrepared.dest.includes("松发肉骨茶"),
    `dest="${res.routePrepared && res.routePrepared.dest}"`
  );
}

// Test 3: 多轮代词消解 (用户说“导航过去”：流式阶段不抢跑旧缓存，turnComplete 安全网精准命中上下文)
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [];
  lastRecommendedDestination = "滨海湾金沙活动广场 (Event Plaza · 水幕灯光秀最佳观赏点)";

  const userQuery = "导航过去";
  const modelReply = "好的，马上为您规划路线。";

  const resStream = runTest(userQuery, modelReply, null, false);
  assert(
    "多轮代词'导航过去'流式阶段(!isFinal)不凭旧缓存抢跑",
    resStream.routePrepared === null,
    `streamDest="${resStream.routePrepared && resStream.routePrepared.dest}"`
  );

  const resFinal = runTest(userQuery, modelReply, null, true);
  assert(
    "多轮代词'导航过去'在 turnComplete (isFinal=true) 命中上下文",
    resFinal.routePrepared && resFinal.routePrepared.dest.includes("滨海湾金沙活动广场"),
    `dest="${resFinal.routePrepared && resFinal.routePrepared.dest}"`
  );
}

// Test 4: 负例 - 纯天气问答不误触发
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "今天新加坡天气怎么样？气温多高？";
  const modelReply = "今天新加坡天气晴朗，最高气温约32摄氏度，下午可能有局部短暂雷阵雨。";

  const res = runTest(userQuery, modelReply, null, false);

  assert(
    "纯天气资讯不误触发导航",
    res.routePrepared === null && res.dispatchState.hasFc === false,
    `routePrepared=${res.routePrepared}`
  );
}

// Test 5: 负例 - 推荐两个候选地点时不抢跑单选
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "推荐乌节路周边两家特色美食";
  const modelReply = "为您推荐两家：第一家是松发肉骨茶，第二家是天天海南鸡饭。您想去哪一家？";

  const res = runTest(userQuery, modelReply, null, false);

  assert(
    "多候选推荐不盲目抢跑单目的地",
    res.routePrepared === null && res.dispatchState.hasFc === false,
    `routePrepared=${res.routePrepared}`
  );
}

// Test 6: 复合提问多选推荐“推荐周边热门打卡景点并规划路线带我过去”不误抢跑上一轮目的地或单目的地
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  lastRecommendedDestination = "滨海湾金沙活动广场 (上一轮遗留)";

  const userQuery = "推荐当前位置周边 10 公里内评分最高的热门打卡景点，并规划路线带我过去。";
  const modelReply = "为您推荐周边评分最高的两个热门打卡景点：一个是滨海湾花园，评分4.7；另一个是鱼尾狮公园，评分4.6。您想去哪一个？";

  const res = runTest(userQuery, modelReply, null, false);

  assert(
    "多候选景点推荐带规划路线不被误抢跑",
    res.routePrepared === null && res.dispatchState.hasFc === false,
    `routePrepared=${res.routePrepared}`
  );
}

// Test 7: 蜜雪冰城规划路线 (命中武吉士/城联广场近店而非 10km 郊区远店)
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "推荐乌节路附近的蜜雪冰城，规划路线带我过去。";
  const modelReply = "乌节路商圈内暂无直营分店，离您最近的是武吉士的蜜雪冰城 (MIXUE 武吉士店 Bugis Village)，车程约3.2公里。我现在就为您规划前往武吉士店。";

  const res = runTest(userQuery, modelReply, null, false);

  assert(
    "蜜雪冰城规划路线 (精准命中武吉士近店)",
    res.routePrepared && res.routePrepared.dest.includes("蜜雪冰城") && res.routePrepared.dest.includes("武吉士"),
    `dest="${res.routePrepared && res.routePrepared.dest}"`
  );
}

// Test 8: 精品咖啡真实提问 - 流式前几个字吐出“为您推荐两家”时，绝不误抢跑导航到“两家”
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "帮我找乌节路附近一家评价高的精品咖啡店，规划路线带我过去。";
  const streamingChunk = "为您推荐两家";

  const res = runTest(userQuery, streamingChunk, null, false);

  assert(
    "流式出现'为您推荐两家'时绝对不误触发'两家'导航",
    res.routePrepared === null && res.dispatchState.hasFc === false,
    `routePrepared=${res.routePrepared}`
  );
}

// Test 9: 精品咖啡真实提问 - 完整回复介绍两家咖啡店并询问“您想去哪一个”，等待用户选点，决不抢跑
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;

  const userQuery = "帮我找乌节路附近一家评价高的精品咖啡店，规划路线带我过去。";
  const modelFull = "为您推荐两家乌节路附近评价很高的精品咖啡店：第一家是 Alchemist The Heeren，评分4.2，咖啡非常专业；第二家是 Kurasu Singapore \"The Stand\"，评分4.6，是来自京都的极简风咖啡。您想去哪一个？";

  const res = runTest(userQuery, modelFull, null, false);

  assert(
    "两家精品咖啡推荐全文本输出时绝不抢跑单目的地导航",
    res.routePrepared === null && res.dispatchState.hasFc === false,
    `routePrepared=${res.routePrepared}`
  );
}

// Test 10: isValidDestinationName 严格过滤量词与非实体
{
  assert("isValidDestinationName('两家') === false", isValidDestinationName("两家") === false);
  assert("isValidDestinationName('一家') === false", isValidDestinationName("一家") === false);
  assert("isValidDestinationName('几个') === false", isValidDestinationName("几个") === false);
  assert("isValidDestinationName('目的地') === false", isValidDestinationName("目的地") === false);
  assert("isValidDestinationName('上车点') === false", isValidDestinationName("上车点") === false);
  assert("isValidDestinationName('Alchemist The Heeren') === true", isValidDestinationName("Alchemist The Heeren") === true);
  assert("isValidDestinationName('滨海湾金沙') === true", isValidDestinationName("滨海湾金沙") === true);
}

// Test 11 (v123 / P0-1): 完整复现生产 cid #16 事故（Turn #6 7-Eleven 脏缓存 → Turn #9 流式 4 片规划百丽宫「翡翠金阁」步行路线）
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [];
  lastRecommendedDestination = "7-Eleven";

  const u = "后边百丽宫嘛，推荐导航一下。";
  const r1 = runTest(u, "没问题，马上为您", null, false);
  assert("cid #16 分片1('没问题，马上为您') 绝不被 7-Eleven 脏缓存截胡", r1.routePrepared === null, `got=${JSON.stringify(r1.routePrepared)}`);

  const r2 = runTest(u, "没问题，马上为您规划前往百丽", null, false);
  assert("cid #16 分片2('规划前往百丽') 未闭合绝不抢跑", r2.routePrepared === null, `got=${JSON.stringify(r2.routePrepared)}`);

  const r3 = runTest(u, "没问题，马上为您规划前往百丽宫「翡翠金阁」", null, false);
  assert("cid #16 分片3('百丽宫「翡翠金阁」') 尚未吐出'步行路线。'不提前抢跑 DRIVING", r3.routePrepared === null, `got=${JSON.stringify(r3.routePrepared)}`);

  const r4 = runTest(u, "没问题，马上为您规划前往百丽宫「翡翠金阁」的步行路线。", null, false);
  assert(
    "cid #16 分片4完整闭合后精准命中翡翠金阁 + WALKING（绝非 7-Eleven / DRIVING）",
    r4.routePrepared && r4.routePrepared.dest.includes("翡翠金阁") && !r4.routePrepared.dest.includes("7-Eleven") && r4.routePrepared.mode === "WALKING",
    `got=${JSON.stringify(r4.routePrepared)}`
  );
}

// Test 12 (v123 / P0-4): 反问/征询句拦截（“需要我为您规划路线吗？”绝不误弹路线卡）
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [];
  lastRecommendedDestination = "";

  const rAsk1 = runTest("附近有什么好玩的地方？", "为您推荐滨海湾花园，需要我为您规划路线吗？", null, true);
  assert("反问征询句('需要我为您规划路线吗？')绝不误触发 SmartNav", rAsk1.routePrepared === null, `got=${JSON.stringify(rAsk1.routePrepared)}`);

  const rAsk2 = runTest("百丽宫有什么中餐？", "百丽宫里的翡翠金阁很受欢迎，要不要现在为您导航过去？", null, true);
  assert("反问征询句('要不要现在为您导航过去？')绝不误触发 SmartNav", rAsk2.routePrepared === null, `got=${JSON.stringify(rAsk2.routePrepared)}`);
}

// Test 13 (v123 / P0-1): 明确序数(“后面一家”)命中第 2 候选 & 候选不足时绝不静默退化为过期第 1 家
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [
    { name: "翡翠金阁", destination: "翡翠金阁" },
    { name: "御宝轩", destination: "御宝轩" }
  ];
  lastRecommendedDestination = "翡翠金阁";

  const rOrd = runTest("后面一家", "好的，马上为您规划步行路线。", null, true);
  assert(
    "序数'后面一家'精准对齐屏幕第 2 项御宝轩 + WALKING",
    rOrd.routePrepared && rOrd.routePrepared.dest === "御宝轩" && rOrd.routePrepared.mode === "WALKING",
    `got=${JSON.stringify(rOrd.routePrepared)}`
  );

  // 仅 1 个候选时用户说“去第二家”，严禁静默回退到过期 7-Eleven
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [{ name: "翡翠金阁", destination: "翡翠金阁" }];
  lastRecommendedDestination = "7-Eleven";
  const rMiss = runTest("去第二家", "好的。", null, true);
  assert(
    "用户要'去第二家'但屏幕仅有 1 项时绝不静默退化为过期 7-Eleven",
    rMiss.routePrepared === null,
    `got=${JSON.stringify(rMiss.routePrepared)}`
  );
}

// Test 14 (v123): 策略 D 非词典小众店名 + 去除“的步行路线”与直角引号 + inferTravelMode 单元测试
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [];
  lastRecommendedDestination = "7-Eleven";

  const rD = runTest("帮我导航去米其林小馆", "没问题，马上为您规划前往「米其林小馆」的步行路线。", null, true);
  assert(
    "策略 D 精准剥离直角引号与'的步行路线'提取非词典店名 + WALKING",
    rD.routePrepared && rD.routePrepared.dest === "米其林小馆" && rD.routePrepared.mode === "WALKING",
    `got=${JSON.stringify(rD.routePrepared)}`
  );

  assert("inferTravelMode('走过去', '') === 'WALKING'", inferTravelMode("走过去", "") === "WALKING");
  assert("inferTravelMode('骑车去', '') === 'BICYCLING'", inferTravelMode("骑车去", "") === "BICYCLING");
  assert("inferTravelMode('', '规划路线带您过去。您是想开车、走路还是骑车去呢？') === 'DRIVING'",
    inferTravelMode("", "我现在就规划路线带您过去。您是想开车、走路还是骑车去呢？") === "DRIVING");
  assert("inferTravelMode('', '规划前往百丽宫「翡翠金阁」的步行路线。') === 'WALKING'",
    inferTravelMode("", "没问题，马上为您规划前往百丽宫「翡翠金阁」的步行路线。") === "WALKING");
}

// Test 15 (v123.1 / S2-6): 完整复现现网 S2-6（“后边百丽宫嘛，推荐导航一下。”→ 双店推荐反问且带 ASR 空格“您想去 哪家”）
{
  activeDestination = "";
  selectedTravelMode = "";
  dispatchState = { hasFc: false, fcArgs: "" };
  routePrepared = null;
  mockWindow.lastRecommendedOptionsList = [];
  lastRecommendedDestination = "";

  const uS26 = "后边百丽宫嘛，推荐导航一下。";
  // 流式首句尚未出现“或者去”与“您想去 哪家”：因 uText 含“推荐”且无明确序数且 !modelConfirmsNav，严禁流式抢跑
  const rChunk0 = runTest(uS26, "百丽宫里有御宝至尊烤鸭店，他家的烤鸭非常出名。", null, false);
  assert("S2-6 流式首句（含'推荐'无序数且模型未确认导航）绝不凭句号抢跑 SmartNav", rChunk0.routePrepared === null, `got=${JSON.stringify(rChunk0.routePrepared)}`);

  // 流式分片出现“；或者去 翡翠金阁尝尝点心。”
  const rChunk1 = runTest(uS26, "百丽宫里有御宝至尊烤鸭店，他家的烤鸭非常出名；或者去 翡翠金阁尝尝点心。", null, false);
  assert("S2-6 流式双店推荐分片（；或者去）绝不抢跑 SmartNav", rChunk1.routePrepared === null, `got=${JSON.stringify(rChunk1.routePrepared)}`);

  // 终态含 ASR 插入空格“您想去 哪家我帮您导航？”
  const rFinal = runTest(uS26, "百丽宫里有御宝至尊烤鸭店，他家的烤鸭非常出名；或者去 翡翠金阁尝尝点心。您想去 哪家我帮您导航？", null, true);
  assert("S2-6 终态带空格反问('您想去 哪家我帮您导航？')经 mCompact 规范化后精准拦截 SmartNav", rFinal.routePrepared === null, `got=${JSON.stringify(rFinal.routePrepared)}`);

  // 带空格反问征询句同样被 mCompact 拦截
  const rAskSpace = runTest("附近有什么好玩的地方？", "为您推荐滨海湾花园，需要 我为您 规划 路线 吗？", null, true);
  assert("S2-6 带空格征询句('需要 我为您 规划 路线 吗？')精准拦截 SmartNav", rAskSpace.routePrepared === null, `got=${JSON.stringify(rAskSpace.routePrepared)}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
