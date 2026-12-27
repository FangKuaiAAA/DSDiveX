'use strict';
// 全屏彩虹光边：Agent 开始运行（resetting / planning / running）时挂到屏幕四边，
// 结束（done / stopped / error / idle）后淡出隐藏。
// 视觉与动效来自 Dony 覆盖层（intelligentSTUDIO 的 RainbowEdges 光带/角球/流光/厚度收拢），
// 进入动画为 0.7s 逆时针环绕分界（底部中点 → 右 → 顶 → 左 → 回底部中点，右半圈匀加速、
// 左半圈匀减速），页面见 src/rainbow-glow.html。
//
// 窗口纪律（绝不能干扰 Agent）：
//  · setIgnoreMouseEvents(true)：鼠标事件全部穿透，Agent 的坐标点击照常落到目标窗口
//  · focusable:false + showInactive()：不抢焦点、不激活本应用
//  · alwaysOnTop('screen-saver') + visibleOnAllWorkspaces({ visibleOnFullScreen:true })：
//    盖住菜单栏 / Dock / 全屏应用，环绕整块屏幕边缘
//  · backgroundThrottling:false：窗口不在前台时 CSS 动画也照常跑
//  · 抓屏排除：原生 helper 按「本应用整体排除」建 SCContentFilter（native/helper.swift），
//    本窗口不会被截进给视觉模型的画面
//
// 防闪烁纪律（macOS 上 app.dock.show / Dock 显隐都会触发 display-metrics-changed，
// 而旧实现每次事件都重建窗口并重新 show()，导致光边在启动动画播到一半时不断消失、
// 重建、重播入场动画）：
//  · display 事件只关心「屏幕集合与 bounds」变化：debounce 250ms，签名相同直接忽略
//  · 重建时保留 visible / started 状态，新窗口就绪后静默显示（不重播 0.7s 入场动画）
//  · onWindowsChanged（app.dock.show）只在首次建窗时调用一次，避免 dock 显隐 → display 事件循环
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { BrowserWindow, screen } = require('electron');
const platform = require('./platform');

const PAGE = path.join(__dirname, '..', 'src', 'rainbow-glow.html');
const WINDOW_TITLE = 'DSDiveX 彩虹光边';
const FADE_OUT_MS = 420; // > 页面 .leaving 的 200ms 淡出，留一点余量再隐藏窗口
const REBUILD_DEBOUNCE_MS = 250;
// 光边启动时播放的提示音（mac/assets/glow-start.m4a，原文件：桌面「新录音 3.m4a」，约 3.26s）
const START_SOUND = path.join(__dirname, '..', 'assets', 'glow-start.m4a');
const AFPLAY = '/usr/bin/afplay';

class GlowWindow {
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    // 新建窗口后回调（macOS 上 setVisibleOnAllWorkspaces 会把进程切成 UIElement/无程序坞图标，
    // 主进程借此重新 app.dock.show()）——只在首次建窗时调用一次
    this.onWindowsChanged = opts.onWindowsChanged || (() => {});
    this.startSound = opts.startSound || START_SOUND;
    this.soundProc = null;
    this.soundStartedAt = 0;
    this.soundDurationMs = 3400; // afplay glow-start.m4a ~3.26s, small margin
    this.recs = [];        // [{ win, displayId, ready, silent }]
    this.visible = false;
    this.hideTimer = null;
    this.rebuildTimer = null;
    this.displaysBound = false;
    this.started = false;
    this.dockEnsured = false;
    this.lastDisplaySig = '';
    this.introForReady = false; // 页面就绪时是否播放入场动画（重建恢复时为 false）
  }

  create() {
    if (!this.displaysBound) this._bindDisplays();
    if (!this.recs.length) this._buildAll();
  }

  _displaySig() {
    try {
      return screen.getAllDisplays()
        .map((d) => `${d.id}:${d.bounds.x},${d.bounds.y},${d.bounds.width},${d.bounds.height}`)
        .sort().join('|');
    } catch (_) { return ''; }
  }

  _buildAll() {
    for (const d of screen.getAllDisplays()) this._createOne(d);
    this.lastDisplaySig = this._displaySig();
    if (!this.dockEnsured) {
      this.dockEnsured = true;
      try { this.onWindowsChanged(); } catch (_) {}
    }
  }

  _createOne(display) {
    const b = platform.overlayBounds(display); // Windows 上缩 1px，避免被当成全屏置顶窗口（见 platform.overlayBounds）
    let win;
    try {
      win = new BrowserWindow({
        x: b.x, y: b.y, width: b.width, height: b.height,
        title: WINDOW_TITLE,
        frame: false, transparent: true, backgroundColor: '#00000000',
        hasShadow: false, resizable: false, movable: false,
        minimizable: false, maximizable: false, fullscreenable: false,
        skipTaskbar: true, focusable: false, acceptFirstMouse: false,
        // Windows 上必须「创建即显示」：隐藏状态下创建的窗口，之后设抓屏排除（setContentProtection→
        // WDA_EXCLUDEFROMCAPTURE）永远不生效（GetWindowDisplayAffinity 恒为 0）；macOS 保持隐藏创建。
        show: platform.isWin,
        // 关闭 macOS constrainFrameRect：否则窗口会被限制在菜单栏下方（整体下移 ~38px），
        // 顶边贴不到屏幕顶部、底边超出屏幕。
        enableLargerThanScreen: true,
        webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
      });
    } catch (e) {
      this.log('创建光边窗口失败：' + (e && e.message || e));
      return;
    }
    win.setIgnoreMouseEvents(true);
    platform.applyOverlay(win);

    const rec = { win, displayId: display.id, ready: false };
    win.webContents.once('did-finish-load', () => {
      rec.ready = true;
      // 窗口若在页面就绪前已经要求显示（例如重建时仍在显示状态），这里补发一次 show；
      // 此时不再重播入场动画（静默恢复）。
      if (this.visible && !win.isDestroyed()) {
        try { win.showInactive(); } catch (_) {}
        platform.applyOverlay(win); // 显示后再设一次：Windows 上隐藏时设的抓屏排除不生效
        this._sendShow(rec, this.introForReady === true);
      }
    });
    win.webContents.on('did-fail-load', (_e, code, desc) => {
      this.log(`光边页面加载失败：${code} ${desc}`);
    });
    win.on('closed', () => { this.recs = this.recs.filter((r) => r !== rec); });
    win.loadFile(PAGE);
    this.recs.push(rec);
  }

  _js(win, code) {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.executeJavaScript(code, true).catch((e) => {
        this.log('页面脚本失败：' + (e && e.message || e));
      });
    } catch (e) {
      this.log('页面脚本失败：' + (e && e.message || e));
    }
  }

  _sendShow(rec, intro) {
    this._js(rec.win, `window.__rainbowEdge && window.__rainbowEdge.show(${intro === false ? 'false' : 'true'})`);
  }

  // 光边启动提示音：macOS 用 afplay 播放 m4a；Windows 没有系统级 m4a 命令行播放器，
  // 改为播放同目录的 glow-start.wav（System.Media.SoundPlayer；不存在则静默跳过，不影响启动）。
  _playStartSound() {
    this._stopStartSound();
    if (platform.isMac) {
      if (!fs.existsSync(this.startSound)) {
        this.log('启动音文件不存在：' + this.startSound);
        return;
      }
      this._spawnSound(AFPLAY, [this.startSound]);
      return;
    }
    if (platform.isWin) {
      const wav = path.join(path.dirname(this.startSound), 'glow-start.wav');
      if (!fs.existsSync(wav)) {
        this.log('Windows 启动音未配置（缺少 assets/glow-start.wav），静默启动');
        return;
      }
      const safe = wav.replace(/'/g, "''");
      this._spawnSound('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
        `$p = New-Object System.Media.SoundPlayer '${safe}'; $p.Load(); $p.PlaySync()`,
      ]);
      return;
    }
  }

  _spawnSound(cmd, args) {
    try {
      const proc = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
      this.soundProc = proc;
      this.soundStartedAt = Date.now();
      proc.on('error', (e) => {
        if (this.soundProc === proc) this.soundProc = null;
        this.log('播放启动音失败：' + (e && e.message || e));
      });
      proc.on('exit', () => {
        if (this.soundProc === proc) this.soundProc = null;
      });
      this.log('播放启动音');
    } catch (e) {
      this.log('播放启动音失败：' + (e && e.message || e));
    }
  }

  _stopStartSound() {
    const proc = this.soundProc;
    this.soundProc = null;
    this.soundStartedAt = 0;
    if (!proc) return;
    try { proc.kill('SIGTERM'); } catch (_) {}
  }

  // 启动音还需播放多久（ms），语音监听据此延长静音窗口，避免录入启动音自我触发
  soundRemainingMs() {
    if (!this.soundProc) return 0;
    return Math.max(0, this.soundDurationMs - (Date.now() - this.soundStartedAt));
  }

  _showWindows(intro) {
    let n = 0;
    for (const rec of this.recs) {
      const win = rec.win;
      if (!win || win.isDestroyed()) continue;
      // 每次显示前贴回对应显示器的当前边界（分辨率 / 排列可能变过）
      try {
        const d = screen.getAllDisplays().find((x) => x.id === rec.displayId)
          || screen.getDisplayMatching(win.getBounds());
        if (d) win.setBounds(platform.overlayBounds(d));
      } catch (_) {}
      platform.applyOverlay(win); // 先置顶（隐藏时只设 Z 序），保证首帧就在最上层
      try { win.showInactive(); } catch (_) {}
      platform.applyOverlay(win); // 显示后再设一次：Windows 上隐藏时设的抓屏排除不生效
      if (rec.ready) this._sendShow(rec, intro);
      n++;
    }
    this.log((intro ? '显示彩虹光边' : '恢复彩虹光边（静默，不重播入场动画）') + `（${n} 块屏幕）`);
  }

  show() {
    this.create();
    if (this.visible) return;
    this.visible = true;
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    if (this.rebuildTimer) { clearTimeout(this.rebuildTimer); this.rebuildTimer = null; }
    if (!this.started) { this.started = true; this._playStartSound(); }
    this.introForReady = true;
    this._showWindows(true);
  }

  hide() {
    if (!this.visible) return;
    this.visible = false;
    // 启动音必须完整播完：任务结束/光边淡出都不再切断它
    for (const rec of this.recs) {
      if (rec.ready && rec.win && !rec.win.isDestroyed()) {
        this._js(rec.win, 'window.__rainbowEdge && window.__rainbowEdge.hide()');
      }
    }
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (this.visible) return; // 淡出期间又重新显示了
      for (const rec of this.recs) {
        if (rec.win && !rec.win.isDestroyed()) { try { rec.win.hide(); } catch (_) {} }
      }
      this.log('隐藏彩虹光边');
    }, FADE_OUT_MS);
  }

  _destroyWindows() {
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    const recs = this.recs;
    this.recs = [];
    for (const rec of recs) {
      if (rec.win && !rec.win.isDestroyed()) { try { rec.win.destroy(); } catch (_) {} }
    }
  }

  // 停止服务：淡出并销毁全部光边窗口、停止启动音，重置状态以便下次「启动服务」重新播放入场动画与启动音
  stop() {
    if (this.rebuildTimer) { clearTimeout(this.rebuildTimer); this.rebuildTimer = null; }
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = null; }
    this.visible = false;
    this._destroyWindows();
    this._stopStartSound();
    this.started = false;
    this.introForReady = true;
    this.log('已关闭彩虹光边');
  }

  destroy(stopSound) {
    if (this.rebuildTimer) { clearTimeout(this.rebuildTimer); this.rebuildTimer = null; }
    this.visible = false;
    this._destroyWindows();
    if (stopSound) this._stopStartSound();
  }

  _bindDisplays() {
    if (this.displaysBound) return;
    this.displaysBound = true;
    if (!screen || typeof screen.on !== 'function') return;
    // display-metrics-changed 在 Dock / 菜单栏 / 工作区变化时也会触发（屏幕几何没变），
    // 用签名过滤，只有真正有屏幕增删或 bounds 变化时才重建。
    const scheduleRebuild = (why) => {
      if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
      this.rebuildTimer = setTimeout(() => {
        this.rebuildTimer = null;
        const sig = this._displaySig();
        if (sig === this.lastDisplaySig) return;
        this.log(`显示器布局变化(${why}) → 重建光边窗口`);
        const wasVisible = this.visible;
        this._destroyWindows();
        this.introForReady = false; // 重建后的窗口静默恢复，不重播入场动画
        this._buildAll();
        if (wasVisible && !this.visible) this.visible = true;
        if (wasVisible) this._showWindows(false); // 静默恢复，不重播入场动画
      }, REBUILD_DEBOUNCE_MS);
    };
    screen.on('display-added', () => scheduleRebuild('added'));
    screen.on('display-removed', () => scheduleRebuild('removed'));
    screen.on('display-metrics-changed', () => scheduleRebuild('metrics'));
  }
}

module.exports = { GlowWindow, GLOW_WINDOW_TITLE: WINDOW_TITLE };
