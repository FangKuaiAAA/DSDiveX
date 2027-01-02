'use strict';
const fsErr = require('fs');
const os = require('os');
const _nodePath = require('path');
const _errLog = _nodePath.join(os.tmpdir(), 'dsd_main_error.log');
process.on('uncaughtException', (e) => { try { fsErr.appendFileSync(_errLog, 'UNCAUGHT ' + ((e && e.stack) || e) + '\n'); } catch (_) {} console.error(e); });
process.on('unhandledRejection', (e) => { try { fsErr.appendFileSync(_errLog, 'UNHANDLED ' + ((e && e.stack) || e) + '\n'); } catch (_) {} console.error(e); });
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, shell, nativeTheme, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const { NativeHelper } = require('./lib/native');
const { RemoteGuestHelper } = require('./lib/remoteGuest');
const { GlowWindow } = require('./lib/glowWindow');
const { AnnotationWindow } = require('./lib/annotationWindow');
const { VoiceService, findSpeakerModel } = require('./lib/voice');
const { voiceControlIntent } = require('./lib/voiceCommands');
const { buildHotwords, HOTWORD_LIMIT } = require('./lib/hotwords');
const { Agent, DEFAULT_TASK_PROMPT } = require('./lib/agent');
const { normalizeServersText: normalizeMcpServersText } = require('./lib/mcp');
const { loadAgentMemory, formatAgentMemory } = require('./lib/agentMemory');
const { buildTrayMenuModel, buildTrayMenuTemplate } = require('./lib/trayMenu');
const { PROJECT_URL, buildAppMenuTemplate } = require('./lib/appMenu');
const platform = require('./lib/platform');
const { createBridge } = require('./lib/bridge');

// Windows 原生窗口框、标题栏与系统菜单统一固定为暗色，不跟随系统主题切换。
if (platform.isWin) { try { app.commandLine.appendSwitch('force-dark-mode'); } catch (_) {} }
try { nativeTheme.themeSource = 'dark'; } catch (_) {}

// 单实例锁：Windows 上托盘图标属于「进程」——若多个实例同时启动（重复双击 / 登录自启 + 手动启动），
// 每个实例都会 createTray() 一次，托盘区会堆出几十个相同的图标（旧实例从未退出，甚至关窗后仍驻留）。
// 拿不到锁的第二个实例立即退出；已有实例收到 second-instance 时把主窗口带到前台。
if (!app.requestSingleInstanceLock()) {
  try { app.quit(); } catch (_) {}
  process.exit(0);
}
app.on('second-instance', () => {
  try { ensureDock(); openSettingsWindow(); } catch (_) {}
});

const IND = 310;
const DEFAULT_SPEAKER_THRESHOLD = 0.45;
// 应用窗口 / 任务栏图标（Windows 用多尺寸 ico，mac/开发态用 png；打包后 exe 本身也写入了同名 ico）
const APP_ICON = path.join(__dirname, 'assets', 'icons', platform.isWin ? 'app.ico' : 'app-icon-512.png');

// Windows / Linux 使用无边框窗口，窗口控制按钮由页面内菜单栏提供；macOS 保留系统原生窗口与流量灯。
function appWindowChromeOptions() {
  if (platform.isMac) return {};
  return {
    // 参照 ChatGPT / EchoMusic：保留原生非透明窗口，仅隐藏系统标题栏，让 DWM 负责圆角、阴影与全部窗口动画。
    titleBarStyle: 'hidden',
    titleBarOverlay: false,
    thickFrame: true,
    roundedCorners: true,
    hasShadow: true,
  };
}

const DEFAULT_CFG = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  taskPrompt: '', // 内部默认目标只在运行时兜底，不写进配置，也不在设置页显示
  maxSteps: 50,
  historyLimit: 24,
  settleMs: 100,
  maxTokens: 2048,
  planMaxTokens: 1600,
  planEnabled: false, // 首次规划调用（额外 1 次带图请求）默认关闭，直接进入执行循环
  temperature: 0,
  customParams: '', // 自定义调用参数（JSON 文本，合并进每次模型请求）
  mcpServers: '{}', // MCP 服务器 JSON 配置（stdio/http）
  mock: false,
  voiceEnabled: true,
  listenEnabled: true,
  speakerFilterEnabled: true,
  speakerThreshold: DEFAULT_SPEAKER_THRESHOLD,
  speakerThresholdUserSet: false,
  speakerThresholdVersion: 4,
  // 语音识别：本地 Qwen3-ASR（macOS=MLX / Windows=Vulkan llama.cpp，默认）；deepseek=云端 DeepSeek ASR（/v1/tools/asr）；none=无语音模式
  asrProvider: platform.localAsrProvider(),
  asrBaseUrl: '',   // 留空沿用 baseUrl（仅云端）
  asrApiKey: '',    // 留空沿用 apiKey（仅云端）
  // 本地 Qwen3-ASR 热词上下文（上限 180 条）
  hotwordsEnabled: true,
  hotwordsIncludeApps: true,
  hotwordsExtra: '',
  permsOnboarded: false,
  userDecisionGateEnabled: true,
  userNoticePopupEnabled: true,
  userNoticeToastEnabled: true,
  userNoticeSoundEnabled: true,
  userDecisionAutoAuthorize: false,
  userSaveLocationAction: 'notify',
  userSensitiveAction: 'ask',
};

function normAsrProvider(v) {
  // 本地 Qwen3-ASR（macOS=MLX / Windows=Vulkan llama.cpp）/ 云端 DeepSeek ASR / 无语音模式（none，键入使用）；
  // 旧值 local / sensevoice 以及另一平台的本地引擎名一律迁移到当前平台的本地引擎
  const t = String(v || '').toLowerCase();
  if (t === 'none') return 'none';
  return t === 'deepseek' ? 'deepseek' : platform.localAsrProvider();
}

function normTaskPrompt(v) {
  const t = String(v == null ? '' : v).trim().slice(0, 500);
  if (!t || t === DEFAULT_TASK_PROMPT) return '';
  // 旧版本/异常配置可能把内部静态系统提示词写进 taskPrompt，界面绝不能回显它。
  if (/你是DSDiveX|【坐标点击铁律】|【单次执行铁律】/.test(t)) return '';
  return t;
}

let cfg = Object.assign({}, DEFAULT_CFG);
let helper, agent, glow, annotation, voice, tray, bridge = null;
let voiceModelLoading = false; // 本次语音进程是否仍在加载模型（加载完成前不显示“正在监听”）
let settingsWin = null, indicatorWin = null, permWin = null, developerWin = null;
let pendingAgentUserRequest = null;
let latestAgentArtifact = null;
const activeUserNotifications = new Set();
const activeAgentNotices = new Set();
let confirmToastWin = null, confirmToastReady = false, confirmToastState = null;
let mainWindowTopPulseTimer = null;
const CONFIRM_TOAST_WIDTH = 452;
const CONFIRM_TOAST_HEIGHT = 196;
let trayMenuWin = null, trayMenuReady = false, trayMenuOpen = false, trayMenuHiding = false;
let trayMenuState = null, trayMenuPendingBounds = null, trayMenuRevealGuardUntil = 0;
let trayMenuPrewarmedUntil = 0, trayMenuRevealTimer = null, trayMenuIgnoreOpenUntil = 0;
let trayMenuOpacity = 1, trayMenuOpacityTimer = null, trayMenuOnscreen = false;
const TRAY_MENU_FADE_MS = 180;
const windowDrags = new Map();
const windowStableSizes = new WeakMap();
const windowSizeHooks = new WeakSet();
const windowStateHooks = new WeakSet();
let pendingSettingsView = null;
let lastVoiceState = { state: 'off', message: '服务未启动' };
// 服务开关：App 启动后只显示主窗口；点「启动服务」才显示彩虹光边与顶部指示窗，并加载语音模型与 Agent。
// 点「停止服务」→ 光边/指示窗/标注层全部消失，语音与 Agent 停止，只保留设置窗口。
let serviceOn = false;
let serviceBusy = false;
let serviceState = { on: false, phase: 'stopped', message: '服务未启动' };
function setServiceState(patch) {
  serviceState = Object.assign({}, serviceState, patch);
  broadcast('service', serviceState);
}

// ASR 模型包：放在用户“文稿/Documents/DSDiveXModel/”（macOS: Qwen3-ASR-0.6B-bf16；Windows: qwen3-asr/*.gguf）
// 其它小模型（silero_vad.onnx、speaker-embedding.onnx）随 App 打包在 Resources/DSDiveXModel（开发态 mac/models）
const MODEL_PKG_NAME = platform.modelPackageName();
const MODEL_ROOT_NAME = 'DSDiveXModel';
const LOCAL_MODEL_SUBDIR = 'Qwen3-ASR-0.6B-bf16';
const LOCAL_MODEL_FILES = [
  'Qwen3-ASR-0.6B-bf16/config.json',
  'Qwen3-ASR-0.6B-bf16/model.safetensors',
  'Qwen3-ASR-0.6B-bf16/generation_config.json',
  'Qwen3-ASR-0.6B-bf16/preprocessor_config.json',
  'Qwen3-ASR-0.6B-bf16/tokenizer_config.json',
  'Qwen3-ASR-0.6B-bf16/chat_template.json',
  'Qwen3-ASR-0.6B-bf16/vocab.json',
  'Qwen3-ASR-0.6B-bf16/merges.txt',
];
const WIN_MODEL_SUBDIRS = ['qwen3-asr', 'Qwen3-ASR-0.6B-GGUF', 'qwen3-asr-gguf', ''];
function documentsDirectory() {
  try { return app.getPath('documents'); } catch (_) {}
  return path.join(os.homedir(), 'Documents');
}
// ASR 模型放在用户“文稿/Documents/DSDiveXModel”（macOS 与 Windows 相同，不随 App 分发）
function localModelsDir() { return path.join(documentsDirectory(), MODEL_ROOT_NAME); }
function localModelExtractDir() { return documentsDirectory(); }
// 随 App 打包的小模型（VAD + 说话人声纹）：打包后位于 Resources/DSDiveXModel；开发态为 mac/models
function bundledModelsDir() {
  if (app.isPackaged && process.resourcesPath) return path.join(process.resourcesPath, MODEL_ROOT_NAME);
  return path.join(__dirname, 'models');
}
function localSpeakerModelPath() {
  return findSpeakerModel([bundledModelsDir(), localModelsDir()]);
}
// Windows: 在模型目录内定位 Qwen3-ASR GGUF（主模型 + mmproj 音频投影）
function findWinModels(dir) {
  let found = null;
  for (const sub of WIN_MODEL_SUBDIRS) {
    const d = sub ? path.join(dir, sub) : dir;
    let names = [];
    try { names = fs.readdirSync(d); } catch (_) { continue; }
    const ggufs = names.filter((n) => /\.gguf$/i.test(n));
    const mm = ggufs.find((n) => /^mmproj/i.test(n));
    const mains = ggufs.filter((n) => !/^mmproj/i.test(n));
    if (mains.length && (!found || !found.main)) {
      const mainName = mains.find((n) => /q8_0/i.test(n)) || mains.sort()[0];
      found = Object.assign(found || {}, { dir: d, main: path.join(d, mainName) });
    }
    if (mm && (!found || !found.mmproj)) found = Object.assign(found || {}, { dir: d, mmproj: path.join(d, mm) });
    if (found && found.main && found.mmproj) break;
  }
  return found || {};
}
// 只检测用户“文稿/DSDiveXModel”中的 ASR 模型（VAD / 声纹随 App 内置，不在此检测）
function checkLocalModels() {
  const dir = localModelsDir();
  if (platform.isWin) {
    const f = findWinModels(dir);
    const missing = [];
    if (!f.main) missing.push('qwen3-asr/Qwen3-ASR-0.6B-*.gguf');
    if (!f.mmproj) missing.push('qwen3-asr/mmproj-*.gguf');
    return { dir, ok: missing.length === 0, missing, kind: 'gguf', main: f.main || '', mmproj: f.mmproj || '' };
  }
  const missing = LOCAL_MODEL_FILES.filter((rel) => { try { return !fs.existsSync(path.join(dir, rel)); } catch (_) { return true; } });
  return { dir, ok: missing.length === 0, missing, kind: 'mlx' };
}
function modelMissingMessage(mc) {
  const miss = mc && mc.missing && mc.missing.length ? `，缺少：${mc.missing.join('、')}` : '';
  if (platform.isWin) {
    return `未找到本地语音模型（${mc.dir}）${miss}。请下载 ASR 模型包 ${MODEL_PKG_NAME} 并解压到用户文稿文件夹 ${localModelExtractDir()}（解压后应得到 DSDiveXModel/qwen3-asr/*.gguf）`;
  }
  return `未找到本地语音模型（${mc.dir}）${miss}。请下载 ASR 模型包 ${MODEL_PKG_NAME} 并解压到用户文稿文件夹 ${localModelExtractDir()}（解压后应得到 DSDiveXModel/Qwen3-ASR-0.6B-bf16）`;
}

function ensureDock() {
  if (!platform.isMac) return;
  try {
    // macOS 在创建跨空间/全屏覆盖窗口后可能把进程切为 accessory（程序坞图标时有时无）；
    // 只在图标确实不可见时恢复 regular 并 show()，避免反复 show 触发屏幕参数事件。
    const visible = app.dock && typeof app.dock.isVisible === 'function' ? app.dock.isVisible() : true;
    if (visible) return;
    if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('regular');
    if (app.dock) app.dock.show();
  } catch (_) {}
}

function cfgPath() { return path.join(app.getPath('userData'), 'config.json'); }
function loadCfg() {
  const p = cfgPath();
  if (!fs.existsSync(p)) {
    for (const name of ['dsdivex-mac', 'Electron']) {
      const legacy = path.join(app.getPath('appData'), name, 'config.json');
      try {
        if (fs.existsSync(legacy)) {
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.copyFileSync(legacy, p);
          fs.chmodSync(p, 0o600);
          break;
        }
      } catch (_) {}
    }
  }
  let changed = false;
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    cfg = Object.assign({}, DEFAULT_CFG, raw);
    // migrate old defaults: 25 -> 50 steps, 长文输出 192 -> 2048 tokens, 6 -> 24 history window
    if (Number(cfg.maxSteps) === 25) { cfg.maxSteps = 50; changed = true; }
    if (Number(cfg.maxTokens) < 160 || (Number(cfg.maxTokens) <= 256 && cfg.maxTokensUserSet !== true)) {
      cfg.maxTokens = 2048; changed = true;
    }
    if (Number(cfg.historyLimit) === 6) { cfg.historyLimit = 24; changed = true; }
    try {
      const normalizedMcp = normalizeMcpServersText(cfg.mcpServers);
      if (normalizedMcp !== cfg.mcpServers) { cfg.mcpServers = normalizedMcp; changed = true; }
    } catch (_) {
      cfg.mcpServers = '{}'; changed = true;
    }
    // 截图延迟：推荐 100ms，可在高级选项调整（0–1000ms）；仅修正缺失/越界值
    if (cfg.settleMs == null || !Number.isFinite(Number(cfg.settleMs)) || Number(cfg.settleMs) < 0 || Number(cfg.settleMs) > 1000) { cfg.settleMs = 100; changed = true; }
    // 旧默认值迁移 300ms → 200ms → 100ms（只迁移一次；用户之后手动改过就不再动）
    if ((Number(cfg.settleMs) === 300 || Number(cfg.settleMs) === 200) && !cfg.settleMsUserSet) { cfg.settleMs = 100; changed = true; }
    // built-in task page removed
    if ('useTaskPage' in cfg) { delete cfg.useTaskPage; changed = true; }
    const rawTaskPrompt = String(cfg.taskPrompt || '');
    const taskPrompt = rawTaskPrompt.includes('仓库分拣终端') ? '' : normTaskPrompt(rawTaskPrompt);
    if (taskPrompt !== rawTaskPrompt) { cfg.taskPrompt = taskPrompt; changed = true; }
    if (cfg.asrProvider !== normAsrProvider(cfg.asrProvider)) { cfg.asrProvider = normAsrProvider(cfg.asrProvider); changed = true; }
    if (typeof cfg.listenEnabled !== 'boolean') { cfg.listenEnabled = cfg.listenEnabled !== false; changed = true; }
    if (typeof cfg.speakerFilterEnabled !== 'boolean') { cfg.speakerFilterEnabled = cfg.speakerFilterEnabled !== false; changed = true; }
    for (const key of ['userDecisionGateEnabled', 'userNoticePopupEnabled', 'userNoticeToastEnabled', 'userNoticeSoundEnabled']) {
      if (typeof cfg[key] !== 'boolean') { cfg[key] = true; changed = true; }
    }
    if (typeof cfg.userDecisionAutoAuthorize !== 'boolean') { cfg.userDecisionAutoAuthorize = false; changed = true; }
    if (cfg.userDecisionGateEnabled === false) { cfg.userDecisionAutoAuthorize = true; cfg.userDecisionGateEnabled = true; changed = true; }
    if (!['notify', 'ask', 'auto'].includes(cfg.userSaveLocationAction)) { cfg.userSaveLocationAction = 'notify'; changed = true; }
    if (!['notify', 'ask', 'auto'].includes(cfg.userSensitiveAction)) { cfg.userSensitiveAction = 'ask'; changed = true; }
    // 旧版 bridge 模式会把 voiceEnabled=false 写进配置；界面没有关闭语音的入口，自动恢复。
    if (cfg.voiceEnabled === false) { cfg.voiceEnabled = true; changed = true; }
    const speakerThreshold = Number(cfg.speakerThreshold);
    const thresholdVersionRaw = Number(cfg.speakerThresholdVersion);
    const thresholdVersion = Number.isFinite(thresholdVersionRaw) ? thresholdVersionRaw : 0;
    const oldDefaultThreshold = (thresholdVersion < 3 && Math.abs(speakerThreshold - 0.58) < 0.0001) ||
      (thresholdVersion < 4 && cfg.speakerThresholdUserSet !== true && Math.abs(speakerThreshold - 0.65) < 0.0001);
    if (!Number.isFinite(speakerThreshold) || speakerThreshold < 0.30 || speakerThreshold > 0.95 || oldDefaultThreshold) {
      cfg.speakerThreshold = DEFAULT_SPEAKER_THRESHOLD;
      changed = true;
    }
    if (thresholdVersion !== 4) { cfg.speakerThresholdVersion = 4; changed = true; }
  } catch (_) { cfg = Object.assign({}, DEFAULT_CFG); }
  if (changed) { try { fs.writeFileSync(p, JSON.stringify(cfg, null, 2)); fs.chmodSync(p, 0o600); } catch (_) {} }
}
function saveCfg(patch) {
  const prevAsr = asrSnapshot();
  const allowed = Object.keys(DEFAULT_CFG);
  const next = Object.assign({}, cfg);
  for (const k of allowed) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, k)) next[k] = patch[k];
  }
  for (const k of ['maxSteps', 'historyLimit', 'settleMs', 'maxTokens', 'planMaxTokens']) {
    const n = Number(next[k]);
    next[k] = Number.isFinite(n) ? Math.round(n) : DEFAULT_CFG[k];
  }
  next.maxSteps = Math.max(1, Math.min(200, next.maxSteps));
  next.maxTokens = Math.max(160, Math.min(8192, next.maxTokens));
  next.settleMs = Math.max(0, Math.min(1000, Math.round(Number(next.settleMs))));
  // 用户在设置里保存过截图延迟 → 之后不再被默认值迁移覆盖
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'settleMs')) next.settleMsUserSet = true;
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'maxTokens')) next.maxTokensUserSet = true;
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'speakerThreshold')) next.speakerThresholdUserSet = true;
  const t = Number(next.temperature);
  next.temperature = Number.isFinite(t) ? t : 0;
  next.customParams = String(next.customParams == null ? '' : next.customParams).slice(0, 8000);
  try { next.mcpServers = normalizeMcpServersText(next.mcpServers); }
  catch (e) { throw new Error('MCP 配置无效：' + (e && e.message || e)); }
  next.mock = !!next.mock;
  next.planEnabled = !!next.planEnabled;
  next.voiceEnabled = true;
  next.listenEnabled = next.listenEnabled !== false;
  next.speakerFilterEnabled = next.speakerFilterEnabled !== false;
  next.userDecisionGateEnabled = next.userDecisionGateEnabled !== false;
  next.userNoticePopupEnabled = next.userNoticePopupEnabled !== false;
  next.userNoticeToastEnabled = next.userNoticeToastEnabled !== false;
  next.userNoticeSoundEnabled = next.userNoticeSoundEnabled !== false;
  next.userDecisionAutoAuthorize = next.userDecisionAutoAuthorize === true;
  next.userSaveLocationAction = ['notify', 'ask', 'auto'].includes(next.userSaveLocationAction) ? next.userSaveLocationAction : 'notify';
  next.userSensitiveAction = ['notify', 'ask', 'auto'].includes(next.userSensitiveAction) ? next.userSensitiveAction : 'ask';
  next.userDecisionGateEnabled = true;
  next.speakerThreshold = Math.max(0.30, Math.min(0.95, Number(next.speakerThreshold) || DEFAULT_SPEAKER_THRESHOLD));
  next.permsOnboarded = !!next.permsOnboarded;
  next.taskPrompt = normTaskPrompt(next.taskPrompt);
  next.asrProvider = normAsrProvider(next.asrProvider);
  next.asrBaseUrl = String(next.asrBaseUrl == null ? '' : next.asrBaseUrl).trim().slice(0, 300);
  next.asrApiKey = String(next.asrApiKey == null ? '' : next.asrApiKey).trim().slice(0, 200);
  next.hotwordsEnabled = next.hotwordsEnabled !== false;
  next.hotwordsIncludeApps = next.hotwordsIncludeApps !== false;
  next.hotwordsExtra = String(next.hotwordsExtra == null ? '' : next.hotwordsExtra).slice(0, 2000);
  cfg = next;
  try {
    fs.mkdirSync(path.dirname(cfgPath()), { recursive: true });
    fs.writeFileSync(cfgPath(), JSON.stringify(cfg, null, 2));
  } catch (e) { console.error('save config failed', e); }
  if (agent) agent.updateConfig(cfg);
  if (agent && !agent.running) {
    const nextMaxSteps = Math.max(1, Number(cfg.maxSteps) || 50);
    if (Number(agent.statusObj && agent.statusObj.maxSteps) !== nextMaxSteps) {
      agent.setStatus({ maxSteps: nextMaxSteps });
    }
  }
  broadcast('config', publicCfg());
  updateTrayMenu();
  // ASR 引擎 / Key / URL 变化：服务运行中才自动重启语音进程使配置生效；无语音模式则关闭语音进程
  if (asrSnapshot() !== prevAsr && serviceOn) {
    if (voiceRestartTimer) { clearTimeout(voiceRestartTimer); voiceRestartTimer = null; }
    voiceStartSeq++; // 让仍在异步收集热词的旧启动请求失效
    if (bridge || normAsrProvider(cfg.asrProvider) === 'none' || cfg.listenEnabled === false || process.env.DSD_NO_VOICE) {
      try { if (voice) voice.stop(); } catch (_) {}
      lastVoiceState = { state: 'off', message: normAsrProvider(cfg.asrProvider) === 'none' ? '无语音模式（键入）' : '语音已关闭' };
      broadcast('voice', lastVoiceState);
      console.log('[voice] 已关闭语音监听（' + lastVoiceState.message + '）');
    } else if (voice) {
      try { voice.stop(); } catch (_) {}
      voiceRestartTimer = setTimeout(() => { voiceRestartTimer = null; startVoice(0); }, 1000);
      console.log('[voice] 配置变化，已重启语音监听');
    }
  }
  return publicCfg();
}
function publicCfg() { return Object.assign({}, cfg); }

// 当前生效的 ASR 配置（云端默认沿用主 API Key / Base URL；可单独覆盖）
function asrSnapshot() {
  const provider = normAsrProvider(cfg.asrProvider);
  const baseUrl = String(cfg.asrBaseUrl || '').trim() || String(cfg.baseUrl || '').trim() || 'https://api.deepseek.com';
  const apiKey = String(cfg.asrApiKey || '').trim() || String(cfg.apiKey || '').trim();
  return JSON.stringify({
    provider, baseUrl, apiKey,
    hotwordsEnabled: cfg.hotwordsEnabled !== false,
    hotwordsIncludeApps: cfg.hotwordsIncludeApps !== false,
    hotwordsExtra: String(cfg.hotwordsExtra || ''),
    speakerFilterEnabled: cfg.speakerFilterEnabled !== false,
    speakerThreshold: Number(cfg.speakerThreshold) || DEFAULT_SPEAKER_THRESHOLD,
  });
}
let voiceRestartTimer = null;
let voiceStartSeq = 0;

// 组装热词上下文：本机 App 名称（helper sysinfo）+ 内置开发者/系统词 + 用户附加，上限 180
async function collectHotwords(c, opts = {}) {
  let names = [];
  if (c.hotwordsEnabled !== false && c.hotwordsIncludeApps !== false && helper) {
    try {
      // 每次启动语音（含 App 启动）都重新向 helper 扫描一次已安装 App 列表，自动并入热词
      const info = await helper.sysinfo();
      names = ((info && info.installed) || []).map((a) => a && a.name).filter(Boolean);
      if (opts.log) console.log(`[hotwords] 启动自动检测本机 App 列表：${names.length} 个，已加入热词`);
    } catch (e) {
      if (opts.log) console.log('[hotwords] 启动自动检测 App 列表失败：' + (e && e.message || e));
    }
  }
  return buildHotwords({
    installedNames: names,
    extra: c.hotwordsExtra,
    enabled: c.hotwordsEnabled !== false,
    includeApps: c.hotwordsIncludeApps !== false,
    limit: HOTWORD_LIMIT,
  });
}

async function startVoice(muteMs) {
  if (!voice || bridge || !serviceOn || normAsrProvider(cfg.asrProvider) === 'none') return;
  const seq = ++voiceStartSeq;
  let asr;
  try { asr = JSON.parse(asrSnapshot()); } catch (_) { asr = { provider: platform.localAsrProvider(), baseUrl: 'https://api.deepseek.com', apiKey: '' }; }
  if (asr.provider !== 'deepseek') {
    const mc = checkLocalModels();
    if (!mc.ok) {
      const msg = modelMissingMessage(mc);
      console.log('[models] ' + msg);
      try { if (agent) agent.log(msg, 'warn'); } catch (_) {}
      lastVoiceState = { state: 'error', message: '未找到语音模型包，请解压到 ' + mc.dir };
      broadcast('voice', lastVoiceState);
      updateTrayMenu();
      return;
    }
    if (asr.provider === 'qwen3vulkan' && !platform.firstExisting(platform.llamaServerCandidates(path.join(__dirname)))) {
      const msg = '未找到 llama-server（Vulkan 语音后端）：请确认 native/llama-vulkan/llama-server.exe 存在，或设置环境变量 DSD_LLAMA_SERVER';
      console.log('[models] ' + msg);
      try { if (agent) agent.log(msg, 'warn'); } catch (_) {}
      lastVoiceState = { state: 'error', message: '缺少 llama-server（Vulkan 语音后端）' };
      broadcast('voice', lastVoiceState);
      updateTrayMenu();
      return;
    }
    const hw = await collectHotwords(cfg, { log: true });
    if (seq !== voiceStartSeq) return;
    asr.hotwords = hw.context;
    asr.hotwordCount = hw.terms.length;
    console.log(`[voice] 热词 ${hw.terms.length}/${hw.limit}（App ${hw.counts.apps} / 内置 ${hw.counts.dev + hw.counts.sys} / 附加 ${hw.counts.extra}）${hw.truncated ? `，超出上限已截断 ${hw.truncated} 条` : ''}`);
  }
  if (voice.running) return;
  voiceModelLoading = true;
  try {
    voice.start({
      muteMs: Math.max(0, Math.round(Number(muteMs) || 0)), asr,
      startPaused: cfg.listenEnabled === false,
      speaker: {
        enabled: cfg.speakerFilterEnabled !== false,
        threshold: Number(cfg.speakerThreshold) || DEFAULT_SPEAKER_THRESHOLD,
        profilePath: path.join(app.getPath('userData'), 'speaker-profile.json'),
      },
    });
  }
  catch (e) { console.error('voice start failed', e); }
}

function voiceConfigured() {
  // 托盘菜单项是否显示只取决于“是否配置了语音模型”；监听开关负责 checked 状态与启停，不能反过来隐藏自己。
  return normAsrProvider(cfg.asrProvider) !== 'none' && !process.env.DSD_NO_VOICE && !bridge;
}
// 语音实际不可用（缺模型/缺 Vulkan 后端/worker 报错等）：托盘“监听”灰显且不勾选。
function voiceUnavailable() {
  return !voiceConfigured() || lastVoiceState.state === 'error';
}

async function setVoiceListening(enabled) {
  const next = !!enabled;
  saveCfg({ listenEnabled: next });
  if (!voiceConfigured()) { updateTrayMenu(); return; }
  if (next) {
    // “监听”只控制语音；服务未启动时保存偏好，不擅自启动 Agent/光边。
    if (!serviceOn) {
      lastVoiceState = { state: 'off', message: '服务未启动（监听已勾选）' };
      broadcast('voice', lastVoiceState);
      updateTrayMenu();
      return;
    }
    if (voice && voice.running) {
      const sent = voice.setListening(true);
      if (sent) {
        lastVoiceState = voiceModelLoading
          ? { state: 'starting', message: '等待语音模型加载…' }
          : { state: 'starting', message: '恢复语音监听…' };
        broadcast('voice', lastVoiceState);
        updateTrayMenu();
        return;
      } else {
        await startVoice(0);
      }
    } else {
      lastVoiceState = { state: 'starting', message: '监听启动中…' };
      broadcast('voice', lastVoiceState);
      try { await startVoice(0); } catch (e) { console.error('[voice] resume failed', e); }
    }
  } else {
    // 取消“监听”只停止麦克风采集与音频处理；语音模型、worker、服务和 Agent 保持运行。
    if (voiceRestartTimer) { clearTimeout(voiceRestartTimer); voiceRestartTimer = null; }
    const paused = !!(voice && voice.running && voice.setListening(false));
    if (!paused && voice && !voice.running) voiceStartSeq++;
    if (!paused && voice && voice.running) {
      // 兼容不支持控制管道的旧 worker，正常版本不会走到这里。
      try { voice.stop(); } catch (_) {}
    }
    lastVoiceState = { state: 'off', message: paused ? '监听已关闭（语音模型保持加载）' : '监听已关闭' };
    broadcast('voice', lastVoiceState);
  }
  updateTrayMenu();
}

async function handleVoiceControlCommand(text) {
  const intent = voiceControlIntent(text);
  if (!intent) return false;
  try { if (agent) agent.log(`[语音控制] ${intent === 'stop' ? '停止监听' : '开启监听'}`, 'user'); } catch (_) {}
  if (intent === 'stop') {
    await setVoiceListening(false);
    return true;
  }
  if (intent === 'start') {
    await setVoiceListening(true);
    return true;
  }
  return false;
}

function broadcast(channel, payload) {
  for (const w of [settingsWin, indicatorWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function setLatestAgentArtifact(artifact) {
  if (!artifact || !artifact.path) {
    latestAgentArtifact = null;
    broadcast('artifact', null);
    return;
  }
  const resolved = path.resolve(String(artifact.path));
  if (!fs.existsSync(resolved)) {
    latestAgentArtifact = null;
    broadcast('artifact', null);
    return;
  }
  latestAgentArtifact = {
    kind: String(artifact.kind || 'file').slice(0, 24),
    path: resolved,
    name: String(artifact.name || path.basename(resolved)).slice(0, 240),
    createdAt: Number(artifact.createdAt) || Date.now(),
  };
  broadcast('artifact', latestAgentArtifact);
}

function sameFsPath(a, b) {
  const norm = (p) => platform.isWin ? path.resolve(String(p || '')).toLowerCase() : path.resolve(String(p || ''));
  return norm(a) === norm(b);
}

function sendSettingsView(view) {
  if (!view || !settingsWin || settingsWin.isDestroyed()) return;
  try { settingsWin.webContents.send('show-view', view); } catch (_) {}
}

function sendUserRequestToSettings(request) {
  if (!request || !settingsWin || settingsWin.isDestroyed() || settingsWin.webContents.isLoading()) return;
  try { settingsWin.webContents.send('user-request', request); } catch (_) {}
}

function sendUserResolvedToSettings(response) {
  if (!response || !settingsWin || settingsWin.isDestroyed() || settingsWin.webContents.isLoading()) return;
  try { settingsWin.webContents.send('user-resolved', response); } catch (_) {}
}

function clearUserNotifications() {
  hideConfirmToast();
  for (const notice of activeUserNotifications) {
    try { notice.close(); } catch (_) {}
  }
  activeUserNotifications.clear();
}

function clearAgentNotices() {
  for (const notice of activeAgentNotices) {
    try { notice.close(); } catch (_) {}
  }
  activeAgentNotices.clear();
}

function confirmToastDisplay() {
  let cursor = null;
  try { cursor = screen.getCursorScreenPoint(); } catch (_) {}
  if (cursor) {
    try {
      const nearest = screen.getDisplayNearestPoint(cursor);
      if (nearest) return nearest;
    } catch (_) {}
  }
  return screen.getPrimaryDisplay();
}

function positionConfirmToast() {
  if (!confirmToastWin || confirmToastWin.isDestroyed()) return;
  const area = confirmToastDisplay().workArea;
  const margin = 18;
  const x = Math.round(area.x + area.width - CONFIRM_TOAST_WIDTH - margin);
  const y = Math.round(area.y + area.height - CONFIRM_TOAST_HEIGHT - margin);
  confirmToastWin.setBounds({ x, y, width: CONFIRM_TOAST_WIDTH, height: CONFIRM_TOAST_HEIGHT }, false);
}

function revealConfirmToast() {
  if (!confirmToastState || !confirmToastReady || !confirmToastWin || confirmToastWin.isDestroyed()) return;
  try {
    positionConfirmToast();
    confirmToastWin.setAlwaysOnTop(true, 'pop-up-menu');
    confirmToastWin.showInactive();
    confirmToastWin.moveTop();
  } catch (_) {}
}

function createConfirmToastWindow() {
  if (confirmToastWin && !confirmToastWin.isDestroyed()) return true;
  try {
    confirmToastReady = false;
    confirmToastWin = new BrowserWindow({
      width: CONFIRM_TOAST_WIDTH, height: CONFIRM_TOAST_HEIGHT,
      show: false, paintWhenInitiallyHidden: true, frame: false, transparent: true,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false, focusable: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'confirm-toast-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
      },
    });
    try { confirmToastWin.setAlwaysOnTop(true, 'pop-up-menu'); } catch (_) {}
    try { confirmToastWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
    ensureDock();
    confirmToastWin.webContents.on('did-finish-load', () => {
      confirmToastReady = false;
      if (confirmToastState && confirmToastWin && !confirmToastWin.isDestroyed()) {
        try { confirmToastWin.webContents.send('confirm-toast:state', confirmToastState); } catch (_) {}
      }
    });
    confirmToastWin.on('closed', () => {
      confirmToastWin = null;
      confirmToastReady = false;
    });
    confirmToastWin.loadFile(path.join(__dirname, 'src', 'confirm-toast.html'));
    return true;
  } catch (e) {
    console.error('[confirm-toast] create failed', e);
    confirmToastWin = null;
    confirmToastReady = false;
    return false;
  }
}

function presentConfirmToast(request) {
  if (!request) return false;
  const manualReturn = request.reason === 'manual_return';
  confirmToastState = {
    id: String(request.id || ''),
    title: manualReturn ? 'DSDiveX 等待你回来继续' : 'DSDiveX 需要你的确认',
    prompt: String(manualReturn
      ? '请自行完成操作；完成后打开 DSDiveX 点击“我已完成，继续”，或直接说“已完成/继续”。'
      : (request.prompt || '任务正在等待你的决定')).slice(0, 260),
    detail: String(request.detail || (request.tool ? '操作：' + request.tool : '')).slice(0, 180),
    manualReturn,
  };
  if (!confirmToastWin || confirmToastWin.isDestroyed()) {
    if (!createConfirmToastWindow()) return false;
  } else if (confirmToastReady) {
    try { confirmToastWin.webContents.send('confirm-toast:state', confirmToastState); } catch (_) {}
    revealConfirmToast();
  }
  if (cfg.userNoticeSoundEnabled !== false) {
    try { shell.beep(); } catch (_) {}
  }
  return true;
}

function hideConfirmToast() {
  confirmToastState = null;
  if (!confirmToastWin || confirmToastWin.isDestroyed()) return;
  try { confirmToastWin.hide(); } catch (_) {}
}

function destroyConfirmToast() {
  confirmToastState = null;
  confirmToastReady = false;
  if (confirmToastWin && !confirmToastWin.isDestroyed()) {
    try { confirmToastWin.destroy(); } catch (_) {}
  }
  confirmToastWin = null;
}

function bringMainWindowToFront() {
  const win = openSettingsWindow();
  if (!win || win.isDestroyed()) return win;
  try {
    const wasTop = win.isAlwaysOnTop();
    if (win.isMinimized()) win.restore();
    win.show();
    win.moveTop();
    if (!wasTop) win.setAlwaysOnTop(true, 'floating');
    win.focus();
    if (!wasTop) {
      if (mainWindowTopPulseTimer) clearTimeout(mainWindowTopPulseTimer);
      mainWindowTopPulseTimer = setTimeout(() => {
        mainWindowTopPulseTimer = null;
        if (win && !win.isDestroyed()) { try { win.setAlwaysOnTop(false); } catch (_) {} }
      }, 420);
    }
  } catch (_) {}
  return win;
}

function openPendingAgentRequestInMain() {
  const current = pendingAgentUserRequest;
  if (!current) return;
  hideConfirmToast();
  const win = bringMainWindowToFront();
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) sendUserRequestToSettings(current);
}

async function handleConfirmToastAction(action, requestId) {
  const current = pendingAgentUserRequest;
  if (!current || (requestId && String(requestId) !== String(current.id))) return { ok: false, error: 'stale_user_request' };
  if (action === 'open') {
    openPendingAgentRequestInMain();
    return { ok: true };
  }
  if (action !== 'approve' && action !== 'deny') return { ok: false, error: 'invalid_action' };
  if (!agent) return { ok: false, error: 'agent_not_ready' };
  const result = await agent.resolveUserRequest({
    id: current.id,
    decision: action,
    text: action === 'approve' ? '允许' : '拒绝',
    source: 'toast',
  });
  if (result && result.ok) hideConfirmToast();
  return result;
}

function presentNativeUserRequestFallback(request) {
  try {
    if (!Notification.isSupported()) return;
    const manualReturn = request.reason === 'manual_return';
    const notice = new Notification({
      title: 'DSDiveX 需要你的确认',
      body: String(manualReturn ? '请自行完成操作；完成后打开 DSDiveX 点击“我已完成，继续”，或直接说“已完成/继续”。' : (request.prompt || '任务正在等待你的决定')).slice(0, 180),
      icon: APP_ICON,
      silent: cfg.userNoticeSoundEnabled === false,
    });
    notice.on('click', () => openPendingAgentRequestInMain());
    notice.on('close', () => activeUserNotifications.delete(notice));
    notice.on('failed', () => activeUserNotifications.delete(notice));
    activeUserNotifications.add(notice);
    notice.show();
  } catch (_) {}
}

function presentAgentNotice(notice) {
  if (!notice || !notice.message) return;
  const outputOnly = notice.channel === 'output' || notice.kind === 'auto_approved';
  if (outputOnly) {
    // 自动审批显示在顶部指示窗的输出气泡位置，作为黄色悬浮提示条；不进入主窗口、不发系统吐司。
    if (indicatorWin && !indicatorWin.isDestroyed() && !indicatorWin.webContents.isLoading()) {
      try { indicatorWin.webContents.send('notice', notice); } catch (_) {}
    }
    return;
  }
  if (cfg.userNoticePopupEnabled !== false && settingsWin && !settingsWin.isDestroyed() && !settingsWin.webContents.isLoading()) {
    try { settingsWin.webContents.send('notice', notice); } catch (_) {}
  }
  if (cfg.userNoticeToastEnabled === false) return;
  try {
    if (!Notification.isSupported()) return;
    const toast = new Notification({
      title: String(notice.title || 'DSDiveX 提示').slice(0, 80),
      body: String(notice.message || '').slice(0, 240),
      icon: APP_ICON,
      silent: cfg.userNoticeSoundEnabled === false,
    });
    toast.on('close', () => activeAgentNotices.delete(toast));
    toast.on('failed', () => activeAgentNotices.delete(toast));
    activeAgentNotices.add(toast);
    toast.show();
  } catch (_) {}
}

function presentAgentUserRequest(request, showToast = true) {
  if (!request) return;
  pendingAgentUserRequest = request;
  const manualReturn = request.reason === 'manual_return';
  if (manualReturn && showToast && settingsWin && !settingsWin.isDestroyed()) {
    try { settingsWin.minimize(); } catch (_) {}
  }
  // 吐司本身已经提供“允许 / 打开软件 / 拒绝”，成功显示后不再自动拉起主窗口。
  // 只有点击吐司主体或“打开软件”时才打开确认卡片；没有吐司时才走弹窗/系统通知渠道。
  let confirmToastShown = false;
  if (showToast && cfg.userNoticeToastEnabled !== false) {
    clearUserNotifications();
    confirmToastShown = presentConfirmToast(request);
    if (!confirmToastShown) presentNativeUserRequestFallback(request);
  }
  const showPopup = !confirmToastShown && (!showToast || (!manualReturn && cfg.userNoticePopupEnabled !== false));
  if (showPopup) {
    openSettingsWindow();
    sendUserRequestToSettings(request);
  }
}

function openSettingsWindow(view) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    try { if (settingsWin.isMinimized()) settingsWin.restore(); settingsWin.show(); settingsWin.focus(); } catch (_) {}
    if (view) sendSettingsView(view);
    if (pendingAgentUserRequest) sendUserRequestToSettings(pendingAgentUserRequest);
    return settingsWin;
  }
  pendingSettingsView = view || null;
  settingsWin = new BrowserWindow({
    width: 1040, height: 760, minWidth: 900, minHeight: 580,
    ...appWindowChromeOptions(),
    title: 'DSDiveX',
    icon: APP_ICON,
    backgroundColor: '#0a0c12',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  settingsWin.webContents.once('did-finish-load', () => {
    const target = pendingSettingsView;
    pendingSettingsView = null;
    if (target) sendSettingsView(target);
    if (pendingAgentUserRequest) sendUserRequestToSettings(pendingAgentUserRequest);
  });
  settingsWin.loadFile(path.join(__dirname, 'src', 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
  return settingsWin;
}

function openDeveloperWindow() {
  if (developerWin && !developerWin.isDestroyed()) {
    try {
      if (developerWin.isMinimized()) developerWin.restore();
      developerWin.show();
      developerWin.focus();
    } catch (_) {}
    return { ok: true, focused: true };
  }
  developerWin = new BrowserWindow({
    width: 720, height: 650, minWidth: 620, minHeight: 540,
    ...appWindowChromeOptions(),
    title: 'DSDiveX · 开发者选项',
    icon: APP_ICON,
    backgroundColor: '#090b11',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'developer-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false,
    },
  });
  developerWin.once('ready-to-show', () => {
    try { developerWin.show(); developerWin.focus(); } catch (_) {}
  });
  developerWin.loadFile(path.join(__dirname, 'src', 'developer.html'));
  developerWin.on('closed', () => { developerWin = null; });
  return { ok: true, created: true };
}

function minimizeSettingsForRun() {
  if (bridge) return;
  try {
    if (settingsWin && !settingsWin.isDestroyed() && !settingsWin.isMinimized()) settingsWin.minimize();
  } catch (_) {}
}

function createIndicatorWindow() {
  const b = screen.getPrimaryDisplay().bounds;
  const x = Math.round(b.x + (b.width - IND) / 2);
  const y = Math.round(b.y + 8);
  indicatorWin = new BrowserWindow({
    width: IND, height: IND, x, y,
    title: 'DSDiveX 运行指示',
    frame: false, transparent: true, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, focusable: false, acceptFirstMouse: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  indicatorWin.setIgnoreMouseEvents(true);
  platform.applyOverlay(indicatorWin);
  indicatorWin.loadFile(path.join(__dirname, 'src', 'indicator.html'));
  indicatorWin.on('closed', () => { indicatorWin = null; });
}

function trayMenuOptions() {
  return {
    serviceOn,
    voiceConfigured: voiceConfigured(),
    voiceUnavailable: voiceUnavailable(),
    listenEnabled: cfg.listenEnabled !== false,
    onToggleService: () => serviceOn ? stopService() : startService(),
    onToggleListen: (checked) => setVoiceListening(checked),
    onOpen: () => openSettingsWindow(),
    onPermissions: () => openPermissionsWindow(true),
    onQuit: () => app.quit(),
  };
}

function trayMenuModelNow() {
  return buildTrayMenuModel({
    serviceOn,
    voiceConfigured: voiceConfigured(),
    voiceUnavailable: voiceUnavailable(),
    listenEnabled: cfg.listenEnabled !== false,
  });
}

function updateTrayMenu() {
  const model = trayMenuModelNow();
  trayMenuState = model;
  try {
    if (tray) tray.setToolTip('DSDiveX · ' + (serviceOn ? (cfg.listenEnabled === false ? '监听已关闭' : '服务运行中') : '服务未启动'));
  } catch (_) {}
  try {
    if (trayMenuWin && !trayMenuWin.isDestroyed()) {
      trayMenuReady = false;
      trayMenuWin.webContents.send('tray:state', model);
    }
  } catch (_) {}
}

function hideTrayMenu() {
  trayMenuOpen = false;
  trayMenuPendingBounds = null;
  if (trayMenuRevealTimer) { clearTimeout(trayMenuRevealTimer); trayMenuRevealTimer = null; }
  if (!trayMenuWin || trayMenuWin.isDestroyed() || trayMenuHiding) return;
  if (!trayMenuOnscreen) return;
  trayMenuHiding = true;
  try {
    // 从当前透明度自然渐隐；动画完成后再停到屏幕外，下一次显示不会触发 Windows 首显淡入。
    trayMenuWin.blur();
    const win = trayMenuWin;
    animateTrayMenuOpacity(0, TRAY_MENU_FADE_MS, () => {
      trayMenuHiding = false;
      if (!trayMenuOpen && trayMenuWin === win && !win.isDestroyed()) {
        try { win.setBounds(trayMenuParkingBounds(), false); } catch (_) {}
        trayMenuOnscreen = false;
      }
    });
  } catch (_) {}
}

function stopTrayMenuOpacityAnimation() {
  if (trayMenuOpacityTimer) {
    clearInterval(trayMenuOpacityTimer);
    trayMenuOpacityTimer = null;
  }
}

function setTrayMenuOpacity(value) {
  trayMenuOpacity = Math.max(0, Math.min(1, Number(value) || 0));
  try {
    if (trayMenuWin && !trayMenuWin.isDestroyed()) trayMenuWin.setOpacity(trayMenuOpacity);
  } catch (_) {}
}

function animateTrayMenuOpacity(target, duration, done) {
  stopTrayMenuOpacityAnimation();
  const win = trayMenuWin;
  const from = trayMenuOpacity;
  const to = Math.max(0, Math.min(1, Number(target) || 0));
  if (!win || win.isDestroyed() || duration <= 0 || Math.abs(to - from) < 0.001) {
    setTrayMenuOpacity(to);
    try { if (done) done(); } catch (_) {}
    return;
  }
  const started = Date.now();
  trayMenuOpacityTimer = setInterval(() => {
    if (trayMenuWin !== win || win.isDestroyed()) {
      stopTrayMenuOpacityAnimation();
      return;
    }
    const t = Math.min(1, (Date.now() - started) / duration);
    const eased = t * t * (3 - 2 * t);
    setTrayMenuOpacity(from + (to - from) * eased);
    if (t >= 1) {
      stopTrayMenuOpacityAnimation();
      try { if (done) done(); } catch (_) {}
    }
  }, 16);
}

function trayMenuParkingBounds() {
  let left = 0;
  try { left = Math.min(...screen.getAllDisplays().map((d) => d.workArea.x)); } catch (_) {}
  return { x: left - 256, y: 0, width: 192, height: 198 };
}

function cursorIsOverTrayIcon() {
  try {
    const point = screen.getCursorScreenPoint();
    const bounds = tray && tray.getBounds ? tray.getBounds() : null;
    if (!bounds) return false;
    return point.x >= bounds.x - 6 && point.x <= bounds.x + bounds.width + 6 &&
      point.y >= bounds.y - 6 && point.y <= bounds.y + bounds.height + 6;
  } catch (_) { return false; }
}

function prewarmTrayMenuWindow() {
  if (!trayMenuWin || trayMenuWin.isDestroyed() || trayMenuWin.isVisible()) return;
  try {
    trayMenuOnscreen = false;
    setTrayMenuOpacity(1);
    trayMenuWin.setBounds(trayMenuParkingBounds(), false);
    trayMenuWin.showInactive();
    // 给 Windows 完成屏幕外的首显过渡留出时间，之后移入可见区时不会再淡入。
    trayMenuPrewarmedUntil = Date.now() + 140;
  } catch (_) {}
}

function positionTrayMenu(bounds) {
  const model = trayMenuState || trayMenuModelNow();
  let b = bounds;
  if (!b || !Number.isFinite(Number(b.x)) || !Number.isFinite(Number(b.y))) {
    try { b = tray && tray.getBounds ? tray.getBounds() : null; } catch (_) { b = null; }
  }
  if (!b) b = { x: 0, y: 0, width: 24, height: 24 };
  const point = { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  let workArea;
  try { workArea = screen.getDisplayNearestPoint(point).workArea; }
  catch (_) { workArea = { x: 0, y: 0, width: 1920, height: 1080 }; }
  let x = platform.isMac
    ? Math.round(b.x + b.width / 2 - model.width / 2)
    : Math.round(b.x + b.width / 2 - model.width + 14);
  let y = platform.isMac
    ? Math.round(b.y + b.height + 4)
    : Math.round(b.y - model.height);
  if (!platform.isMac && y < workArea.y) y = Math.round(b.y + b.height + 4);
  x = Math.max(workArea.x, Math.min(workArea.x + workArea.width - model.width, x));
  y = Math.max(workArea.y, Math.min(workArea.y + workArea.height - model.height, y));
  return { x, y, width: model.width, height: model.height };
}

function revealTrayMenu(bounds) {
  if (!trayMenuOpen || !trayMenuWin || trayMenuWin.isDestroyed()) return;
  const model = trayMenuModelNow();
  const changed = JSON.stringify(model) !== JSON.stringify(trayMenuState);
  trayMenuState = model;
  if (changed) {
    trayMenuPendingBounds = bounds;
    trayMenuReady = false;
    try { trayMenuWin.webContents.send('tray:state', model); } catch (_) {}
    return;
  }
  if (!trayMenuReady) { trayMenuPendingBounds = bounds; return; }
  if (!trayMenuWin.isVisible()) prewarmTrayMenuWindow();
  const prewarmWait = Math.max(0, trayMenuPrewarmedUntil - Date.now());
  if (prewarmWait > 0) {
    trayMenuPendingBounds = bounds;
    if (trayMenuRevealTimer) clearTimeout(trayMenuRevealTimer);
    trayMenuRevealTimer = setTimeout(() => {
      trayMenuRevealTimer = null;
      if (trayMenuOpen && trayMenuPendingBounds) revealTrayMenu(trayMenuPendingBounds);
    }, prewarmWait + 8);
    return;
  }
  trayMenuPendingBounds = null;
  const box = positionTrayMenu(bounds);
  try {
    stopTrayMenuOpacityAnimation();
    trayMenuHiding = false;
    const wasOnscreen = trayMenuOnscreen;
    if (!wasOnscreen) setTrayMenuOpacity(0);
    trayMenuWin.setBounds(box, false);
    trayMenuOnscreen = true;
    trayMenuRevealGuardUntil = Date.now() + 180;
    trayMenuWin.focus();
    animateTrayMenuOpacity(1, TRAY_MENU_FADE_MS);
  } catch (_) {}
}

function createTrayMenuWindow() {
  if (!platform.isWin) return; // 仅 Windows 使用自绘托盘菜单；macOS 走原生菜单
  if (trayMenuWin && !trayMenuWin.isDestroyed()) return;
  try {
    trayMenuReady = false;
    trayMenuOnscreen = false;
    trayMenuOpacity = 1;
    trayMenuWin = new BrowserWindow({
      width: 192, height: 198,
      show: false, paintWhenInitiallyHidden: true, frame: false, transparent: true, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'tray-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
      },
    });
    try { trayMenuWin.setAlwaysOnTop(true, 'pop-up-menu'); } catch (_) {}
    try { trayMenuWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
    trayMenuWin.on('blur', () => {
      if (trayMenuHiding) return;
      if (Date.now() < trayMenuRevealGuardUntil && cursorIsOverTrayIcon()) return;
      // 第二次右键托盘时，blur 会先于 right-click 到达；标记本次点击，避免刚隐藏又重开。
      if (trayMenuOpen && cursorIsOverTrayIcon()) trayMenuIgnoreOpenUntil = Date.now() + 300;
      hideTrayMenu();
    });
    trayMenuWin.on('closed', () => {
      if (trayMenuRevealTimer) { clearTimeout(trayMenuRevealTimer); trayMenuRevealTimer = null; }
      stopTrayMenuOpacityAnimation();
      trayMenuWin = null; trayMenuReady = false; trayMenuOpen = false; trayMenuHiding = false;
      trayMenuOnscreen = false; trayMenuOpacity = 1;
    });
    trayMenuWin.webContents.on('did-finish-load', () => {
      trayMenuReady = false;
      prewarmTrayMenuWindow();
      console.log('[tray] 自绘菜单已在屏幕外完成预热，等待首帧绘制');
      if (trayMenuState && trayMenuWin && !trayMenuWin.isDestroyed()) {
        try { trayMenuWin.webContents.send('tray:state', trayMenuState); } catch (_) {}
      }
    });
    trayMenuWin.loadFile(path.join(__dirname, 'src', 'tray-menu.html'));
  } catch (e) {
    console.error('tray menu window create failed', e);
    trayMenuWin = null;
    trayMenuReady = false;
  }
}

function showTrayMenu(bounds) {
  // macOS 使用系统原生菜单：不创建自绘窗口（避免启动时误弹小窗），点图标开主窗口、右键出菜单
  if (platform.isMac) {
    try {
      if (tray) tray.popUpContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(trayMenuOptions())));
    } catch (_) {}
    return;
  }
  if (Date.now() < trayMenuIgnoreOpenUntil) {
    trayMenuIgnoreOpenUntil = 0;
    return;
  }
  if (trayMenuOpen) {
    hideTrayMenu();
    return;
  }
  trayMenuOpen = true;
  trayMenuPendingBounds = bounds;
  if (trayMenuWin && !trayMenuWin.isDestroyed()) {
    if (trayMenuReady) revealTrayMenu(bounds);
    return;
  }
  createTrayMenuWindow();
  if (trayMenuWin && !trayMenuWin.isDestroyed()) return;
  trayMenuOpen = false;
  trayMenuPendingBounds = null;
  // 自绘窗口创建失败时退回系统菜单，保证托盘仍可操作。
  try {
    const menu = Menu.buildFromTemplate(buildTrayMenuTemplate(trayMenuOptions()));
    tray.popUpContextMenu(menu);
  } catch (_) {}
}

function createTray() {
  if (tray && !tray.isDestroyed()) return; // 只创建一个托盘图标（重复调用不会叠加）
  try {
    // 菜单栏图标：macOS 用四向箭头模板图（Template 自动适配深浅色菜单栏）；
    // Windows 托盘用彩色应用图标（模板图是 18px 黑白透明图，在任务栏通知区里几乎看不清/变空白）
    let img = nativeImage.createEmpty();
    const iconDir = path.join(__dirname, 'assets', 'icons');
    const candidates = platform.isWin
      ? ['tray-win.png', 'app-icon-512.png']
      : ['tray-arrowTemplate.png', 'tray-arrowTemplate@2x.png'];
    for (const name of candidates) {
      const p = path.join(iconDir, name);
      try {
        if (!fs.existsSync(p)) continue;
        const i = nativeImage.createFromPath(p);
        if (i.isEmpty()) continue;
        img = platform.isWin && name === 'app-icon-512.png' ? i.resize({ width: 32, height: 32, quality: 'best' }) : i;
        if (platform.isMac) img.setTemplateImage(true);
        break;
      } catch (_) {}
    }
    if (img.isEmpty()) {
      // 缺图标时退回内置应用图标（避免 Tray(空图) 在通知区留下空白占位）
      img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icons', 'app-icon-512.png'));
      if (img.isEmpty()) return;
      img = img.resize({ width: platform.isWin ? 32 : 18, height: platform.isWin ? 32 : 18, quality: 'best' });
      if (platform.isMac) img.setTemplateImage(true);
    }
    tray = new Tray(img);
    if (platform.isWin) createTrayMenuWindow();
    tray.on('click', () => {
      // macOS：点击菜单栏图标弹出系统原生菜单（不再直接打开主窗口）
      if (platform.isMac) { showTrayMenu(); return; }
      trayMenuIgnoreOpenUntil = 0; hideTrayMenu(); openSettingsWindow();
    });
    if (!platform.isMac) tray.on('double-click', () => openSettingsWindow());
    tray.on('right-click', (_event, bounds) => showTrayMenu(bounds));
    updateTrayMenu();
  } catch (e) { console.error('tray create failed', e); }
}

function openPermissionsWindow(force) {
  if (permWin && !permWin.isDestroyed()) { try { permWin.show(); permWin.focus(); } catch (_) {} return; }
  permWin = new BrowserWindow({
    width: 600, height: 470, minWidth: 520, minHeight: 430,
    ...appWindowChromeOptions(),
    title: 'DSDiveX · 权限检查',
    icon: APP_ICON,
    backgroundColor: '#0a0c12',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  // 托盘菜单打开的是“权限检查”，必须保持可见；首次启动的授权引导才在全部就绪后自动关闭。
  permWin.loadFile(path.join(__dirname, 'src', 'permissions.html'), { query: { inspect: force ? '1' : '0' } });
  permWin.on('closed', () => { permWin = null; });
  if (force) console.log('[perms] manual open');
}

// AX / input-monitoring status can only be queried by the native helper. If the helper
// fails to start (e.g. binary built for a newer macOS, see issue #1), report the failure
// instead of silently pretending the permissions are simply not granted.
async function helperPerms() {
  try {
    const t = await helper.perms();
    return { ax: !!t.ax, sr: !!t.screen, listen: !!t.listen, error: null };
  } catch (e) {
    const msg = String((e && e.message) || e || 'helper unavailable');
    console.error('[perms] helper query failed:', msg);
    return { ax: false, sr: false, listen: false, error: msg };
  }
}

async function getAllPerms() {
  // 平台适配：macOS 读 TCC 状态；Windows 返回 granted（真实限制是 UIPI，由 helper 自检）
  const screenStatus = platform.mediaStatus('screen');
  const micStatus = platform.mediaStatus('microphone');
  const hp = await helperPerms();
  const ax = hp.ax, sr = hp.sr, listen = hp.listen;
  const screen = screenStatus === 'granted' || sr;
  const asrNone = normAsrProvider(cfg.asrProvider) === 'none';
  const mic = asrNone ? true : micStatus === 'granted';
  return { screen, ax, listen, mic, all: screen && ax && listen && mic && !hp.error, helperError: hp.error, raw: { screenStatus, micStatus, sr, ax, listen, helperError: hp.error } };
}

async function requestPerm(which) {
  try {
    if (which === 'mic' || which === 'all') { try { await platform.askMediaAccess('microphone'); } catch (_) {} }
    if (which !== 'mic') { try { await helper.requestPerms(); } catch (_) {} }
    platform.openPermissionSettings(which);
  } catch (e) { console.error('[perms] request failed', e); }
  return getAllPerms();
}

// ---------- 服务生命周期（主窗口顶部「启动服务 / 停止服务」） ----------
// 覆盖层置顶守护（仅 Windows）：任务栏 Shell_TrayWnd 也是置顶窗口，且会在本进程新建其它置顶窗口
// （如顶部指示窗）或任务栏自身刷新时重新排到置顶带最前，把光边压到任务栏下面（底部被遮住）。
// 服务运行期间每秒把可见的光边 / 指示窗 / 标注层重新提到置顶带最前（moveTop，不抢焦点）。
let overlayKeeper = null;
function raiseOverlays() {
  try { if (glow && Array.isArray(glow.recs)) for (const r of glow.recs) platform.raiseOverlay(r.win); } catch (_) {}
  try { platform.raiseOverlay(indicatorWin); } catch (_) {}
  try { if (annotation && annotation.win) platform.raiseOverlay(annotation.win); } catch (_) {}
}
function startOverlayKeeper() {
  if (!platform.isWin || overlayKeeper) return;
  overlayKeeper = setInterval(raiseOverlays, 1000);
}
function stopOverlayKeeper() {
  if (overlayKeeper) { clearInterval(overlayKeeper); overlayKeeper = null; }
}
function initAgent() {
  if (agent) return agent;
  let memoryText = '';
  try { memoryText = formatAgentMemory(loadAgentMemory(app.getPath('userData'))); } catch (_) {}
  agent = new Agent({
    cfg, helper, logDir: path.join(app.getPath('userData'), 'runs'), longTermMemory: memoryText,
    excludePid: process.pid, excludeOwners: platform.selfWindowOwners(),
  });
  agent.on('status', (s) => { if (bridge) bridge.onStatus(s); broadcast('status', s); });
  agent.on('log', (l) => broadcast('log', l));
  agent.on('userRequest', (request) => presentAgentUserRequest(request, true));
  agent.on('userResolved', (response) => {
    if (pendingAgentUserRequest && response && response.requestId === pendingAgentUserRequest.id) pendingAgentUserRequest = null;
    clearUserNotifications();
    sendUserResolvedToSettings(response);
  });
  agent.on('notice', (notice) => presentAgentNotice(notice));
  agent.on('artifact', (artifact) => setLatestAgentArtifact(artifact));
  agent.on('interjection', (i) => { if (i && i.kind === 'interjection') broadcast('interjection', i); });
  agent.on('step', (d) => broadcast('step', d));
  agent.on('plan', (d) => broadcast('plan', d));
  agent.on('annotate', (a) => { if (annotation) annotation.add(a); });
  agent.on('hud', (t) => { if (annotation) annotation.hud(t); });
  agent.on('runStart', () => { setLatestAgentArtifact(null); if (annotation) annotation.clear(); });
  return agent;
}

async function ensurePermissionsOnStart() {
  if (!cfg.permsOnboarded) {
    try { await helper.requestPerms(); } catch (_) {}
    if (normAsrProvider(cfg.asrProvider) !== 'none') { try { await platform.askMediaAccess('microphone'); } catch (_) {} }
  }
  const p = await getAllPerms();
  console.log('[perms] status', JSON.stringify(p.raw), 'all=', p.all, 'onboarded=', cfg.permsOnboarded);
  if (p.all) {
    if (!cfg.permsOnboarded) saveCfg({ permsOnboarded: true });
  } else if (serviceOn) {
    openPermissionsWindow();
  }
  if (process.env.DSD_SHOW_PERMS) openPermissionsWindow(true);
}

// 启动服务：显示彩虹光边（入场动画+启动音不变）与顶部指示窗，并加载语音模型与 Agent
async function startService() {
  if (serviceOn) {
    if (serviceBusy) return { ok: true, on: true, busy: true };
    return { ok: true, on: true };
  }
  serviceBusy = true;
  console.log('[service] 启动服务…');
  try {
    if (!helper) helper = new NativeHelper();
    try { helper.start(); } catch (e) { console.error('[service] helper start failed:', e && e.message || e); }
    if (!glow) glow = new GlowWindow({ log: (m) => console.log('[glow]', m), onWindowsChanged: ensureDock });
    if (!annotation) annotation = new AnnotationWindow({ log: (m) => console.log('[annotation]', m) });
    serviceOn = true;
    // 每次从停止状态启动服务都默认打开监听；服务运行中仍可由用户临时关闭。
    if (cfg.listenEnabled === false) saveCfg({ listenEnabled: true });
    setServiceState({ on: true, phase: 'starting', message: '正在启动服务…' });
    updateTrayMenu();
    // 先显示光边（含入场动画 + 启动音）与顶部指示窗
    glow.create();
    glow.show();
    createIndicatorWindow();
    // 指示窗是后创建的置顶窗口：会把任务栏顶到光边之上，这里立刻把光边重新提回置顶带最前，并启动守护
    raiseOverlays();
    startOverlayKeeper();
    // Agent 就绪
    initAgent();
    agent.updateConfig(cfg);
    agent.setStatus({ state: 'idle', message: '说一句话开始，或双击 Esc 停止当前任务', step: 0, maxSteps: Number(cfg.maxSteps) || 50, finalMessage: '' });
    // 首次启动的权限申请（缺失时弹出权限检查窗，不阻塞服务启动）
    ensurePermissionsOnStart().catch((e) => console.error('[perms] check failed', e));
    // 语音模型加载（启动音播放期间不监听麦克风，把剩余时长交给 worker 延后开流）；无语音模式不加载
    const asrNone = normAsrProvider(cfg.asrProvider) === 'none';
    if (!bridge && !asrNone && !process.env.DSD_NO_VOICE) {
      lastVoiceState = { state: 'starting', message: '语音加载中…' };
      broadcast('voice', lastVoiceState);
      (async () => {
        try { await platform.askMediaAccess('microphone'); } catch (_) {}
        if (!serviceOn) return;
        const muteMs = glow && glow.soundRemainingMs ? Math.ceil(glow.soundRemainingMs() + 250) : 0;
        if (muteMs > 0) console.log(`[voice] 启动音播放中，语音监听延后 ${muteMs}ms`);
        try { await startVoice(muteMs); } catch (e) { console.error('voice start failed', e); }
      })();
    } else {
      lastVoiceState = { state: 'off', message: bridge ? '桥接模式不启用语音' : (asrNone ? '无语音模式（键入）' : (cfg.listenEnabled === false ? '监听已关闭（托盘可开启）' : '语音已关闭')) };
      broadcast('voice', lastVoiceState);
    }
    setServiceState({ on: true, phase: 'running', message: '服务运行中' });
    console.log('[service] 服务已启动：光边/指示窗已显示，语音模型与 Agent 加载中');
    return { ok: true, on: true };
  } finally {
    serviceBusy = false;
  }
}

// 停止服务：光边 / 指示窗 / 标注层全部消失，语音与 Agent 停止，只保留设置窗口
async function stopService() {
  if (!serviceOn) return { ok: true, on: false };
  console.log('[service] 停止服务…');
  serviceOn = false;
  voiceStartSeq++;
  voiceModelLoading = false;
  stopOverlayKeeper();
  if (voiceRestartTimer) { clearTimeout(voiceRestartTimer); voiceRestartTimer = null; }
  try { if (voice) voice.stop(); } catch (_) {}
  lastVoiceState = { state: 'off', message: '服务已停止' };
  broadcast('voice', lastVoiceState);
  try { if (agent) { agent.closeMcp(); agent.stop(); } } catch (_) {}
  try { if (annotation) annotation.destroy(); } catch (_) {}
  try { if (glow) glow.stop(); } catch (_) {}
  if (indicatorWin && !indicatorWin.isDestroyed()) { try { indicatorWin.destroy(); } catch (_) {} indicatorWin = null; }
  if (agent) { try { agent.setStatus({ state: 'idle', message: '服务未启动', step: 0, finalMessage: '' }); } catch (_) {} }
  setServiceState({ on: false, phase: 'stopped', message: '服务已停止' });
  updateTrayMenu();
  console.log('[service] 服务已停止（只保留设置窗口）');
  return { ok: true, on: false };
}

function trackWindowSizeForDrag(win) {
  if (!windowSizeHooks.has(win)) {
    windowSizeHooks.add(win);
    // will-resize 只对用户手动调整边缘触发；记录这个尺寸，供之后的标题栏拖动锁定使用。
    win.on('will-resize', (_event, newBounds) => {
      try {
        if (!windowDrags.has(win.webContents.id)) {
          windowStableSizes.set(win, { width: newBounds.width, height: newBounds.height });
        }
      } catch (_) {}
    });
    win.on('closed', () => windowStableSizes.delete(win));
  }
  let size = windowStableSizes.get(win);
  if (!size) {
    const bounds = win.getBounds();
    size = { width: bounds.width, height: bounds.height };
    windowStableSizes.set(win, size);
  }
  return size;
}

function applyWindowDragMove(win, drag, cursor) {
  if (!drag || !cursor || win.isDestroyed()) return;
  if (cursor.x === drag.lastCursorX && cursor.y === drag.lastCursorY) return;
  drag.lastCursorX = cursor.x;
  drag.lastCursorY = cursor.y;
  const x = Math.round(drag.left + cursor.x - drag.startX);
  const y = Math.round(drag.top + cursor.y - drag.startY);
  if (x === drag.lastTargetX && y === drag.lastTargetY) return;
  drag.lastTargetX = x;
  drag.lastTargetY = y;
  const target = { x, y, width: drag.width, height: drag.height };
  for (let attempt = 0; attempt < 3; attempt++) {
    win.setBounds(target, false);
    const actual = win.getBounds();
    if (actual.width === drag.width && actual.height === drag.height) break;
    target.width -= actual.width - drag.width;
    target.height -= actual.height - drag.height;
  }
}

function windowStateSnapshot(win) {
  if (!win || win.isDestroyed()) return { maximized: false, fullscreen: false };
  try { return { maximized: win.isMaximized(), fullscreen: win.isFullScreen() }; }
  catch (_) { return { maximized: false, fullscreen: false }; }
}

function sendWindowState(win) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return;
  try { win.webContents.send('window:state', windowStateSnapshot(win)); } catch (_) {}
}

function wireWindowStateEvents(win) {
  if (!win || win.isDestroyed() || windowStateHooks.has(win)) return;
  windowStateHooks.add(win);
  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore']) {
    win.on(event, () => sendWindowState(win));
  }
  win.webContents.on('did-finish-load', () => sendWindowState(win));
}

function setupIpc() {
  for (const win of BrowserWindow.getAllWindows()) wireWindowStateEvents(win);
  app.on('browser-window-created', (_event, win) => wireWindowStateEvents(win));
  ipcMain.handle('window:state', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    return windowStateSnapshot(win);
  });
  ipcMain.handle('cfg:get', () => publicCfg());
  ipcMain.handle('cfg:save', (_e, patch) => saveCfg(patch));
  // 顶部指示窗按内容自适应高度（宽度固定 270，顶部位置不变；最小高 180，最高 700）
  ipcMain.on('indicator:resize', (_e, h) => {
    if (!indicatorWin || indicatorWin.isDestroyed()) return;
    const n = Math.round(Number(h));
    if (!Number.isFinite(n)) return;
    const nh = Math.max(180, Math.min(700, n));
    try {
      const b = indicatorWin.getBounds();
      if (b.height !== nh) indicatorWin.setBounds({ x: b.x, y: b.y, width: IND, height: nh });
    } catch (_) {}
  });
  ipcMain.handle('hotwords:preview', async (_e, patch) => {
    const c = Object.assign({}, cfg);
    if (patch) for (const k of ['hotwordsEnabled', 'hotwordsIncludeApps', 'hotwordsExtra']) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) c[k] = patch[k];
    }
    try {
      const hw = await collectHotwords(c);
      return { ok: true, enabled: hw.enabled, limit: hw.limit, count: hw.terms.length, counts: hw.counts, truncated: hw.truncated, terms: hw.terms, contextChars: hw.context.length };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  ipcMain.handle('runtime:get', () => {
    const mc = checkLocalModels();
    const speakerModel = localSpeakerModelPath();
    const speakerProfile = path.join(app.getPath('userData'), 'speaker-profile.json');
    let speakerDoc = {};
    try { if (fs.existsSync(speakerProfile)) speakerDoc = JSON.parse(fs.readFileSync(speakerProfile, 'utf8')); } catch (_) {}
    const speakerProfileExists = fs.existsSync(speakerProfile);
    const speakerCalibrating = speakerProfileExists && (speakerDoc.calibrating === true ||
      (Number(speakerDoc.version || 1) < 3 && Number(speakerDoc.count || 1) < 3));
    return {
      status: agent ? agent.statusObj : {
        state: 'idle', message: serviceOn ? '待机' : '服务未启动', step: 0,
        maxSteps: Math.max(1, Number(cfg.maxSteps) || 50),
      },
      running: agent ? agent.running : false,
      interjections: agent ? agent.interjections.slice() : [],
      artifact: latestAgentArtifact,
      voice: lastVoiceState,
      service: serviceState,
      modelsDir: mc.dir,
      modelsOk: mc.ok,
      cloudAsr: normAsrProvider(cfg.asrProvider) === 'deepseek',
      modelPackage: MODEL_PKG_NAME,
      speakerModel: speakerModel ? path.basename(speakerModel) : '',
      speakerProfile: speakerProfileExists,
      speakerCalibrating,
      speakerProfileCount: Math.max(0, Number(speakerDoc.count) || 0),
      speakerCalibrationMs: Math.max(0, Number(speakerDoc.duration_ms) || 0),
      speakerEnabled: cfg.speakerFilterEnabled !== false,
      listenEnabled: cfg.listenEnabled !== false,
      platform: platform.platformInfo(),
      version: app.getVersion(),
    };
  });
  ipcMain.handle('artifact:open', async (_e, requestedPath) => {
    if (!latestAgentArtifact) return { ok: false, error: 'no_artifact' };
    if (requestedPath && !sameFsPath(requestedPath, latestAgentArtifact.path)) return { ok: false, error: 'artifact_mismatch' };
    if (!fs.existsSync(latestAgentArtifact.path)) return { ok: false, error: 'file_missing' };
    try {
      const error = await shell.openPath(latestAgentArtifact.path);
      return error ? { ok: false, error } : { ok: true, path: latestAgentArtifact.path };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  // 服务开关：主窗口的「启动服务 / 停止服务」按钮
  ipcMain.handle('svc:get', () => serviceState);
  ipcMain.handle('svc:start', async () => startService());
  ipcMain.handle('svc:stop', async () => stopService());
  ipcMain.handle('developer:open', () => openDeveloperWindow());
  ipcMain.handle('menu:command', (e, command) => {
    const action = String(command || '');
    const win = BrowserWindow.fromWebContents(e.sender);
    const wc = e.sender;
    try {
      if (action === 'open-main') openSettingsWindow();
      else if (action === 'quit') app.quit();
      else if (action === 'undo' && wc.undo) wc.undo();
      else if (action === 'redo' && wc.redo) wc.redo();
      else if (action === 'cut' && wc.cut) wc.cut();
      else if (action === 'copy' && wc.copy) wc.copy();
      else if (action === 'paste' && wc.paste) wc.paste();
      else if (action === 'select-all' && wc.selectAll) wc.selectAll();
      else if (action === 'reload' && wc.reload) wc.reload();
      else if (action === 'force-reload' && wc.reloadIgnoringCache) wc.reloadIgnoringCache();
      else if (action === 'devtools' && wc.toggleDevTools) wc.toggleDevTools();
      else if (action === 'zoom-reset' && wc.setZoomFactor) wc.setZoomFactor(1);
      else if (action === 'zoom-in' && wc.getZoomFactor && wc.setZoomFactor) {
        wc.setZoomFactor(Math.min(2, Number(wc.getZoomFactor()) + 0.1));
      } else if (action === 'zoom-out' && wc.getZoomFactor && wc.setZoomFactor) {
        wc.setZoomFactor(Math.max(0.5, Number(wc.getZoomFactor()) - 0.1));
      } else if (action === 'toggle-fullscreen' && win) {
        win.setFullScreen(!win.isFullScreen());
      } else if (action === 'minimize' && win) {
        win.minimize();
      }
      else if (action === 'maximize-toggle' && win) {
        if (win.isMaximized()) win.unmaximize(); else win.maximize();
      } else if (action === 'close' && win) win.close();
      else if (action === 'guide') shell.openExternal(PROJECT_URL).catch(() => {});
      else if (action === 'about') openSettingsWindow('about');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  });
  ipcMain.on('window:drag', (e, action, _x, _y) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return;
    const key = e.sender.id;
    if (action === 'start') {
      if (win.isMaximized() || win.isFullScreen()) return;
      let cursor;
      try { cursor = screen.getCursorScreenPoint(); } catch (_) { return; }
      const bounds = win.getBounds();
      const stable = trackWindowSizeForDrag(win);
      windowDrags.set(key, {
        win, left: bounds.x, top: bounds.y, width: stable.width, height: stable.height,
        startX: cursor.x, startY: cursor.y,
        lastCursorX: cursor.x, lastCursorY: cursor.y, lastTargetX: bounds.x, lastTargetY: bounds.y,
      });
    } else if (action === 'move') {
      const drag = windowDrags.get(key);
      if (!drag || drag.win !== win || win.isDestroyed()) return;
      if (win.isMaximized() || win.isFullScreen()) { windowDrags.delete(key); return; }
      let cursor;
      try { cursor = screen.getCursorScreenPoint(); } catch (_) { return; }
      applyWindowDragMove(win, drag, cursor);
    } else if (action === 'end') {
      const drag = windowDrags.get(key);
      if (drag && drag.win === win && !win.isDestroyed() && !win.isMaximized() && !win.isFullScreen()) {
        try { applyWindowDragMove(win, drag, screen.getCursorScreenPoint()); } catch (_) {}
      }
      windowDrags.delete(key);
    }
  });
  ipcMain.on('tray:ready', (e) => {
    if (!trayMenuWin || trayMenuWin.isDestroyed() || e.sender !== trayMenuWin.webContents) return;
    trayMenuReady = true;
    if (!trayMenuWin.isVisible()) prewarmTrayMenuWindow();
    if (trayMenuPendingBounds) {
      revealTrayMenu(trayMenuPendingBounds);
    }
  });
  ipcMain.on('tray:close', () => hideTrayMenu());
  ipcMain.on('tray:action', (_e, id) => {
    const action = String(id || '');
    // “监听”开关是持续操作的复选项：切换后保持菜单打开，实时显示最新勾选状态。
    if (action === 'listen') {
      if (!serviceOn || voiceUnavailable()) return;
      Promise.resolve(setVoiceListening(cfg.listenEnabled === false)).catch((e) => console.error('[tray] listen action failed', e));
      return;
    }
    hideTrayMenu();
    try {
      if (action === 'service') Promise.resolve(serviceOn ? stopService() : startService()).catch((e) => console.error('[tray] service action failed', e));
      else if (action === 'open') openSettingsWindow();
      else if (action === 'permissions') openPermissionsWindow(true);
      else if (action === 'quit') app.quit();
    } catch (e) { console.error('[tray] action failed', e); }
  });
  ipcMain.handle('user:respond', (_e, response) => {
    if (!agent) return { ok: false, error: 'agent_not_ready' };
    const payload = response && typeof response === 'object' ? Object.assign({ source: 'click' }, response) : { text: String(response || ''), source: 'click' };
    return agent.resolveUserRequest(payload);
  });
  ipcMain.on('confirm-toast:ready', (e) => {
    if (!confirmToastWin || confirmToastWin.isDestroyed() || e.sender !== confirmToastWin.webContents) return;
    confirmToastReady = true;
    revealConfirmToast();
  });
  ipcMain.on('confirm-toast:action', (e, payload) => {
    if (!confirmToastWin || confirmToastWin.isDestroyed() || e.sender !== confirmToastWin.webContents) return;
    const data = payload && typeof payload === 'object' ? payload : { action: payload };
    handleConfirmToastAction(String(data.action || ''), data.id).catch((err) => console.error('[confirm-toast] action failed', err));
  });
  // 键入对话：与语音输入走同一提交入口（空闲开新任务 / 运行中作同优先级插话）
  ipcMain.handle('chat:send', (_e, text) => {
    const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!t) return { ok: false, error: 'empty' };
    if (!serviceOn || !agent) return { ok: false, error: 'not ready' };
    try { agent.log(`[键入] ${t}`, 'user'); } catch (_) {}
    broadcast('voice', Object.assign({}, lastVoiceState, { lastText: t }));
    if (!agent.running) minimizeSettingsForRun();
    try { return agent.submitUserInput(t, { source: 'text' }) || { ok: false }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
  ipcMain.handle('interject', (_e, text) => {
    if (!agent) return { ok: false, count: 0 };
    return agent.addInterjection(text);
  });
  ipcMain.handle('run:start', async () => {
    if (!agent) return { ok: false, error: 'not ready' };
    if (agent.running) return { ok: false, error: '正在运行中' };
    agent.updateConfig(cfg);
    minimizeSettingsForRun();
    agent.run();
    return { ok: true, started: true };
  });
  ipcMain.handle('run:stop', () => { if (agent) agent.stop(); return { ok: true }; });
  ipcMain.handle('perm:get', async () => {
    const screenStatus = platform.mediaStatus('screen');
    const micStatus = platform.mediaStatus('microphone');
    const hp = await helperPerms();
    return { screen: screenStatus, ax: hp.ax, capturePreflight: hp.sr, listen: hp.listen, mic: micStatus, helperError: hp.error };
  });
  ipcMain.handle('perm:getAll', async () => getAllPerms());
  ipcMain.handle('perm:request', async (_e, which) => requestPerm(which));
  ipcMain.handle('perm:closeWin', () => { if (permWin && !permWin.isDestroyed()) permWin.close(); });
  ipcMain.handle('perm:open', (_e, which) => platform.openPermissionSettings(which));
  ipcMain.handle('speaker:reset', () => {
    const file = path.join(app.getPath('userData'), 'speaker-profile.json');
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    // worker 会把声纹载入内存；仅删文件不会让它重新录入，必须同时清掉运行中的内存声纹。
    const resetInMemory = !!(voice && voice.resetSpeaker && voice.resetSpeaker());
    try { if (agent) agent.log('[说话人] 已清除声纹，下一次有效语音会自动重新录入当前用户', 'info'); } catch (_) {}
    return { ok: true, resetInMemory };
  });
  ipcMain.handle('speaker:enroll:start', async () => {
    if (!serviceOn) return { ok: false, error: '请先点击右上角“启动服务”，等待语音模型加载完成后再开始声纹采集' };
    if (!voiceConfigured()) return { ok: false, error: '当前未配置语音模型，无法采集声纹' };
    if (cfg.listenEnabled === false) await setVoiceListening(true);
    if (!voice || !voice.running) return { ok: false, error: '语音模型仍在加载，请稍候再试' };
    const sent = voice.beginSpeakerEnrollment && voice.beginSpeakerEnrollment();
    return sent ? { ok: true } : { ok: false, error: '语音 worker 当前不可控制' };
  });
  ipcMain.handle('speaker:enroll:cancel', () => {
    const sent = !!(voice && voice.cancelSpeakerEnrollment && voice.cancelSpeakerEnrollment());
    return { ok: sent || !serviceOn };
  });
}

app.whenReady().then(async () => {
  if (platform.isWin) { try { app.setAppUserModelId('com.fangkuai.dsdivex'); } catch (_) {} }
  loadCfg();
  // macOS 保留系统应用菜单；Windows/Linux 隐藏无法定制的原生菜单栏，改用页面内的 Apple 风格菜单栏。
  if (platform.isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate(buildAppMenuTemplate({
      isMac: true,
      onGuide: (url) => shell.openExternal(url || PROJECT_URL).catch(() => {}),
      onAbout: () => openSettingsWindow('about'),
      onOpen: () => openSettingsWindow(),
    })));
  } else {
    Menu.setApplicationMenu(null);
  }
  // 启动时只显示主窗口；不创建光边/指示窗，不启动语音模型与 Agent，等用户点「启动服务」。
  if (normAsrProvider(cfg.asrProvider) === 'deepseek') {
    console.log('[models] 云端识别模式：不要求本地 ASR 模型（切句/人声识别/声纹使用 App 内置模型）');
  } else {
    const mcStart = checkLocalModels();
    if (mcStart.ok) {
      console.log(`[models] 启动前检测：已在 ${mcStart.dir} 找到 ASR 模型`);
    } else {
      console.log('[models] 启动前检测：' + modelMissingMessage(mcStart));
      lastVoiceState = { state: 'error', message: '未找到语音模型包，请解压到 ' + mcStart.dir };
      updateTrayMenu();
    }
  }
  if (normAsrProvider(cfg.asrProvider) === 'none') {
    lastVoiceState = { state: 'off', message: '无语音模式（键入）' };
  }
  const excludeOwners = platform.selfWindowOwners();

  helper = new NativeHelper();
  helper.onEvent((ev) => {
    if (ev && ev.event === 'double_esc') {
      if (agent && agent.running) {
        agent.log('检测到双击 Esc，强制终止运行', 'warn');
        agent.stop();
      }
    } else if (ev && ev.event === 'esc_tap_unavailable') {
      console.error('[main] global Esc tap unavailable (Accessibility permission?)');
    }
  });

  // Voice input: worker starts only after 启动服务; final transcript == user input (goal/interjection)
  voice = new VoiceService({
    modelsDir: localModelsDir(),
    bundledModelsDir: bundledModelsDir(),
    log: (m, level) => { try { if (agent) agent.log(m, level); else console.log(m); } catch (_) {} },
    onModelState: (loading) => { voiceModelLoading = !!loading; },
    onState: (s) => {
      if (!serviceOn && s.state !== 'off') return;
      // 模型仍在加载：即使用户重新打开“监听”，顶部仍显示等待加载，不提前跳到“正在监听”
      if (voiceModelLoading && ['listening', 'speaking', 'transcribing'].includes(s.state)) {
        s = { state: 'starting', message: '等待语音模型加载…' };
      }
      lastVoiceState = s; broadcast('voice', s); updateTrayMenu();
    },
    onLevel: (v) => { if (serviceOn) broadcast('voiceLevel', v); },
    onSpeaker: (event) => { if (event) broadcast('speaker', event); },
    onPartial: (text, meta) => {
      const t = String(text || '').trim();
      if (!t || !serviceOn) return;
      lastVoiceState = {
        state: 'transcribing', message: '正在合并语音…', lastText: t, streaming: true,
        utterance_id: meta && meta.utterance_id,
      };
      broadcast('voice', lastVoiceState);
    },
    onFinal: (text, meta) => {
      const t = String(text || '').trim();
      if (!t || !serviceOn) return;
      if (voiceControlIntent(t)) {
        Promise.resolve(handleVoiceControlCommand(t)).catch((e) => console.error('[voice] control command failed', e));
        return;
      }
      if (!agent) return;
      broadcast('voice', { state: 'listening', lastText: t });
      if (process.env.DSD_VOICE_DRYRUN) { console.log('[voice] dry-run 识别结果：' + t); return; }
      try { agent.log(`[语音] ${t}`, 'user'); } catch (_) {}
      if (!agent.running) minimizeSettingsForRun();
      Promise.resolve(agent.submitUserInput(t, { source: 'voice', meta })).catch((e) => console.error('voice submit failed', e));
    },
  });

  setupIpc();
  createTray();
  ensureDock();
  openSettingsWindow();
  // 兜底：覆盖窗口显隐/系统切换空间后若程序坞图标被系统隐藏，及时恢复（仅 macOS 且隐藏时才调用）
  if (platform.isMac) setInterval(ensureDock, 3000);

  // OSWorld bridge (opt-in): DSD_BRIDGE_PORT=17345 npm start
  // Runs DSDiveX in no-voice mode and exposes a loopback HTTP /execute endpoint.
  const bridgePort = Number(process.env.DSD_BRIDGE_PORT || 0);
  if (Number.isInteger(bridgePort) && bridgePort > 0) {
    bridge = createBridge({
      port: bridgePort,
      getState: () => ({
        serviceOn,
        running: !!(agent && agent.running),
        status: agent ? agent.statusObj : null,
        version: app.getVersion(),
        platform: platform.platformInfo(),
      }),
      startService: () => startService(),
      stopService: () => stopService(),
      submitInstruction: (text, meta) => {
        if (!agent) return { ok: false, error: 'agent not ready' };
        const vmIp = String((meta && meta.vm_ip) || '').trim();
        if (vmIp) {
          const url = `http://${vmIp}:5000`;
          if (!(helper instanceof RemoteGuestHelper) || helper.baseUrl !== url) {
            try { if (helper) helper.stop(); } catch (_) {}
            helper = new RemoteGuestHelper(url);
            agent.helper = helper;
            console.log('[bridge] remote guest helper:', url);
          }
        }
        agent.updateConfig(cfg);
        return agent.submitUserInput(text, { source: 'bridge' });
      },
      stopTask: () => { if (agent) agent.stop(); },
      updateConfig: (patch) => saveCfg(patch),
    });
    bridge.start();
    updateTrayMenu();
    console.log('[bridge] OSWorld bridge listening on http://127.0.0.1:' + (bridge.port || bridgePort));
    // Bridge mode is headless-driven: start the agent service automatically.
    setTimeout(() => { startService().catch((e) => console.error('[bridge] auto startService failed:', e)); }, 300);
  }

  console.log('[main] ready（仅主窗口；点「启动服务」后才显示光边/指示窗并加载语音模型与 Agent）. userData =', app.getPath('userData'));

  // dev/automation hooks
  if (process.env.DSD_DIAG) {
    setTimeout(async () => {
      try { console.log('[diag] screen perm:', platform.mediaStatus('screen')); } catch (e) { console.log('[diag] perm err', e.message); }
      for (let i = 0; i < 6; i++) {
        try { const info = await helper.info(process.pid, excludeOwners); console.log('[diag] info:', JSON.stringify(info).slice(0, 700)); } catch (e) { console.log('[diag] info err', e.message); }
        await new Promise((r) => setTimeout(r, 500));
      }
      app.quit();
    }, 1200);
  }
  if (process.env.DSD_AUTOSTART) {
    setTimeout(async () => {
      if (process.env.DSD_AUTOSTART === 'mock') saveCfg({ mock: true });
      await startService();
      // 自动化验证用：只启动服务（显示光边/指示窗、加载语音模型），不自动调用 agent.run()
      if (process.env.DSD_START_ONLY) return;
      if (process.env.DSD_TEST_INTERJECT) {
        setTimeout(() => { if (agent) agent.addInterjection('测试插话：先检查一下封签再确认'); }, 700);
      }
      if (agent) await agent.run();
      if (process.env.DSD_EXIT_AFTER) setTimeout(() => app.quit(), 500);
    }, 1800);
  }
}).catch((e) => {
  try { fsErr.appendFileSync(_errLog, 'WHENREADY ' + ((e && e.stack) || e) + '\n'); } catch (_) {}
  console.error('startup failed', e);
});

app.on('window-all-closed', () => {
  if (!indicatorWin) app.quit();
});
app.on('activate', () => { ensureDock(); openSettingsWindow(); });
app.on('before-quit', () => {
  stopOverlayKeeper();
  clearUserNotifications();
  clearAgentNotices();
  destroyConfirmToast();
  if (bridge) { try { bridge.stop(); } catch (_) {} bridge = null; }
  try { if (voice) voice.stop(); } catch (_) {}
  try { if (agent) agent.stop(); } catch (_) {}
  try { if (annotation) annotation.destroy(); } catch (_) {}
  try { if (glow) glow.destroy(true); } catch (_) {}
  try { if (helper) helper.stop(); } catch (_) {}
  try { if (permWin && !permWin.isDestroyed()) permWin.destroy(); } catch (_) {}
  try { if (developerWin && !developerWin.isDestroyed()) developerWin.destroy(); } catch (_) {}
  try { if (trayMenuWin && !trayMenuWin.isDestroyed()) trayMenuWin.destroy(); } catch (_) {}
  try { if (tray) tray.destroy(); } catch (_) {}
});
