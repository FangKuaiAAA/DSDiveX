'use strict';
// Guest-side helper backed by OSWorld's HTTP controller (/screenshot, /execute).
// Used by the OSWorld bridge when a task supplies vm_ip. This keeps DSDiveX's
// model/tool loop intact while avoiding VMware's filtering of host-injected input.
const http = require('http');
const crypto = require('crypto');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const JS_KEYS = {
  enter: 'enter', return: 'enter', esc: 'esc', escape: 'esc', tab: 'tab', space: 'space',
  backspace: 'backspace', delete: 'delete', del: 'delete', insert: 'insert', ins: 'insert',
  up: 'up', down: 'down', left: 'left', right: 'right', home: 'home', end: 'end',
  pageup: 'pageup', pgup: 'pageup', pagedown: 'pagedown', pgdn: 'pagedown',
  minus: '-', equal: '=', comma: ',', period: '.', slash: '/', backslash: '\\',
  semicolon: ';', quote: "'", backquote: '`', lbracket: '[', rbracket: ']',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift', win: 'win', lwin: 'win',
};

function pyKey(spec) {
  const parts = String(spec || 'enter').trim().toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  return parts.map((part) => {
    if (JS_KEYS[part]) return JS_KEYS[part];
    if (/^f(?:[1-9]|1[0-2])$/.test(part)) return part;
    if (/^[a-z0-9]$/.test(part)) return part;
    return null;
  });
}

function pngSize(buf) {
  if (buf && buf.length >= 24 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  }
  return [1920, 1080];
}

function pyTextLiteral(text) {
  const b64 = Buffer.from(String(text == null ? '' : text), 'utf8').toString('base64');
  return `base64.b64decode("${b64}").decode("utf-8")`;
}

class RemoteGuestHelper {
  constructor(baseUrl) {
    this.isRemoteGuest = true;
    this.eventHandlers = [];
    this._active = new Set();
    this._lastCaptureHash = null;
    this.useRulers = process.env.DSD_REMOTE_RAW !== '1';
    this.capturePath = 'C:\\Users\\User\\AppData\\Local\\Temp\\dsdivex_remote_capture.jpg';
    this.setBaseUrl(baseUrl || 'http://127.0.0.1:5000');
  }

  setBaseUrl(baseUrl) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    try {
      const u = new URL(this.baseUrl);
      this.host = u.hostname;
      this.port = Number(u.port || 80);
      this.localAddress = process.env.DSD_GUEST_SRC ||
        (this.host.startsWith('192.168.227.') ? '192.168.227.1' : undefined);
    } catch (_) {
      this.host = '127.0.0.1';
      this.port = 5000;
      this.localAddress = undefined;
    }
  }

  onEvent(fn) { if (typeof fn === 'function') this.eventHandlers.push(fn); }
  start() { return this; }
  stop() { this.abortPending(); }
  abortPending() {
    for (const req of this._active) { try { req.destroy(new Error('aborted')); } catch (_) {} }
    this._active.clear();
  }

  _request(method, path, body, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const raw = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = raw ? { 'Content-Type': 'application/json', 'Content-Length': raw.length } : {};
      const req = http.request({
        hostname: this.host, port: this.port, path, method, headers,
        localAddress: this.localAddress, timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          this._active.delete(req);
          const buf = Buffer.concat(chunks);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`guest HTTP ${res.statusCode}: ${buf.toString('utf8').slice(0, 200)}`));
          }
          resolve({ headers: res.headers, body: buf });
        });
      });
      this._active.add(req);
      req.on('timeout', () => req.destroy(new Error('guest request timeout')));
      req.on('error', (err) => { this._active.delete(req); reject(err); });
      if (raw) req.write(raw);
      req.end();
    });
  }

  async _json(method, path, body, timeoutMs) {
    const res = await this._request(method, path, body, timeoutMs);
    try { return JSON.parse(res.body.toString('utf8')); }
    catch (e) { throw new Error(`invalid guest JSON: ${e.message}`); }
  }

  _postForm(path, form, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const raw = Buffer.from(form, 'utf8');
      const req = http.request({
        hostname: this.host, port: this.port, path, method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': raw.length },
        localAddress: this.localAddress, timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          this._active.delete(req);
          const buf = Buffer.concat(chunks);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`guest HTTP ${res.statusCode}: ${buf.toString('utf8').slice(0, 160)}`));
          }
          resolve(buf);
        });
      });
      this._active.add(req);
      req.on('timeout', () => req.destroy(new Error('guest request timeout')));
      req.on('error', (err) => { this._active.delete(req); reject(err); });
      req.write(raw);
      req.end();
    });
  }

  async _exec(code, timeoutMs = 30000) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this._json('POST', '/execute', {
          command: ['python', '-c', code], shell: false,
        }, timeoutMs);
        if (r && r.status === 'success' && Number(r.returncode || 0) === 0) {
          return Object.assign({ ok: true }, r);
        }
        return { ok: false, error: String((r && (r.error || r.output)) || 'guest_execute_failed'), raw: r };
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await sleep(150);
      }
    }
    return { ok: false, error: String((lastErr && lastErr.message) || lastErr) };
  }

  async capture() {
    const t0 = Date.now();
    if (this.useRulers) {
      try {
        const capPath = JSON.stringify(this.capturePath);
        const code = `import os,pyautogui\nfrom PIL import Image,ImageDraw,ImageFont\nim=pyautogui.screenshot().convert('RGB')\nw,h=im.size\nov=Image.new('RGBA',(w,h),(0,0,0,0))\nd=ImageDraw.Draw(ov)\nL=48;T=30\nd.rectangle([0,0,L,h],fill=(51,56,66,120));d.rectangle([0,h-T,w,h],fill=(51,56,66,120))\nfont=None\nfor name in ('arialbd.ttf','segoeuib.ttf'):\n try: font=ImageFont.truetype(os.path.join(os.environ.get('WINDIR',r'C:\\Windows'),'Fonts',name),12);break\n except Exception: pass\nfont=font or ImageFont.load_default()\nfor n in range(0,1001,50):\n cx=int(round(n*w/1000));tick=6 if n%100==0 else 3;d.line([(cx,h-T),(cx,h-T-tick)],fill=(255,255,255,255),width=1)\n if n%100==0:\n  s=str(n);bb=d.textbbox((0,0),s,font=font);d.text((min(w-(bb[2]-bb[0])-2,max(2,cx-(bb[2]-bb[0])/2)),h-T+2),s,font=font,fill=(255,255,255,255))\n cy=int(round(n*h/1000));d.line([(L,cy),(L+tick,cy)],fill=(255,255,255,255),width=1)\n if n%100==0:\n  s=str(n);bb=d.textbbox((0,0),s,font=font);d.text((max(1,L-(bb[2]-bb[0])-8),max(1,cy-(bb[3]-bb[1])/2)),s,font=font,fill=(255,255,255,255))\npx,py=pyautogui.position();px=max(0,min(w-1,int(px)));py=max(0,min(h-1,int(py)))\npts=[(px,py),(px,py+18),(px+4,py+14),(px+7,py+21),(px+10,py+19),(px+7,py+13),(px+12,py+13)]\nd.polygon(pts,fill=(255,255,255,255));d.line(pts+[pts[0]],fill=(8,8,13,255),width=1)\nim=Image.alpha_composite(im.convert('RGBA'),ov).convert('RGB')\nim.save(${capPath},quality=68)\nprint(f'{w},{h},{px},{py}')`;
        const r = await this._exec(code, 20000);
        if (r.ok) {
          const data = await this._postForm('/file', `file_path=${encodeURIComponent(this.capturePath)}`, 10000);
          if (data && data.length > 32 && data[0] === 0xff && data[1] === 0xd8) {
            const parts = String(r.output || '').trim().split(',').map(Number);
            const width = parts[0] || 1920, height = parts[1] || 1080;
            const mousePx = [parts[2] || 0, parts[3] || 0];
            this._lastCaptureHash = crypto.createHash('sha256').update(data).digest('hex');
            return {
              ok: true, desktop_b64: data.toString('base64'), mime: 'image/jpeg',
              desktop_dim: [width, height], canvas_dim: [width, height], desktop_bytes: data.length,
              full_px: [width, height], mouse_px: mousePx,
              app_snapshot: { ts_ms: Date.now(), running: [], windows: [], front: {} },
              total_ms: Date.now() - t0,
            };
          }
        }
      } catch (_) {}
    }
    const res = await this._request('GET', '/screenshot', null, 20000);
    const data = res.body;
    const [width, height] = pngSize(data);
    this._lastCaptureHash = crypto.createHash('sha256').update(data).digest('hex');
    return {
      ok: true, desktop_b64: data.toString('base64'), mime: 'image/png',
      desktop_dim: [width, height], canvas_dim: [width, height], desktop_bytes: data.length,
      full_px: [width, height], mouse_px: null,
      app_snapshot: { ts_ms: Date.now(), running: [], windows: [], front: {} },
      total_ms: Date.now() - t0,
    };
  }

  async waitUi(spec) {
    const s = spec || {};
    const waitMs = Math.max(40, Math.min(400, Number(s.nochange_ms) || 160));
    await sleep(Math.min(120, waitMs));
    let res;
    try {
      const cur = await this._request('GET', '/screenshot', null, 8000);
      const hash = crypto.createHash('sha256').update(cur.body).digest('hex');
      if (this._lastCaptureHash && hash !== this._lastCaptureHash) {
        this._lastCaptureHash = hash;
        return { ok: true, status: 'confirmed', source: 'visual', changed: true, elapsed_ms: Math.min(waitMs, 120) };
      }
      await sleep(Math.max(0, waitMs - 120));
      const cur2 = await this._request('GET', '/screenshot', null, 8000);
      const hash2 = crypto.createHash('sha256').update(cur2.body).digest('hex');
      if (this._lastCaptureHash && hash2 !== this._lastCaptureHash) {
        this._lastCaptureHash = hash2;
        return { ok: true, status: 'confirmed', source: 'visual', changed: true, elapsed_ms: waitMs };
      }
      return { ok: true, status: 'no_change', source: 'none', changed: false, elapsed_ms: waitMs };
    } catch (e) {
      return { ok: false, status: 'no_change', source: 'none', changed: false, elapsed_ms: waitMs, error: String(e.message || e) };
    }
  }

  async click(x, y, button, _wait, clicks) {
    const b = Number(button) === 2 ? 'right' : 'left';
    const n = Math.max(1, Math.min(3, Number(clicks) || 1));
    const code = `import pyautogui,time\npyautogui.click(x=${Math.round(x)}, y=${Math.round(y)}, button=${JSON.stringify(b)}, clicks=${n}, interval=0.08)\ntime.sleep(0.04)`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, trusted: true, clicks: n } : { ok: false, error: r.error };
  }

  async drag(x1, y1, x2, y2, steps, ms, _wait) {
    const n = Math.max(2, Math.min(30, Number(steps) || 5));
    const per = Math.max(0.005, Math.min(0.1, (Number(ms) || 40) / 1000 / n));
    const code = `import pyautogui,time\npyautogui.moveTo(${Math.round(x1)},${Math.round(y1)})\npyautogui.mouseDown()\nfor i in range(1,${n + 1}):\n pyautogui.moveTo(round(${x1}+(${x2}-${x1})*i/${n}),round(${y1}+(${y2}-${y1})*i/${n}),_pause=False)\n time.sleep(${per})\ntime.sleep(0.04)\npyautogui.mouseUp()`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, trusted: true } : { ok: false, error: r.error };
  }

  async scroll(x, y, dir, count, _wait) {
    const n = Math.max(1, Math.min(10, Number(count) || 3)) * (String(dir).toLowerCase() === 'up' ? 1 : -1);
    const code = `import pyautogui,time\npyautogui.scroll(${n}, x=${Math.round(x)}, y=${Math.round(y)})\ntime.sleep(0.04)`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, trusted: true } : { ok: false, error: r.error };
  }

  async typeText(text, _wait) {
    const lit = pyTextLiteral(text);
    const code = `import base64,time,pyautogui\ns=${lit}\nif all(ord(c)<128 for c in s):\n pyautogui.write(s,interval=0.025)\nelse:\n import tkinter as tk\n r=tk.Tk();r.withdraw();r.clipboard_clear();r.clipboard_append(s);r.update();pyautogui.hotkey('ctrl','v');time.sleep(0.25);r.destroy()\n`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, trusted: true, chars: String(text).length, method: 'guest-pyautogui' } : { ok: false, error: r.error };
  }

  async key(key, _wait) {
    const parts = pyKey(key);
    if (!parts.length || parts.some((p) => p == null)) return { ok: false, error: 'unknown_key', key };
    const code = parts.length > 1
      ? `import pyautogui,time\npyautogui.hotkey(${parts.map((p) => JSON.stringify(p)).join(',')})\ntime.sleep(0.04)`
      : `import pyautogui,time\npyautogui.press(${JSON.stringify(parts[0])})\ntime.sleep(0.04)`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, trusted: true, key } : { ok: false, error: r.error };
  }

  async openApp(name) {
    const lit = pyTextLiteral(name);
    const code = `import base64,time,pyautogui\ns=${lit}\npyautogui.hotkey('win','r')\ntime.sleep(.35)\npyautogui.write(s,interval=.03)\npyautogui.press('enter')\ntime.sleep(.2)`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, activated: true, name: String(name) } : { ok: false, error: r.error };
  }

  async openFinder(path) {
    const lit = pyTextLiteral(path);
    const code = `import base64,subprocess\ns=${lit}\nsubprocess.Popen(['explorer',s])`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, path: String(path), is_dir: true } : { ok: false, error: r.error, path };
  }

  async dock() { return { ok: true, apps: [] }; }
  async win() { return { ok: true, windows: [] }; }
  async axact() { return { ok: false, error: 'guest_ax_unavailable' }; }
  async controlCenter() { return { ok: true, opened: false, already_open: false }; }
  async spotlight(query) {
    const lit = pyTextLiteral(query || '');
    const code = `import base64,time,pyautogui\npyautogui.hotkey('win','s');time.sleep(.35);s=${lit}\nif s: pyautogui.write(s,interval=.03)\ntime.sleep(.15)`;
    const r = await this._exec(code);
    return r.ok ? { ok: true, query: query || '' } : { ok: false, error: r.error };
  }

  async sysinfo() {
    return {
      ok: true, front: { pid: 0, name: 'Windows Guest', bundle: 'windows-guest' },
      vm_console: true, installed: [], running: [], windows: [],
    };
  }
  async info() {
    return { ok: true, trusted: true, screen_recording: true, front: { pid: 0, name: 'Windows Guest', bundle: 'windows-guest' } };
  }
  async perms() { return { ok: true, ax: false, screen: true, listen: true }; }
  async requestPerms() { return { ok: true }; }
  async trusted() { return { ok: true, trusted: true, screen_recording: true }; }
  async axtree() { return { ok: false, error: 'guest_ax_unavailable', lines: [] }; }
  async quickState() { return { ok: true, ts_ms: Date.now(), running: [], windows: [], front: {} }; }
}

module.exports = { RemoteGuestHelper, pyKey };
