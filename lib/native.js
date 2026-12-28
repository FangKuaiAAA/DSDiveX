'use strict';
// Long-lived wrapper around the Swift helper. Protocol is id-multiplexed so several
// commands (e.g. a batch of up to 3 parallel tools) can be in flight at once; the
// helper answers out of order with the same "id". Async events (double_esc) have no id.
const { spawn } = require('child_process');
const readline = require('readline');
const path = require('path');
const fs = require('fs');
const platform = require('./platform');

const SEND_TIMEOUT_MS = 7000; // a stuck capture/click must never freeze the agent loop
const CAPTURE_TIMEOUT_MS = 8000;

class NativeHelper {
  constructor() {
    this.cmd = platform.helperCommand(path.join(__dirname, '..'));
    this.bin = this.cmd.cmd;
    this.proc = null;
    this.rl = null;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = false;
    this.eventHandlers = [];
    this._capInflight = null; // 进行中的 capture（并发去重：同一时刻只让 helper 出一张图）
    this._lastCapture = null;  // 最近一张成功抓屏（抓屏瞬时失败时由 agent 兜底使用）
  }

  // Async events pushed by the helper (e.g. {"event":"double_esc"}).
  onEvent(fn) { if (typeof fn === 'function') this.eventHandlers.push(fn); }

  start() {
    if (this.proc) return;
    if (!fs.existsSync(this.bin)) throw new Error(platform.helperMissingHint(this.bin));
    this.proc = spawn(this.bin, this.cmd.args || [], platform.helperSpawnOptions());
    this.stderrTail = '';
    this.proc.stderr.on('data', (d) => {
      const s = String(d || '');
      this.stderrTail = (this.stderrTail + s).slice(-2048);
      try { process.stderr.write(s); } catch (_) {}
    });
    this.proc.on('error', (e) => {
      this.lastError = 'helper spawn failed: ' + String(e && e.message || e);
      // spawn 失败（找不到 python.exe 等）时不会有 exit 事件：立刻让所有等待中的请求失败，
      // 否则 capture 会一直等到 8s 超时，上层显示「屏幕抓取失败（未获取到结果）」。
      this._failPending(this.lastError);
    });
    // 注意：helper 的响应行很大（整屏抓屏 base64 ≈ 160KB）+ 多个并发请求同时回包时，
    // 旧式单行 readline 在多次 data 块拼行时偶发丢行（表现为某个 capture 的应答永远等不到 →
    // 8s 超时 → 上层「屏幕抓取失败」）。这里改成显式按 \n 分帧的 Buffer 缓冲解析，跨块/多行并发都稳。
    this._outBuf = '';
    this.proc.stdout.setEncoding('utf8');
    this._onStdoutData = (chunk) => {
      this._outBuf += chunk;
      let idx;
      while ((idx = this._outBuf.indexOf('\n')) >= 0) {
        const line = this._outBuf.slice(0, idx).replace(/\r$/, '');
        this._outBuf = this._outBuf.slice(idx + 1);
        if (!line) continue;
        this._handleLine(line);
      }
    };
    this.proc.stdout.on('data', this._onStdoutData);
    this.ready = true;
  }

  _handleLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (msg && typeof msg.event === 'string') {
      for (const fn of this.eventHandlers) { try { fn(msg); } catch (_) {} }
      return;
    }
    const id = msg && msg.id;
    if (id == null) return;
    const job = this.pending.get(id);
    if (!job) return;
    this.pending.delete(id);
    job.resolve(msg);
  }

  _attachExit() {
    this.proc.on('exit', (code, signal) => {
      const stderr = (this.stderrTail || '').trim().split('\n').slice(-2).join(' | ');
      const codeHex = code == null ? '' : ('0x' + (code >>> 0).toString(16).toUpperCase());
      let extra = '';
      if (code && (code >>> 0) >= 0xC0000000) {
        const u = code >>> 0;
        extra = '（进程崩溃：' + (u === 0xC0000005 ? '访问冲突 0xC0000005' : u === 0xC0000409 ? '快速失败 0xC0000409' : (u === 0xC00000FD ? '栈溢出 0xC00000FD' : '异常码 ' + codeHex)) + '；详情见 userData\\helper_fault.log）';
      }
      const reason = this.lastError || ('helper exited (code=' + code + (signal ? ', signal=' + signal : '') + ')' + extra + (stderr ? ': ' + stderr : ''));
      this._capInflight = null;
      this.lastExitError = reason;
      const jobs = Array.from(this.pending.values());
      this.pending.clear();
      for (const j of jobs) { try { j.reject(new Error(reason)); } catch (_) {} }
      this.proc = null;
      this.ready = false;
    });
    this.ready = true;
  }

  _reset() {
    const jobs = Array.from(this.pending.values());
    this.pending.clear();
    for (const j of jobs) { try { j.reject(new Error('helper restarted')); } catch (_) {} }
    if (this.proc) { try { this.proc.stdout.removeListener('data', this._onStdoutData); } catch (_) {} }
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch (_) {} this.proc = null; }
    this.ready = false;
    this._capInflight = null;
  }

  _failPending(reason) {
    const jobs = Array.from(this.pending.values());
    this.pending.clear();
    this._capInflight = null;
    for (const j of jobs) { try { j.reject(new Error(reason)); } catch (_) {} }
  }

  send(obj, timeoutMs) {
    this.start();
    const limit = timeoutMs || SEND_TIMEOUT_MS;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.pending.delete(id);
        reject(new Error('helper timeout (' + (obj.cmd || '?') + ')'));
      }, limit);
      const job = {
        resolve: (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); },
        reject: (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); },
      };
      this.pending.set(id, job);
      try {
        this.proc.stdin.write(JSON.stringify(Object.assign({ id }, obj)) + '\n');
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        try { job.reject(e); } catch (_) {}
      }
    });
  }

  info(excludePid, excludeOwners, ownerContains) {
    const msg = { cmd: 'info', exclude_pid: excludePid == null ? -1 : excludePid, exclude_owners: excludeOwners || [] };
    if (ownerContains) msg.owner_contains = ownerContains;
    return this.send(msg);
  }
  capture() {
    // 并发去重：同一时刻只向 helper 发一个 capture（Agent 主循环 + wait_ui/重试 同时要图时共用同一张），
    // 避免整屏 GDI+Pillow 编码叠在一起把慢机器拖到 8s 超时（上层表现为「屏幕抓取失败」）。
    if (this._capInflight) return this._capInflight;
    const p = this._captureOnce().finally(() => { if (this._capInflight === p) this._capInflight = null; });
    this._capInflight = p;
    return p;
  }

  async _captureOnce() {
    // 超时/同步失败时重试一次（helper 若恰好同步失败、或上一张卡住后恢复，重试通常能拿到图）
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const out = await this.send({ cmd: 'capture' }, CAPTURE_TIMEOUT_MS);
        if (out && out.ok) { this._lastCapture = out; return out; }
        lastErr = new Error((out && out.error) || 'capture_failed');
      } catch (e) { lastErr = e; }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    }
    throw lastErr || new Error('capture_failed');
  }

  lastCapture() { return this._lastCapture; }
  sysinfo() { return this.send({ cmd: 'sysinfo' }, 8000); }
  watchStatus() { return this.send({ cmd: 'status' }, 2000); }
  waitUi(spec) { const m = { cmd: 'wait_ui' }; if (spec) m.wait = spec; return this.send(m, 2500); }
  axtree() { return this.send({ cmd: 'axtree' }, 8000); }
  axact(ref, act, text, wait) { const m = { cmd: 'axact', ref, act: act || 'press', text: text || '' }; if (wait) m.wait = wait; return this.send(m, 5000); }
  typeText(text, wait) { const m = { cmd: 'type', text }; if (wait) m.wait = wait; return this.send(m, 6000); }
  key(key, wait) { const m = { cmd: 'key', key }; if (wait) m.wait = wait; return this.send(m, 4000); }
  click(x, y, button, wait, clicks) { const m = { cmd: 'click', x, y, button: button || 1 }; if (clicks && clicks > 1) m.clicks = clicks; if (wait) m.wait = wait; return this.send(m, 4000); }
  drag(x1, y1, x2, y2, steps, ms, wait) { const m = { cmd: 'drag', x1, y1, x2, y2, steps: steps || 5, ms: ms || 40 }; if (wait) m.wait = wait; return this.send(m, 6000); }
  scroll(x, y, dir, count, wait) { const m = { cmd: 'scroll', x, y, dir, count }; if (wait) m.wait = wait; return this.send(m, 5000); }
  openApp(name) { return this.send({ cmd: 'open_app', name }, 9000); }
  openFinder(p) { return this.send({ cmd: 'open_finder', path: p }, 9000); }
  dock(action, name) { const m = { cmd: 'dock', action: action || 'list' }; if (name) m.name = name; return this.send(m, 6000); }
  win(params) { return this.send(Object.assign({ cmd: 'win' }, params || {}), 6000); }
  spotlight(query, enter) { return this.send({ cmd: 'spotlight', query: query || '', enter: !!enter }, 9000); }
  quickState() { return this.send({ cmd: 'quickstate' }, 2500); } // 轻量 App 快照（前台/运行中/窗口）
  controlCenter(action) { return this.send({ cmd: 'control_center', action: action || 'open' }, 3000); }
  perms() { return this.send({ cmd: 'perms' }, 3000); }
  requestPerms() { return this.send({ cmd: 'request_perms' }, 4000); }
  trusted() { return this.send({ cmd: 'trusted' }, 3000); }
  abortPending() { this._reset(); }
  stop() {
    if (!this.proc) return;
    try { this.proc.stdin.write(JSON.stringify({ id: this.nextId++, cmd: 'quit' }) + '\n'); } catch (_) {}
    setTimeout(() => { if (this.proc) this.proc.kill(); }, 300);
  }
}

module.exports = { NativeHelper };
