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
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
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
    });
    this.proc.on('exit', (code, signal) => {
      const stderr = (this.stderrTail || '').trim().split('\n').slice(-2).join(' | ');
      const reason = this.lastError || ('helper exited (code=' + code + (signal ? ', signal=' + signal : '') + ')' + (stderr ? ': ' + stderr : ''));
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
    if (this.rl) { try { this.rl.close(); } catch (_) {} this.rl = null; }
    if (this.proc) { try { this.proc.kill('SIGKILL'); } catch (_) {} this.proc = null; }
    this.ready = false;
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
  capture() { return this.send({ cmd: 'capture' }, 8000); }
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
