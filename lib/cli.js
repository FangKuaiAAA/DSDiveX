'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 600000;
const MAX_CAPTURE_BYTES = 12000;

function expandHome(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return raw;
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function normalizeCommand(command) {
  return String(command == null ? '' : command).replace(/\r\n?/g, '\n').trim();
}

const DESTRUCTIVE_RE = /(?:^|[;&|\n]\s*)(?:remove-item|rm\s|del\s|erase\s|rd\s|rmdir\s|format\s|clear-disk|clear-content|diskpart\b|shutdown\b|restart-computer|stop-computer|bcdedit\b|reg\s+delete|regedit\b|takeown\b|icacls\b|net\s+user\b|sc\s+delete|taskkill\b|stop-process\b|kill\b|set-executionpolicy|invoke-expression|\biex\b|downloadstring|frombase64string|encodedcommand|npm\s+publish|npm\s+unpublish|npm\s+uninstall|npm\s+rm\b|npm\s+install\s+(?:-g|--global)|pip\s+uninstall|git\s+(?:reset|clean|push\s+.*--force|branch\s+-D))\b/i;
const MUTATING_RE = /(?:^|[;&|\n]\s*)(?:npm\s+(?:install|i\b|ci\b|update|audit\s+fix|dedupe|prune|link|exec|run|run-script|publish|uninstall|rm|init)|pnpm\s+(?:install|add|remove|update|run)|yarn\s+(?:install|add|remove|upgrade|run)|pip\s+install|python(?:3)?\s+-m\s+pip\s+install|git\s+(?:clone|fetch|pull|checkout|switch|restore|merge|rebase|cherry-pick|commit|push|tag|branch\s+-[dDmM])|set-content|add-content|out-file|new-item|copy-item|move-item|rename-item|mkdir\b|md\s|touch\b|tee\b|curl\b|wget\b|invoke-webrequest|start-process|start-job|node\s+(?!-v\b|--version\b)|python(?:3)?\s+(?!-V\b|--version\b)|py\s+(?!-V\b|--version\b)|powershell\b|pwsh\b|cmd\s+\/c|ffmpeg\b|magick\b|soffice\b|excel\b|winword\b)\b/i;
const CHAIN_RE = /(?:&&|\|\||[;|`]|\$\(|\r?\n)/;
const READ_ONLY_RES = [
  /^(?:pwd|get-location)$/i,
  /^(?:ls|dir|get-childitem)(?:\s|$)/i,
  /^(?:cat|type|get-content)(?:\s|$)/i,
  /^(?:rg|grep|findstr|where|where\.exe)(?:\s|$)/i,
  /^git\s+(?:status|log|diff|show|rev-parse|describe)(?:\s|$)/i,
  /^git\s+branch\s+(?:--show-current|--list|-a|--all|--verbose|-v)(?:\s|$)/i,
  /^npm\s+(?:--version|-v|ls|list|view|info|show|outdated|root|bin|prefix|config\s+get)(?:\s|$)/i,
  /^node\s+(?:--version|-v)(?:\s|$)/i,
  /^python(?:3)?\s+(?:--version|-V)(?:\s|$)/i,
  /^py\s+(?:--version|-V)(?:\s|$)/i,
  /^(?:get-command|get-process|tasklist|systeminfo|hostname|whoami)(?:\s|$)/i,
];

function analyzeCommand(command) {
  const cmd = normalizeCommand(command);
  if (!cmd) return { readOnly: false, mutating: false, destructive: false, reason: 'empty' };
  if (DESTRUCTIVE_RE.test(cmd)) return { readOnly: false, mutating: true, destructive: true, reason: 'destructive_command' };
  if (MUTATING_RE.test(cmd)) return { readOnly: false, mutating: true, destructive: false, reason: 'mutating_command' };
  // 多条语句或管道会改变/组合行为，按可变操作处理，避免用只读前缀绕过安全检查。
  if (CHAIN_RE.test(cmd) || cmd.includes('>')) return { readOnly: false, mutating: true, destructive: false, reason: 'compound_command' };
  if (READ_ONLY_RES.some((re) => re.test(cmd))) return { readOnly: true, mutating: false, destructive: false, reason: 'read_only' };
  return { readOnly: false, mutating: true, destructive: false, reason: 'unclassified_command' };
}

function terminateTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { child.kill(); } catch (_) {} });
    } catch (_) { try { child.kill(); } catch (_) {} }
  } else {
    try { child.kill('SIGTERM'); } catch (_) {}
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 800).unref();
  }
}

function appendLimited(state, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  const remain = MAX_CAPTURE_BYTES - state.bytes;
  if (remain <= 0) { state.truncated = true; return; }
  if (buf.length > remain) {
    state.chunks.push(buf.subarray(0, remain));
    state.bytes += remain;
    state.truncated = true;
  } else {
    state.chunks.push(buf);
    state.bytes += buf.length;
  }
}

function runCommand(command, opts = {}) {
  const cmd = normalizeCommand(command);
  if (!cmd) return Promise.resolve({ ok: false, error: 'empty_command', stdout: '', stderr: '', exitCode: null, timedOut: false });
  const cwdRaw = expandHome(opts.cwd || os.homedir());
  const cwd = path.resolve(cwdRaw);
  try {
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return Promise.resolve({ ok: false, error: 'cwd_not_found: ' + cwd, stdout: '', stderr: '', exitCode: null, timedOut: false, cwd });
  } catch (e) { return Promise.resolve({ ok: false, error: 'cwd_invalid: ' + (e && e.message || e), stdout: '', stderr: '', exitCode: null, timedOut: false, cwd }); }
  const timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS));
  let file, args;
  if (process.platform === 'win32') {
    file = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const prefix = "$ProgressPreference='SilentlyContinue'; [Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding; ";
    args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', prefix + cmd];
  } else {
    file = '/bin/sh';
    args = ['-lc', cmd];
  }
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try { child = spawn(file, args, { cwd, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, error: String(e && e.message || e), stdout: '', stderr: '', exitCode: null, timedOut: false, cwd, durationMs: 0 }); return; }
    const out = { chunks: [], bytes: 0, truncated: false };
    const err = { chunks: [], bytes: 0, truncated: false };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; terminateTree(child); }, timeoutMs);
    child.stdout.on('data', (c) => appendLimited(out, c));
    child.stderr.on('data', (c) => appendLimited(err, c));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String(e && e.message || e), stdout: Buffer.concat(out.chunks).toString('utf8'), stderr: Buffer.concat(err.chunks).toString('utf8'), exitCode: null, timedOut, truncated: out.truncated || err.truncated, cwd, durationMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut,
        exitCode: typeof code === 'number' ? code : null,
        signal: signal || '',
        timedOut,
        truncated: out.truncated || err.truncated,
        stdout: Buffer.concat(out.chunks).toString('utf8').replace(/\r\n/g, '\n').trim(),
        stderr: Buffer.concat(err.chunks).toString('utf8').replace(/\r\n/g, '\n').trim(),
        cwd, durationMs: Date.now() - started,
      });
    });
  });
}

function runPowerShell(command, opts = {}) {
  return runCommand(command, opts);
}

function formatResult(result) {
  if (!result) return '命令执行失败：无结果';
  if (result.error) return `命令执行失败：${result.error}`;
  const parts = [`命令退出码 ${result.exitCode == null ? '?' : result.exitCode}（${result.durationMs || 0}ms${result.timedOut ? '，已超时终止' : ''}）`];
  if (result.stdout) parts.push('STDOUT:\n' + result.stdout);
  if (result.stderr) parts.push('STDERR:\n' + result.stderr);
  if (!result.stdout && !result.stderr) parts.push('（无输出）');
  if (result.truncated) parts.push('（输出已截断）');
  return parts.join('\n');
}

module.exports = { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, analyzeCommand, expandHome, formatResult, runCommand, runPowerShell };
