'use strict';
// Full-screen transparent click-through overlay for model annotations + HUD toasts.
// Excluded from screenshots by native helper (own app window, title != 设置).
const path = require('path');
const { BrowserWindow, screen } = require('electron');
const platform = require('./platform');

const WINDOW_TITLE = 'DSDiveX 标注';

class AnnotationWindow {
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this.win = null;
    this.ready = false;
    this.items = [];
    this.pendingHud = '';
  }

  _ensure() {
    if (this.win && !this.win.isDestroyed()) return;
    const b = platform.overlayBounds(screen.getPrimaryDisplay()); // Windows 上缩 1px，避免被当成全屏置顶窗口
    this.ready = false;
    this.win = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      title: WINDOW_TITLE,
      frame: false, transparent: true, backgroundColor: '#00000000',
      hasShadow: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, focusable: false, acceptFirstMouse: false,
      show: platform.isWin, // Windows 上创建即显示，否则抓屏排除设不上（同 glowWindow）
      enableLargerThanScreen: true,
      webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
    });
    this.win.setIgnoreMouseEvents(true);
    platform.applyOverlay(this.win);
    this.win.webContents.once('did-finish-load', () => {
      this.ready = true;
      this._push();
      if (this.pendingHud) { const t = this.pendingHud; this.pendingHud = ''; this.hud(t); }
    });
    this.win.on('closed', () => { this.win = null; this.ready = false; });
    this.win.loadFile(path.join(__dirname, '..', 'src', 'annotation.html'));
    try { this.win.showInactive(); } catch (_) {}
    platform.applyOverlay(this.win); // 显示后再置顶一次（Windows 上隐藏时设的抓屏排除不生效）
  }

  _js(code) {
    if (!this.win || this.win.isDestroyed()) return;
    try { this.win.webContents.executeJavaScript(code, true).catch(() => {}); } catch (_) {}
  }

  _push() {
    this._js('window.__setAnnotations && window.__setAnnotations(' + JSON.stringify(this.items) + ')');
  }

  add(a) {
    const x = Math.max(0, Math.min(1000, Math.round(Number(a && a.x) || 0)));
    const y = Math.max(0, Math.min(1000, Math.round(Number(a && a.y) || 0)));
    const text = Array.from(String((a && a.text) || '')).slice(0, 15).join('');
    if (!text) return;
    this._ensure();
    this.items.push({ x, y, text });
    if (this.items.length > 24) this.items.shift();
    this._push();
  }

  hud(text) {
    const t = String(text || '').slice(0, 60);
    if (!t) return;
    this._ensure();
    if (!this.ready) { this.pendingHud = t; return; }
    this._js('window.__hud && window.__hud(' + JSON.stringify(t) + ')');
  }

  clear() {
    this.items = [];
    if (this.ready) this._push();
  }

  destroy() {
    this.items = [];
    if (this.win && !this.win.isDestroyed()) { try { this.win.destroy(); } catch (_) {} }
    this.win = null; this.ready = false;
  }
}

module.exports = { AnnotationWindow };
