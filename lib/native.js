'use strict';
// Long-lived wrapper around the native helper. Protocol is id-multiplexed so several
// commands (e.g. a batch of up to 3 parallel tools) can be in flight at once; the
// helper answers out of order with the same "id". Async events (double_esc) have no id.
const { spawn } = require('child_process');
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
    this._generation = 0;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = false;
    this.eventHandlers = [];
    this.pointerEpoch = 0;
    this.movingPointer = false;
    this._capInflight = null; // 进行中的 capture（并发去重：同一时刻只让 helper 出一张图）
    this._lastCapture = null;  // 最近一张成功抓屏（抓屏瞬时失败时由 agent 兜底使用）
  }

  // Async events pushed by the helper (e.g. {"event":"double_esc"}).
  onEvent(fn) { if (typeof fn === 'function') this.eventHandlers.push(fn); }

  start() {
    if (this.proc) return;
    if (!fs.existsSync(this.bin)) throw new Error(platform.helperMissingHint(this.bin));
    const proc = spawn(this.bin, this.cmd.args || [], platform.helperSpawnOptions());
    this.proc = proc;
    this.lastError = null;
    this.stderrTail = '';
    proc.stderr.on('data', (d) => {
      if (this.proc !== proc) return;
      const s = String(d || '');
      this.stderrTail = (this.stderrTail + s).slice(-2048);
      try { process.stderr.write(s); } catch (_) {}
    });
    const fail = (e) => {
      if (this.proc !== proc) return;
      this.lastError = 'helper failed: ' + String(e && e.message || e);
      this._failPending(this.lastError);
      this.proc = null;
      this.ready = false;
      try { proc.kill(); } catch (_) {}
    };
    proc.on('error', fail);
    proc.stdin.on('error', fail);
    // Scan each decoded chunk once. A raw PNG may span hundreds of chunks.
    // Never rescan the accumulated prefix or share it across helper restarts.
    const parts = [];
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      let start = 0;
      while (this.proc === proc) {
        const end = chunk.indexOf('\n', start);
        if (end < 0) {
          if (start < chunk.length) parts.push(chunk.slice(start));
          return;
        }
        const tail = chunk.slice(start, end);
        if (parts.length) parts.push(tail);
        const line = (parts.length ? parts.join('') : tail).replace(/\r$/, '');
        parts.length = 0;
        if (line) this._handleLine(line);
        start = end + 1;
      }
    });
    proc.on('exit', (code, signal) => {
      // A stopped helper can exit after its replacement has already started.
      if (this.proc !== proc) return;
      const stderr = (this.stderrTail || '').trim().split('\n').slice(-2).join(' | ');
      const codeHex = code == null ? '' : ('0x' + (code >>> 0).toString(16).toUpperCase());
      let extra = '';
      if (code && (code >>> 0) >= 0xC0000000) {
        const u = code >>> 0;
        extra = '（进程崩溃：' + (u === 0xC0000005 ? '访问冲突 0xC0000005' : u === 0xC0000409 ? '快速失败 0xC0000409' : (u === 0xC00000FD ? '栈溢出 0xC00000FD' : '异常码 ' + codeHex)) + '；详情见 userData\\helper_fault.log）';
      }
      const reason = this.lastError || ('helper exited (code=' + code + (signal ? ', signal=' + signal : '') + ')' + extra + (stderr ? ': ' + stderr : ''));
      this.lastExitError = reason;
      this._failPending(reason);
      this.proc = null;
      this.ready = false;
    });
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

  _reset() {
    this._generation++;
    this._failPending('helper restarted');
    this._lastCapture = null;
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    if (proc) { try { proc.kill('SIGKILL'); } catch (_) {} }
  }

  _failPending(reason) {
    const jobs = Array.from(this.pending.values());
    this.pending.clear();
    this._capInflight = null;
    for (const j of jobs) { try { j.reject(new Error(reason)); } catch (_) {} }
  }

  async pointerInput(obj, timeoutMs) {
    this.pointerEpoch++;
    this.movingPointer = true;
    try { return await this.send(obj, timeoutMs); }
    finally { this.movingPointer = false; }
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
    const generation = this._generation;
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this._generation !== generation) throw new Error('helper restarted');
      try {
        const out = await this.send({ cmd: 'capture', ...(platform.isWin ? { guard: true } : {}) }, CAPTURE_TIMEOUT_MS);
        if (out && out.ok) {
          if (this._generation !== generation) throw new Error('helper restarted');
          if (!out.stale) {
            this._lastCapture = out;
            this._lastCaptureAt = performance.now();
          }
          return out;
        }
        lastErr = new Error((out && out.error) || 'capture_failed');
      } catch (e) { lastErr = e; }
      if (this._generation !== generation) throw lastErr;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 150));
    }
    throw lastErr || new Error('capture_failed');
  }

  lastCapture() {
    // Match the Windows helper's fallback limit. Never refresh the age on a stale reply.
    if (platform.isWin && performance.now() - this._lastCaptureAt > 5000) return null;
    return this._lastCapture;
  }
  sysinfo() { return this.send({ cmd: 'sysinfo' }, 8000); }
  watchStatus() { return this.send({ cmd: 'status' }, 2000); }
  waitUi(spec) {
    const m = { cmd: 'wait_ui' };
    if (spec) m.wait = spec;
    // Include events that arrived during the last input, before the streamed batch ended.
    if (platform.isWin && this.proc && this.nextId > 1 && !this.pending.size) m.after_id = this.nextId - 1;
    return this.send(m, 2500);
  }
  axtree() { return this.send({ cmd: 'axtree' }, 8000); }
  axact(ref, act, text, wait, target) { const m = { target, cmd: 'axact', ref, act: act || 'press', text: text || '' }; if (wait) m.wait = wait; return this.send(m, 5000); }
  typeText(text, wait, target) { const m = { target, cmd: 'type', text }; if (wait) m.wait = wait; return this.send(m, 6000); }
  key(key, wait, target) { const m = { target, cmd: 'key', key }; if (wait) m.wait = wait; return this.send(m, 4000); }
  click(x, y, button, wait, clicks, target) { const m = { target, cmd: 'click', x, y, button: button || 1 }; if (clicks && clicks > 1) m.clicks = clicks; if (wait) m.wait = wait; return this.pointerInput(m, 4000); }
  drag(x1, y1, x2, y2, steps, ms, wait, target) { const m = { target, cmd: 'drag', x1, y1, x2, y2, steps: steps || 5, ms: ms || 40 }; if (wait) m.wait = wait; return this.pointerInput(m, 6000); }
  scroll(x, y, dir, count, wait, target) { const m = { target, cmd: 'scroll', x, y, dir, count }; if (wait) m.wait = wait; return this.pointerInput(m, 5000); }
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
    this._generation++;
    this._lastCapture = null;
    const proc = this.proc;
    if (!proc) return;
    try { proc.stdin.write(JSON.stringify({ id: this.nextId++, cmd: 'quit' }) + '\n'); } catch (_) {}
    setTimeout(() => { if (this.proc === proc) proc.kill(); }, 300);
  }
}

module.exports = { NativeHelper };
