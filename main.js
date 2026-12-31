'use strict';
const fsErr = require('fs');
const os = require('os');
const _nodePath = require('path');
const _errLog = _nodePath.join(os.tmpdir(), 'dsd_main_error.log');
process.on('uncaughtException', (e) => { try { fsErr.appendFileSync(_errLog, 'UNCAUGHT ' + ((e && e.stack) || e) + '\n'); } catch (_) {} console.error(e); });
process.on('unhandledRejection', (e) => { try { fsErr.appendFileSync(_errLog, 'UNHANDLED ' + ((e && e.stack) || e) + '\n'); } catch (_) {} console.error(e); });
const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { NativeHelper } = require('./lib/native');
const { GlowWindow } = require('./lib/glowWindow');
const { AnnotationWindow } = require('./lib/annotationWindow');
const { VoiceService } = require('./lib/voice');
const { buildHotwords, HOTWORD_LIMIT } = require('./lib/hotwords');
const { Agent, DEFAULT_TASK_PROMPT } = require('./lib/agent');
const platform = require('./lib/platform');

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
// 应用窗口 / 任务栏图标（Windows 用多尺寸 ico，mac/开发态用 png；打包后 exe 本身也写入了同名 ico）
const APP_ICON = path.join(__dirname, 'assets', 'icons', platform.isWin ? 'app.ico' : 'app-icon-512.png');

const DEFAULT_CFG = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  taskPrompt: DEFAULT_TASK_PROMPT,
  maxSteps: 50,
  historyLimit: 24,
  settleMs: 100,
  maxTokens: 192,
  planMaxTokens: 1600,
  planEnabled: false, // 首次规划调用（额外 1 次带图请求）默认关闭，直接进入执行循环
  temperature: 0,
  localWindows: true,
  pauseOnMove: true,
  voicePreview: false,
  adaptiveThinking: false,
  customParams: '', // 自定义调用参数（JSON 文本，合并进每次模型请求）
  mock: false,
  voiceEnabled: true,
  // 语音识别：本地 Qwen3-ASR（macOS=MLX / Windows=Vulkan llama.cpp，默认）；deepseek=云端 DeepSeek ASR（/v1/tools/asr）；none=无语音模式
  asrProvider: platform.localAsrProvider(),
  asrBaseUrl: '',   // 留空沿用 baseUrl（仅云端）
  asrApiKey: '',    // 留空沿用 apiKey（仅云端）
  // 本地 Qwen3-ASR 热词上下文（上限 180 条）
  hotwordsEnabled: true,
  hotwordsIncludeApps: true,
  hotwordsExtra: '',
  permsOnboarded: false,
};

function normAsrProvider(v) {
  // 本地 Qwen3-ASR（macOS=MLX / Windows=Vulkan llama.cpp）/ 云端 DeepSeek ASR / 无语音模式（none，键入使用）；
  // 旧值 local / sensevoice 以及另一平台的本地引擎名一律迁移到当前平台的本地引擎
  const t = String(v || '').toLowerCase();
  if (t === 'none') return 'none';
  return t === 'deepseek' ? 'deepseek' : platform.localAsrProvider();
}

let cfg = Object.assign({}, DEFAULT_CFG);
let helper, agent, glow, annotation, voice, tray;
let settingsWin = null, indicatorWin = null, permWin = null;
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

// 独立模型包：解压到“文档/DSDiveXMODLE/”生成 文档/DSDiveXMODLE/models/...；启动前检测该位置
// Windows 包：models/qwen3-asr/*.gguf（主模型 Qwen3-ASR-0.6B-*.gguf + mmproj-*.gguf）与 models/silero_vad.onnx
const MODEL_PKG_NAME = platform.modelPackageName();
const MODEL_ROOT_NAME = 'DSDiveXMODLE';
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
  'silero_vad.onnx',
];
const WIN_MODEL_SUBDIRS = ['qwen3-asr', 'Qwen3-ASR-0.6B-GGUF', 'qwen3-asr-gguf', ''];
function localModelExtractDir() { return path.join(app.getPath('documents'), MODEL_ROOT_NAME); }
function localModelsDir() { return path.join(localModelExtractDir(), 'models'); }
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
function checkLocalModels() {
  const dir = localModelsDir();
  if (platform.isWin) {
    const f = findWinModels(dir);
    const missing = [];
    if (!f.main) missing.push('qwen3-asr/Qwen3-ASR-0.6B-*.gguf');
    if (!f.mmproj) missing.push('qwen3-asr/mmproj-*.gguf');
    try { if (!fs.existsSync(path.join(dir, 'silero_vad.onnx'))) missing.push('silero_vad.onnx'); } catch (_) { missing.push('silero_vad.onnx'); }
    return { dir, ok: missing.length === 0, missing, kind: 'gguf', main: f.main || '', mmproj: f.mmproj || '', vad: path.join(dir, 'silero_vad.onnx') };
  }
  const missing = LOCAL_MODEL_FILES.filter((rel) => { try { return !fs.existsSync(path.join(dir, rel)); } catch (_) { return true; } });
  return { dir, ok: missing.length === 0, missing, kind: 'mlx' };
}
function modelMissingMessage(mc) {
  const miss = mc && mc.missing && mc.missing.length ? `，缺少：${mc.missing.join('、')}` : '';
  if (platform.isWin) {
    return `未找到本地语音模型（${mc.dir}）${miss}。请下载独立模型包 ${MODEL_PKG_NAME} 并解压到 ${localModelExtractDir()}/（解压后应得到 models/qwen3-asr/*.gguf 与 models/silero_vad.onnx）`;
  }
  return `未找到本地语音模型（${mc.dir}）${miss}。请下载独立模型包 ${MODEL_PKG_NAME} 并解压到 ${localModelExtractDir()}/（解压后应得到 models/Qwen3-ASR-0.6B-bf16 与 models/silero_vad.onnx）`;
}

function ensureDock() {
  try { if (app.dock) app.dock.show(); } catch (_) {}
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
    // migrate old defaults: 25 -> 50 steps, 48 -> >=192 output tokens, 6 -> 24 history window
    if (Number(cfg.maxSteps) === 25) { cfg.maxSteps = 50; changed = true; }
    if (Number(cfg.maxTokens) < 160) { cfg.maxTokens = 192; changed = true; }
    if (Number(cfg.historyLimit) === 6) { cfg.historyLimit = 24; changed = true; }
    // 截图延迟：推荐 100ms，可在高级选项调整（0–1000ms）；仅修正缺失/越界值
    if (cfg.settleMs == null || !Number.isFinite(Number(cfg.settleMs)) || Number(cfg.settleMs) < 0 || Number(cfg.settleMs) > 1000) { cfg.settleMs = 100; changed = true; }
    // 旧默认值迁移 300ms → 200ms → 100ms（只迁移一次；用户之后手动改过就不再动）
    if ((Number(cfg.settleMs) === 300 || Number(cfg.settleMs) === 200) && !cfg.settleMsUserSet) { cfg.settleMs = 100; changed = true; }
    // built-in task page removed
    if ('useTaskPage' in cfg) { delete cfg.useTaskPage; changed = true; }
    if (String(cfg.taskPrompt || '').includes('仓库分拣终端')) { cfg.taskPrompt = ''; changed = true; }
    if (cfg.asrProvider !== normAsrProvider(cfg.asrProvider)) { cfg.asrProvider = normAsrProvider(cfg.asrProvider); changed = true; }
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
  next.settleMs = Math.max(0, Math.min(1000, Math.round(Number(next.settleMs))));
  // 用户在设置里保存过截图延迟 → 之后不再被默认值迁移覆盖
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'settleMs')) next.settleMsUserSet = true;
  const t = Number(next.temperature);
  next.temperature = Number.isFinite(t) ? t : 0;
  next.customParams = String(next.customParams == null ? '' : next.customParams).slice(0, 8000);
  next.mock = !!next.mock;
  next.planEnabled = !!next.planEnabled;
  next.voiceEnabled = next.voiceEnabled !== false;
  next.permsOnboarded = !!next.permsOnboarded;
  next.taskPrompt = String(next.taskPrompt == null ? '' : next.taskPrompt).slice(0, 500);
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
  if (agent?.updateConfig(cfg)) voice?.discardPending();
  broadcast('config', publicCfg());
  // ASR 引擎 / Key / URL 变化：服务运行中才自动重启语音进程使配置生效；无语音模式则关闭语音进程
  if (asrSnapshot() !== prevAsr && serviceOn) {
    if (voiceRestartTimer) { clearTimeout(voiceRestartTimer); voiceRestartTimer = null; }
    voiceStartSeq++; // 让仍在异步收集热词的旧启动请求失效
    if (normAsrProvider(cfg.asrProvider) === 'none' || cfg.voiceEnabled === false || process.env.DSD_NO_VOICE) {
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
    preview: cfg.voicePreview === true,
    hotwordsEnabled: cfg.hotwordsEnabled !== false,
    hotwordsIncludeApps: cfg.hotwordsIncludeApps !== false,
    hotwordsExtra: String(cfg.hotwordsExtra || ''),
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
  if (!voice || cfg.voiceEnabled === false || !serviceOn || normAsrProvider(cfg.asrProvider) === 'none') return;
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
      return;
    }
    if (asr.provider === 'qwen3vulkan' && !platform.firstExisting(platform.llamaServerCandidates(path.join(__dirname)))) {
      const msg = '未找到 llama-server（Vulkan 语音后端）：请确认 native/llama-vulkan/llama-server.exe 存在，或设置环境变量 DSD_LLAMA_SERVER';
      console.log('[models] ' + msg);
      try { if (agent) agent.log(msg, 'warn'); } catch (_) {}
      lastVoiceState = { state: 'error', message: '缺少 llama-server（Vulkan 语音后端）' };
      broadcast('voice', lastVoiceState);
      return;
    }
    const hw = await collectHotwords(cfg, { log: true });
    if (seq !== voiceStartSeq) return;
    asr.hotwords = hw.context;
    asr.hotwordCount = hw.terms.length;
    console.log(`[voice] 热词 ${hw.terms.length}/${hw.limit}（App ${hw.counts.apps} / 内置 ${hw.counts.dev + hw.counts.sys} / 附加 ${hw.counts.extra}）${hw.truncated ? `，超出上限已截断 ${hw.truncated} 条` : ''}`);
  }
  if (voice.running) return;
  try { voice.start({ muteMs: Math.max(0, Math.round(Number(muteMs) || 0)), asr, preview: cfg.voicePreview === true }); }
  catch (e) { console.error('voice start failed', e); }
}

function broadcast(channel, payload) {
  for (const w of [settingsWin, indicatorWin]) {
    if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function openSettingsWindow() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    try { settingsWin.show(); settingsWin.focus(); } catch (_) {}
    return;
  }
  settingsWin = new BrowserWindow({
    width: 1040, height: 760, minWidth: 900, minHeight: 580,
    title: 'DSDiveX',
    icon: APP_ICON,
    backgroundColor: '#0a0c12',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  settingsWin.loadFile(path.join(__dirname, 'src', 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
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
  indicatorWin.setIgnoreMouseEvents(true, { forward: true });
  platform.applyOverlay(indicatorWin);
  indicatorWin.loadFile(path.join(__dirname, 'src', 'indicator.html'));
  indicatorWin.on('closed', () => { indicatorWin = null; });
}

function updateTrayMenu() {
  if (!tray) return;
  try {
    tray.setToolTip('DSDiveX · ' + (serviceOn ? '服务运行中' : '服务未启动'));
    const menu = Menu.buildFromTemplate([
      serviceOn
        ? { label: '停止服务', click: () => { stopService(); } }
        : { label: '启动服务', click: () => { startService(); } },
      { type: 'separator' },
      { label: '打开主窗口…', click: () => openSettingsWindow() },
      { label: '权限检查…', click: () => openPermissionsWindow(true) },
      { type: 'separator' },
      { label: '退出 DSDiveX', click: () => app.quit() },
    ]);
    tray.setContextMenu(menu);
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
    tray.on('click', () => openSettingsWindow());
    tray.on('double-click', () => openSettingsWindow());
    updateTrayMenu();
  } catch (e) { console.error('tray create failed', e); }
}

function openPermissionsWindow(force) {
  if (permWin && !permWin.isDestroyed()) { try { permWin.show(); permWin.focus(); } catch (_) {} return; }
  permWin = new BrowserWindow({
    width: 600, height: 470, resizable: false, minimizable: false, maximizable: false,
    title: 'DSDiveX · 权限检查',
    icon: APP_ICON,
    backgroundColor: '#0a0c12',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  permWin.loadFile(path.join(__dirname, 'src', 'permissions.html'));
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
// Track only displacement during an active task. No global input recording.
// Skip both the native pointer gesture and the first sample after it completes.
let cursorTimer = null;
function trackCursor(state) {
  if (!['running', 'planning'].includes(state) || cfg.pauseOnMove === false || !serviceOn) {
    clearInterval(cursorTimer);
    cursorTimer = null;
    return;
  }
  if (cursorTimer) return;
  let origin = null, epoch = -1;
  const poll = () => {
    if (!agent?.running || agent.stopFlag || !helper) return;
    let pt;
    try { pt = screen.getCursorScreenPoint(); } catch (_) { return; }
    if (!origin || helper.movingPointer || epoch !== helper.pointerEpoch) {
      origin = helper.movingPointer ? null : pt;
      epoch = helper.pointerEpoch;
      return;
    }
    if (Math.hypot(pt.x - origin.x, pt.y - origin.y) >= 16) {
      agent.pause('鼠标已接管，请确认后继续');
    }
  };
  cursorTimer = setInterval(poll, 50);
  poll();
}

function stopTask() {
  if (agent?.running) agent.stop();
  voice?.discardPending();
  trackCursor('stopped');
}

function initAgent() {
  if (agent) return agent;
  agent = new Agent({
    cfg, helper, logDir: path.join(app.getPath('userData'), 'runs'),
    excludePid: process.pid, excludeOwners: platform.selfWindowOwners(),
  });
  agent.on('status', (s) => {
    trackCursor(s.state);
    broadcast('status', s);
  });
  agent.on('log', (l) => broadcast('log', l));
  agent.on('interjection', (i) => broadcast('interjection', i));
  agent.on('step', (d) => broadcast('step', d));
  agent.on('plan', (d) => broadcast('plan', d));
  agent.on('annotate', (a) => { if (annotation) annotation.add(a); });
  agent.on('hud', (t) => { if (annotation) annotation.hud(t); });
  agent.on('runStart', () => { if (annotation) annotation.clear(); });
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
    if (cfg.voiceEnabled !== false && !asrNone && !process.env.DSD_NO_VOICE) {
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
      lastVoiceState = { state: 'off', message: asrNone ? '无语音模式（键入）' : '语音已关闭' };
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
  stopOverlayKeeper();
  if (voiceRestartTimer) { clearTimeout(voiceRestartTimer); voiceRestartTimer = null; }
  try { if (voice) voice.stop(); } catch (_) {}
  lastVoiceState = { state: 'off', message: '服务已停止' };
  broadcast('voice', lastVoiceState);
  try { stopTask(); } catch (_) {}
  try { if (annotation) annotation.destroy(); } catch (_) {}
  try { if (glow) glow.stop(); } catch (_) {}
  if (indicatorWin && !indicatorWin.isDestroyed()) { try { indicatorWin.destroy(); } catch (_) {} indicatorWin = null; }
  if (agent) { try { agent.setStatus({ state: 'idle', message: '服务未启动', step: 0, finalMessage: '' }); } catch (_) {} }
  setServiceState({ on: false, phase: 'stopped', message: '服务已停止' });
  updateTrayMenu();
  console.log('[service] 服务已停止（只保留设置窗口）');
  return { ok: true, on: false };
}

function setupIpc() {
  ipcMain.handle('cfg:get', () => publicCfg());
  ipcMain.handle('cfg:save', (_e, patch) => saveCfg(patch));
  ipcMain.on('indicator:controls', (ev, over) => {
    if (!indicatorWin || indicatorWin.isDestroyed() || indicatorWin.webContents !== ev.sender) return;
    if (over) indicatorWin.setIgnoreMouseEvents(false);
    else indicatorWin.setIgnoreMouseEvents(true, { forward: true });
  });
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
    return {
      status: agent ? agent.statusObj : { state: 'idle', message: serviceOn ? '待机' : '服务未启动' },
      running: agent ? agent.running : false,
      interjections: agent ? agent.interjections.slice() : [],
      voice: lastVoiceState,
      service: serviceState,
      modelsDir: mc.dir,
      modelsOk: mc.ok,
      modelPackage: MODEL_PKG_NAME,
      platform: platform.platformInfo(),
      version: app.getVersion(),
    };
  });
  // 服务开关：主窗口的「启动服务 / 停止服务」按钮
  ipcMain.handle('svc:get', () => serviceState);
  ipcMain.handle('svc:start', async () => startService());
  ipcMain.handle('svc:stop', async () => stopService());
  // 键入对话：与语音输入走同一提交入口（空闲开新任务 / 运行中作同优先级插话）
  ipcMain.handle('chat:send', (_e, text) => {
    const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!t) return { ok: false, error: 'empty' };
    if (!serviceOn || !agent) return { ok: false, error: 'not ready' };
    voice?.discardPending();
    try { agent.log(`[键入] ${t}`, 'user'); } catch (_) {}
    broadcast('voice', Object.assign({}, lastVoiceState, { lastText: t }));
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
    agent.run();
    return { ok: true, started: true };
  });
  ipcMain.handle('run:pause', () => ({ ok: !!agent?.pause() }));
  ipcMain.handle('run:resume', () => ({ ok: !!agent?.resume() }));
  ipcMain.handle('run:stop', () => { stopTask(); return { ok: true }; });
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
}

app.whenReady().then(async () => {
  if (platform.isWin) { try { app.setAppUserModelId('com.fangkuai.dsdivex'); } catch (_) {} }
  loadCfg();
  // 启动时只显示主窗口；不创建光边/指示窗，不启动语音模型与 Agent，等用户点「启动服务」。
  const mcStart = checkLocalModels();
  if (mcStart.ok) {
    console.log(`[models] 启动前检测：已在 ${mcStart.dir} 找到本地语音模型`);
  } else {
    console.log('[models] 启动前检测：' + modelMissingMessage(mcStart));
    if (normAsrProvider(cfg.asrProvider) !== 'deepseek') {
      lastVoiceState = { state: 'error', message: '未找到语音模型包，请解压到 ' + mcStart.dir };
    }
  }
  if (normAsrProvider(cfg.asrProvider) === 'none') {
    lastVoiceState = { state: 'off', message: '无语音模式（键入）' };
  }
  const excludeOwners = platform.selfWindowOwners();

  helper = new NativeHelper();
  helper.onEvent((ev) => {
    if (ev && ev.event === 'double_esc') {
      if (agent?.running) agent.log('检测到双击 Esc，强制终止运行', 'warn');
      stopTask();
    } else if (ev && ev.event === 'esc_tap_unavailable') {
      console.error('[main] global Esc tap unavailable (Accessibility permission?)');
    }
  });

  // Voice input: worker starts only after 启动服务; final transcript == user input (goal/interjection)
  voice = new VoiceService({
    modelsDir: localModelsDir(),
    log: (m, level) => { try { if (agent) agent.log(m, level); else console.log(m); } catch (_) {} },
    onSpeech: (active, failed) => {
      if (!serviceOn || !agent || process.env.DSD_VOICE_DRYRUN) return;
      if (failed) agent.pause('未能识别插话，请确认后继续');
      agent.setSpeaking(active);
    },
    onState: (s) => { if (!serviceOn && s.state !== 'off') return; lastVoiceState = s; broadcast('voice', s); },
    onLevel: (v) => { if (serviceOn) broadcast('voiceLevel', v); },
    onFinal: (text, meta) => {
      const t = String(text || '').trim();
      if (!t || !agent || !serviceOn) return;
      broadcast('voice', { state: 'listening', lastText: t });
      if (process.env.DSD_VOICE_DRYRUN) { console.log('[voice] dry-run 识别结果：' + t); return; }
      try { agent.log(`[语音] ${t}`, 'user'); } catch (_) {}
      const result = agent.submitUserInput(t, { source: 'voice', meta });
      if (result.command === 'stop') voice.discardPending();
      else if (voice.pendingSpeech.size > 1) agent.setSpeaking(true);
    },
  });

  setupIpc();
  createTray();
  ensureDock();
  openSettingsWindow();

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
  try { if (voice) voice.stop(); } catch (_) {}
  try { stopTask(); } catch (_) {}
  try { if (annotation) annotation.destroy(); } catch (_) {}
  try { if (glow) glow.destroy(true); } catch (_) {}
  try { if (helper) helper.stop(); } catch (_) {}
  try { if (permWin && !permWin.isDestroyed()) permWin.destroy(); } catch (_) {}
  try { if (tray) tray.destroy(); } catch (_) {}
});
