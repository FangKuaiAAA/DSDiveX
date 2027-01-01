'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const MCP_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_TIMEOUT_MS = 300000;
const MAX_RESULT_CHARS = 16000;

function expandHome(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return raw;
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function normalizeStringMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    const k = String(key || '').trim();
    if (!k) continue;
    out[k] = String(val == null ? '' : val);
  }
  return out;
}

function parseServersConfig(raw) {
  let source = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return {};
    try { source = JSON.parse(text); }
    catch (e) { throw new Error('MCP 配置不是有效 JSON：' + (e && e.message || e)); }
  }
  if (source == null) return {};
  if (typeof source !== 'object' || Array.isArray(source)) throw new Error('MCP 配置必须是“服务器名称 → 配置”的 JSON 对象');
  const out = {};
  for (const [rawName, rawCfg] of Object.entries(source)) {
    const name = String(rawName || '').trim();
    if (!name) throw new Error('MCP 服务器名称不能为空');
    if (name.length > 80) throw new Error(`MCP 服务器名称过长：${name.slice(0, 32)}…`);
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) throw new Error(`MCP 服务器“${name}”的配置必须是对象`);
    const cfg = Object.assign({}, rawCfg);
    const transport = String(cfg.transport || (cfg.command ? 'stdio' : cfg.url ? 'http' : 'stdio')).toLowerCase();
    if (!['stdio', 'http'].includes(transport)) throw new Error(`MCP 服务器“${name}”仅支持 stdio 或 http 传输`);
    const timeoutRaw = Number(cfg.timeoutMs);
    const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.round(timeoutRaw))) : DEFAULT_TIMEOUT_MS;
    if (transport === 'stdio') {
      const command = String(cfg.command || '').trim();
      if (!command) throw new Error(`MCP 服务器“${name}”缺少 command`);
      const args = Array.isArray(cfg.args) ? cfg.args.map((x) => String(x)) : [];
      const cwd = String(cfg.cwd || '').trim();
      out[name] = { transport, command, args, cwd, env: normalizeStringMap(cfg.env), timeoutMs };
    } else {
      const url = String(cfg.url || '').trim();
      let parsed;
      try { parsed = new URL(url); } catch (_) { throw new Error(`MCP 服务器“${name}”的 url 无效`); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`MCP 服务器“${name}”的 url 必须使用 http 或 https`);
      out[name] = { transport, url, headers: normalizeStringMap(cfg.headers), timeoutMs };
    }
  }
  return out;
}

function normalizeServersText(raw) {
  return JSON.stringify(parseServersConfig(raw), null, 2);
}

function quoteCmdArg(value) {
  const s = String(value == null ? '' : value);
  return '"' + s.replace(/"/g, '""') + '"';
}

function windowsCommand(command, args) {
  const base = path.basename(command).toLowerCase();
  const needsShell = /^(?:npm|npx|pnpm|yarn)(?:\.cmd)?$/i.test(base) || /\.(?:cmd|bat)$/i.test(command);
  if (!needsShell) return { file: command, args };
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', [command, ...args].map(quoteCmdArg).join(' ')],
  };
}

function terminateTree(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { proc.kill(); } catch (_) {} });
    } catch (_) { try { proc.kill(); } catch (_) {} }
  } else {
    try { proc.kill('SIGTERM'); } catch (_) {}
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, 600).unref();
  }
}

function parseSseMessages(text) {
  const out = [];
  for (const block of String(text || '').split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data) continue;
    try { out.push(JSON.parse(data)); } catch (_) {}
  }
  return out;
}

class McpClient {
  constructor(name, config) {
    this.name = name;
    this.config = config;
    this.transport = config.transport;
    this.proc = null;
    this.rl = null;
    this.nextId = 0;
    this.pending = new Map();
    this.connected = false;
    this.connecting = null;
    this.tools = [];
    this.toolMap = new Map();
    this.serverInfo = null;
    this.protocolVersion = '';
    this.sessionId = '';
    this.lastError = '';
    this.stderrTail = [];
  }

  _stderr(line) {
    const text = String(line || '').trim();
    if (!text) return;
    this.stderrTail.push(text);
    if (this.stderrTail.length > 20) this.stderrTail.shift();
  }

  _rejectPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  _startStdio() {
    const cfg = this.config;
    const cwdRaw = expandHome(cfg.cwd || os.homedir());
    const cwd = path.resolve(cwdRaw);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`MCP 工作目录不存在：${cwd}`);
    const env = Object.assign({}, process.env, cfg.env || {});
    const launch = process.platform === 'win32' ? windowsCommand(cfg.command, cfg.args || []) : { file: cfg.command, args: cfg.args || [] };
    this.proc = spawn(launch.file, launch.args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (chunk) => {
      for (const line of String(chunk || '').split(/\r?\n/)) this._stderr(line);
    });
    this.proc.stdin.on('error', (e) => this._stderr('stdin: ' + (e && e.message || e)));
    this.proc.on('error', (e) => {
      this.lastError = String(e && e.message || e);
      this.connected = false;
      this._rejectPending(new Error(`MCP 服务器“${this.name}”启动失败：${this.lastError}`));
    });
    this.proc.on('exit', (code, signal) => {
      this.connected = false;
      const tail = this.stderrTail.slice(-5).join(' | ');
      const reason = `MCP 服务器“${this.name}”已退出（code=${code == null ? '?' : code}${signal ? ', signal=' + signal : ''}${tail ? '：' + tail : ''}）`;
      this.lastError = reason;
      this._rejectPending(new Error(reason));
    });
    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const text = String(line || '').trim();
      if (!text) return;
      let msg;
      try { msg = JSON.parse(text); } catch (_) { return; }
      if (msg && msg.id != null && this.pending.has(msg.id)) {
        const item = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.error) item.reject(new Error(`${msg.error.message || 'MCP error'}${msg.error.code != null ? ' (' + msg.error.code + ')' : ''}`));
        else item.resolve(msg.result || {});
      }
    });
  }

  async _stdioRequest(message, timeoutMs) {
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) throw new Error(`MCP 服务器“${this.name}”未运行`);
    const id = message.id;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`MCP 请求超时（${this.name}: ${message.method}）`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify(message) + '\n', (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async _httpRequest(message, timeoutMs, expectResponse) {
    const headers = Object.assign({}, this.config.headers || {}, {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    });
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined;
    const res = await fetch(this.config.url, { method: 'POST', headers, body: JSON.stringify(message), signal });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`MCP HTTP ${res.status}：${body.slice(0, 300) || res.statusText}`);
    }
    if (!expectResponse || res.status === 202 || res.status === 204) return {};
    const raw = await res.text();
    if (!raw.trim()) return {};
    let messages = [];
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream')) messages = parseSseMessages(raw);
    else {
      try { messages = [JSON.parse(raw)]; }
      catch (_) { throw new Error(`MCP HTTP 返回了无效 JSON：${raw.slice(0, 200)}`); }
    }
    const wanted = message.id;
    const answer = messages.find((m) => m && m.id === wanted) || messages.find((m) => m && (m.result != null || m.error != null));
    if (!answer) throw new Error('MCP HTTP 响应中没有匹配的 JSON-RPC 结果');
    if (answer.error) throw new Error(`${answer.error.message || 'MCP error'}${answer.error.code != null ? ' (' + answer.error.code + ')' : ''}`);
    return answer.result || {};
  }

  async request(method, params, timeoutMs) {
    const id = ++this.nextId;
    const message = { jsonrpc: '2.0', id, method, params: params || {} };
    const limit = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || this.config.timeoutMs || DEFAULT_TIMEOUT_MS));
    if (this.transport === 'http') return await this._httpRequest(message, limit, true);
    return await this._stdioRequest(message, limit);
  }

  async notify(method, params, timeoutMs) {
    const message = { jsonrpc: '2.0', method, params: params || {} };
    const limit = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || this.config.timeoutMs || DEFAULT_TIMEOUT_MS));
    if (this.transport === 'http') { await this._httpRequest(message, limit, false); return; }
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) throw new Error(`MCP 服务器“${this.name}”未运行`);
    this.proc.stdin.write(JSON.stringify(message) + '\n');
  }

  async connect() {
    if (this.connected) return this;
    if (this.connecting) return await this.connecting;
    this.connecting = (async () => {
      this.lastError = '';
      if (this.transport === 'stdio') this._startStdio();
      const init = await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'DSDiveX', version: '0.4.1' },
      });
      this.serverInfo = init && init.serverInfo || {};
      this.protocolVersion = String(init && init.protocolVersion || MCP_PROTOCOL_VERSION);
      await this.notify('notifications/initialized', {});
      this.connected = true;
      await this.refreshTools();
      return this;
    })();
    try { return await this.connecting; }
    catch (e) {
      this.lastError = String(e && e.message || e);
      this.close();
      throw e;
    } finally { this.connecting = null; }
  }

  async refreshTools() {
    const all = [];
    let cursor = undefined;
    for (let page = 0; page < 50; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {});
      for (const tool of Array.isArray(result && result.tools) ? result.tools : []) {
        if (tool && tool.name && !all.some((x) => x.name === tool.name)) all.push(tool);
      }
      cursor = result && result.nextCursor;
      if (!cursor) break;
    }
    this.tools = all;
    this.toolMap = new Map(all.map((tool) => [tool.name, tool]));
    return all.slice();
  }

  async listTools(force = false) {
    if (!this.connected) await this.connect();
    else if (force || !this.tools.length) await this.refreshTools();
    return this.tools.slice();
  }

  async toolInfo(name) {
    if (!this.connected) await this.connect();
    if (!this.toolMap.has(name)) await this.refreshTools();
    return this.toolMap.get(name) || null;
  }

  async callTool(name, args) {
    if (!this.connected) await this.connect();
    const result = await this.request('tools/call', { name: String(name), arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {} });
    return result || {};
  }

  close() {
    this.connected = false;
    this.connecting = null;
    this.pending.forEach(({ timer, reject }) => {
      clearTimeout(timer);
      try { reject(new Error(`MCP 客户端已关闭：${this.name}`)); } catch (_) {}
    });
    this.pending.clear();
    try { if (this.rl) this.rl.close(); } catch (_) {}
    this.rl = null;
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      terminateTree(proc);
    }
  }

  status() {
    const cfg = this.config || {};
    return {
      name: this.name,
      transport: this.transport,
      target: this.transport === 'stdio' ? [cfg.command, ...(cfg.args || [])].join(' ') : cfg.url,
      connected: !!this.connected,
      toolCount: this.tools.length,
      serverInfo: this.serverInfo || null,
      lastError: this.lastError || '',
    };
  }
}

function formatToolList(tools, serverName) {
  if (!tools.length) return `MCP 服务器“${serverName}”没有暴露工具。`;
  const lines = [`MCP 服务器“${serverName}”工具（${tools.length}）：`];
  for (const tool of tools) {
    const schema = tool.inputSchema || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const props = schema.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties) : [];
    const readOnly = tool.annotations && tool.annotations.readOnlyHint === true ? ' [只读]' : '';
    const desc = String(tool.description || '').replace(/\s+/g, ' ').slice(0, 180);
    lines.push(`- ${tool.name}${readOnly}: ${desc || '无说明'}${props.length ? `；参数：${props.map((p) => required.includes(p) ? p + '*' : p).join(', ')}` : ''}`);
  }
  return lines.join('\n').slice(0, MAX_RESULT_CHARS);
}

function formatToolResult(result) {
  const parts = [];
  if (result && Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!item) continue;
      if (item.type === 'text') parts.push(String(item.text || ''));
      else if (item.type === 'image') parts.push(`[图片 ${item.mimeType || 'image'}，base64 ${String(item.data || '').length} 字符]`);
      else if (item.type === 'resource') parts.push(item.text || (item.resource && (item.resource.text || item.resource.uri)) || JSON.stringify(item));
      else parts.push(JSON.stringify(item));
    }
  }
  if (result && result.structuredContent && !parts.length) parts.push(JSON.stringify(result.structuredContent));
  const text = parts.filter(Boolean).join('\n').trim() || '（MCP 工具没有返回文本内容）';
  return text.length > MAX_RESULT_CHARS ? text.slice(0, MAX_RESULT_CHARS) + '\n…（结果已截断）' : text;
}

class McpManager {
  constructor(opts = {}) {
    this.servers = {};
    this.raw = '';
    this.configError = '';
    this.clients = new Map();
    this.opts = opts;
  }

  setServers(raw) {
    let parsed;
    try {
      parsed = parseServersConfig(raw);
      this.configError = '';
    } catch (e) {
      parsed = {};
      this.configError = String(e && e.message || e);
    }
    const signature = JSON.stringify(parsed);
    if (signature === this.raw) return;
    for (const [name, client] of this.clients) {
      if (!parsed[name] || JSON.stringify(parsed[name]) !== JSON.stringify(this.servers[name])) {
        client.close();
        this.clients.delete(name);
      }
    }
    for (const [name, cfg] of Object.entries(parsed)) {
      if (!this.clients.has(name)) this.clients.set(name, new McpClient(name, cfg));
    }
    this.servers = parsed;
    this.raw = signature;
  }

  names() {
    if (this.configError) throw new Error(`MCP 配置无效：${this.configError}`);
    return Object.keys(this.servers);
  }

  client(name) {
    const key = String(name || '').trim();
    if (this.configError) throw new Error(`MCP 配置无效：${this.configError}`);
    const client = this.clients.get(key);
    if (!client) {
      const known = Object.keys(this.servers).join('、') || '无';
      throw new Error(`未找到 MCP 服务器“${key}”（已配置：${known}）`);
    }
    return client;
  }

  async listTools(name, force = false) { return await this.client(name).listTools(force); }
  async toolInfo(name, toolName) { return await this.client(name).toolInfo(toolName); }
  async callTool(name, toolName, args) { return await this.client(name).callTool(toolName, args); }

  statusLines() {
    if (this.configError) return [`MCP 配置错误：${this.configError}`];
    const names = Object.keys(this.servers);
    if (!names.length) return ['尚未配置 MCP 服务器。请在“开发者选项 → MCP 服务器”中填写 JSON 配置。'];
    return names.map((name) => {
      const s = this.clients.get(name).status();
      const info = s.serverInfo && s.serverInfo.name ? `${s.serverInfo.name}${s.serverInfo.version ? ' ' + s.serverInfo.version : ''}` : '';
      return `- ${name} [${s.transport}] ${s.connected ? '已连接' : '未连接'}${s.connected ? ` · ${s.toolCount} 个工具` : ''}${info ? ` · ${info}` : ''}${s.lastError ? ` · ${s.lastError}` : ''}`;
    });
  }

  closeAll() {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
    this.raw = '';
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS, MAX_RESULT_CHARS, MCP_PROTOCOL_VERSION,
  McpClient, McpManager, formatToolList, formatToolResult,
  normalizeServersText, parseServersConfig, parseSseMessages,
};
