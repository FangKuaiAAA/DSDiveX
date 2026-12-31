'use strict';
// Spawns the Python voice worker (sounddevice + Silero VAD) and re-emits JSON line events
// to the Electron main process. ASR modes:
//   · cloud (default): worker runs VAD only (--cloud) and emits `segment` with a 16-bit PCM
//     mono 16k WAV; this service uploads it to DeepSeek POST /v1/tools/asr (multipart `file`).
//   · local: worker runs SenseVoice-Small (sherpa-onnx) and emits `final` directly.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const platform = require('./platform');

function firstExisting(list) { return list.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } }); }

// 本地 Qwen3-ASR（MLX）总上下文预算：系统提示 + 热词 + 音频 token + 生成 token = 2048
// 可用环境变量 DSD_VOICE_MAX_CONTEXT 临时覆盖（>=512）
const VOICE_MAX_CONTEXT = Math.max(512, Number(process.env.DSD_VOICE_MAX_CONTEXT) || 2048);

// DeepSeek ASR endpoint from a base URL (https://api.deepseek.com → /v1/tools/asr)
function asrUrl(base) {
  let b = String(base || '').trim().replace(/\/+$/, '');
  if (!b) b = 'https://api.deepseek.com';
  if (/\/v1\/tools\/asr$/i.test(b)) return b;
  if (/\/v1$/i.test(b)) return b + '/tools/asr';
  return b + '/v1/tools/asr';
}

function normAsrConfig(a) {
  const raw = String((a && a.provider) || '').toLowerCase();
  // 只保留 deepseek（云端）与本地 Qwen3-ASR；旧 sensevoice/local 以及跨平台的引擎名迁移到当前平台本地引擎
  // （macOS = qwen3mlx / MLX；Windows = qwen3vulkan / llama.cpp Vulkan）
  const provider = raw === 'deepseek' ? 'deepseek' : platform.localAsrProvider();
  const baseUrl = String((a && a.baseUrl) || '').trim() || 'https://api.deepseek.com';
  return {
    provider,
    apiKey: String((a && a.apiKey) || '').trim(),
    baseUrl,
    timeoutMs: Math.max(1000, Number(a && a.timeoutMs) || 60000),
    hotwords: String((a && a.hotwords) || '').trim(),
    hotwordCount: Math.max(0, Number(a && a.hotwordCount) || 0),
  };
}

// Windows: 在模型目录内查找 Qwen3-ASR GGUF（主模型 + mmproj 音频投影）；顺序：子目录 → 根目录
function findGgufModelDir(base) {
  const subs = ['qwen3-asr', 'Qwen3-ASR-0.6B-GGUF', 'qwen3-asr-gguf', ''];
  for (const sub of subs) {
    const dir = sub ? path.join(base, sub) : base;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    const ggufs = names.filter((n) => /\.gguf$/i.test(n));
    const mm = ggufs.find((n) => /^mmproj/i.test(n));
    const mains = ggufs.filter((n) => !/^mmproj/i.test(n));
    if (!mains.length) continue;
    const main = mains.find((n) => /q8_0/i.test(n)) || mains.sort()[0];
    return { dir, main: path.join(dir, main), mmproj: mm ? path.join(dir, mm) : '' };
  }
  return null;
}

class VoiceService {
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this.onState = opts.onState || (() => {});
    this.onFinal = opts.onFinal || (() => {});
    this.onSpeech = opts.onSpeech || (() => {});
    this.pendingSpeech = new Set();
    this.onLevel = opts.onLevel || (() => {});
    this.proc = null;
    this.running = false;
    this.state = 'off';
    this.root = path.join(__dirname, '..');
    this.appPath = opts.appPath || null;
    this.modelsDir = opts.modelsDir || null; // 指定模型目录（独立模型包解压位置）
    this._asrChain = Promise.resolve();
    this._session = null;
  }

  _resolve() {
    const root = this.root; // mac/ in dev, Contents/Resources/app in packaged
    // 平台相关：mac 为 bin/python3.12 + .venv/bin/python；Windows 为 python.exe + .venv/Scripts/python.exe
    const pyCandidates = platform.pythonCandidates(root, process.resourcesPath);
    const python = firstExisting(pyCandidates);
    const workerCandidates = [path.join(root, 'voice', 'voice_worker.py'), path.resolve(root, '..', '..', '..', '..', '..', 'voice', 'voice_worker.py')];
    const worker = firstExisting(workerCandidates);
    const modelDirs = [
      process.env.DSD_VOICE_MODELS,
      this.modelsDir, // 指定位置：userData/models（独立模型包解压到这里）
      path.join(root, 'models'), // dev: mac/models
      path.join(root, '..', 'models'),
      process.resourcesPath ? path.join(process.resourcesPath, 'models') : null,
      path.resolve(root, '..', '..', '..', '..', '..', 'models'), // 外部 fallback: mac/models
    ].filter(Boolean);
    return { python, worker, modelDirs };
  }

  start(opts = {}) {
    if (this.running) return;
    this.discardPending(true);
    this._session?.abort();
    const asr = normAsrConfig(opts && opts.asr);
    const cloud = asr.provider === 'deepseek';
    const mlx = asr.provider === 'qwen3mlx';
    const vk = asr.provider === 'qwen3vulkan'; // Windows: Qwen3-ASR GGUF via llama-server (Vulkan)
    const { python, worker, modelDirs } = this._resolve();
    if (!python) { this.log('语音未启动：找不到 Python 运行时（内嵌 Resources/python 或 .venv）', 'warn'); this.onState({ state: 'error', message: '缺少 Python 运行时' }); return; }
    if (!worker) { this.log('语音未启动：找不到 voice_worker.py', 'warn'); return; }
    if (cloud && !asr.apiKey) {
      this.log('语音未启动：云端识别缺少 API Key（请在设置填写 DeepSeek API Key 或 ASR 专用 Key）', 'error');
      this.onState({ state: 'error', message: '云端 ASR 缺少 API Key' });
      return;
    }
    let model = '', tokens = '', vad = '', mlxDir = '', ggufModel = '', ggufMmproj = '';
    const llamaServer = vk ? firstExisting(platform.llamaServerCandidates(this.root)) : '';
    for (const d of modelDirs) {
      if (!vad) { const v = path.join(d, 'silero_vad.onnx'); if (fs.existsSync(v)) vad = v; }
      if (!cloud && !mlx && !vk && !model) {
        const m = path.join(d, 'sensevoice', 'model.int8.onnx');
        const t = path.join(d, 'sensevoice', 'tokens.txt');
        if (fs.existsSync(m) && fs.existsSync(t)) { model = m; tokens = t; }
      }
      if (mlx && !mlxDir) {
        for (const sub of ['Qwen3-ASR-0.6B-bf16', 'qwen3-asr-mlx']) {
          const dir = path.join(d, sub);
          if (fs.existsSync(path.join(dir, 'config.json')) && fs.existsSync(path.join(dir, 'model.safetensors'))) { mlxDir = dir; break; }
        }
      }
      if (vk && !ggufModel) {
        const g = findGgufModelDir(d);
        if (g && g.mmproj) { ggufModel = g.main; ggufMmproj = g.mmproj; }
      }
      if (vad && (cloud || (mlx ? !!mlxDir : (vk ? (ggufModel && llamaServer) : model)))) break;
    }
    if (!vad) { this.log('语音未启动：找不到 models/silero_vad.onnx', 'warn'); this.onState({ state: 'error', message: '缺少 VAD 模型' }); return; }
    if (mlx && !mlxDir) {
      this.log(`语音未启动：找不到本地 Qwen3-ASR MLX 模型（请把独立模型包解压到 ${this.modelsDir || 'models'}，需包含 Qwen3-ASR-0.6B-bf16/model.safetensors 与 silero_vad.onnx）`, 'warn');
      this.onState({ state: 'error', message: '缺少 Qwen3-ASR MLX 模型' });
      return;
    }
    if (vk && !llamaServer) {
      this.log('语音未启动：找不到 llama-server（请确认 native/llama-vulkan/llama-server.exe 存在，或设置环境变量 DSD_LLAMA_SERVER 指向 llama-server.exe）', 'warn');
      this.onState({ state: 'error', message: '缺少 llama-server（Vulkan）' });
      return;
    }
    if (vk && (!ggufModel || !ggufMmproj)) {
      this.log(`语音未启动：找不到本地 Qwen3-ASR GGUF 模型（请把独立模型包解压到 ${this.modelsDir || 'models'}，需包含 models/qwen3-asr/*.gguf（主模型 Qwen3-ASR-0.6B-*.gguf + mmproj-*.gguf）与 models/silero_vad.onnx）`, 'warn');
      this.onState({ state: 'error', message: '缺少 Qwen3-ASR GGUF 模型' });
      return;
    }
    if (!cloud && !mlx && !vk && !model) { this.log('语音未启动：找不到 models/sensevoice（本地识别模型）', 'warn'); this.onState({ state: 'error', message: '缺少本地语音模型' }); return; }

    try {
      const muteMs = Math.max(0, Math.round(Number(opts && opts.muteMs) || 0));
      const args = [worker, '--vad', vad];
      if (cloud) args.push('--cloud');
      else if (mlx) {
        args.push('--engine', 'qwen3mlx', '--mlx-model', mlxDir);
        if (asr.hotwords) args.push('--hotwords', asr.hotwords);
        args.push('--max-context', String(VOICE_MAX_CONTEXT));
      } else if (vk) {
        args.push('--engine', 'qwen3vulkan', '--llama-server', llamaServer, '--gguf-model', ggufModel, '--mmproj', ggufMmproj);
        if (asr.hotwords) args.push('--hotwords', asr.hotwords);
        args.push('--max-context', String(VOICE_MAX_CONTEXT));
      } else {
        args.push('--engine', 'sensevoice', '--model', model, '--tokens', tokens);
      }
      if (opts.preview && (mlx || vk)) args.push('--preview');
      if (muteMs > 0) args.push('--mute-ms', String(muteMs));
      if (opts && opts.wav) args.push('--wav', String(opts.wav));
      // 清理可能干扰内嵌 Python 定位的环境变量（standalone Python 会按自身路径推导 prefix）
      const env = Object.assign({}, process.env);
      delete env.PYTHONPATH;
      delete env.PYTHONHOME;
      env.PYTHONNOUSERSITE = '1';
      // 强制 worker 的管道输出为 UTF-8（否则 Windows 下按 GBK/cp936 输出，Node 按 UTF-8 读成乱码）
      env.PYTHONIOENCODING = 'utf-8';
      env.PYTHONUTF8 = '1';
      this.proc = spawn(python, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    } catch (e) {
      this.log('语音进程启动失败：' + e.message, 'error'); return;
    }
    this.running = true;
    const session = this._session = new AbortController();
    const procRef = this.proc;
    let pending = 0;
    this._asrChain = Promise.resolve();
    this._setState({ state: 'starting', message: '语音加载中…' });
    if (cloud) this.log(`语音识别：云端 DeepSeek ASR（${asrUrl(asr.baseUrl)}）`, 'info');
    else if (mlx) this.log(`语音识别：本地 Qwen3-ASR-0.6B（MLX）${asr.hotwordCount ? `，热词 ${asr.hotwordCount} 条` : '，未启用热词'}`, 'info');
    else if (vk) this.log(`语音识别：本地 Qwen3-ASR-0.6B GGUF（llama.cpp Vulkan）${asr.hotwordCount ? `，热词 ${asr.hotwordCount} 条` : '，未启用热词'}`, 'info');
    else this.log('语音识别：本地 SenseVoice-Small', 'info');
    const rl = readline.createInterface({ input: procRef.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (session.signal.aborted || this.proc !== procRef) return;
      let msg; try { msg = JSON.parse(line); } catch (_) { return; }
      const ev = msg.event;
      const id = msg.turn_id;
      if (ev === 'voice_start') {
        if (id != null) {
          this.pendingSpeech.add(id);
          this.onSpeech(true);
        }
      } else if (id != null && !this.pendingSpeech.has(id)) {
        return; // Esc, manual takeover or a typed command superseded this audio.
      }
      if (ev === 'ready') {
        this._setState({ state: 'listening', message: '正在监听…' });
        this.log('语音监听已启动（' + (msg.device || '麦克风') + '）', 'success');
      } else if (ev === 'model_loaded') {
        if (cloud) this.log('Silero VAD 已就绪（云端识别模式，不加载本地 ASR）');
        else if (mlx) this.log(`Qwen3-ASR-0.6B（MLX）已加载（${msg.load_ms}ms，上下文预算 ${msg.max_context || VOICE_MAX_CONTEXT} tokens${msg.hotwords_chars ? `，热词 ${msg.hotwords_tokens != null ? msg.hotwords_tokens + ' tokens' : msg.hotwords_chars + ' 字符'}` : '，未启用热词'}）`);
        else if (vk) this.log(`Qwen3-ASR-0.6B（Vulkan/llama.cpp）已加载（${msg.load_ms}ms，上下文预算 ${msg.max_context || VOICE_MAX_CONTEXT} tokens${msg.hotwords_chars ? `，热词 ${msg.hotwords_tokens != null ? msg.hotwords_tokens + ' tokens' : msg.hotwords_chars + ' 字符'}` : '，未启用热词'}${msg.device ? '，' + msg.device : ''}）`);
        else this.log(`SenseVoice-Small 已加载（${msg.load_ms}ms）`);
      } else if (ev === 'level') {
        try { this.onLevel(Number(msg.v) || 0); } catch (_) {}
      } else if (ev === 'voice_start') {
        this._setState({ state: 'speaking', message: '正在聆听…' });
      } else if (ev === 'partial') {
        // Display only; a hypothesis is never a command.
        if (this.state === 'speaking' && this.pendingSpeech.size === 1)
          this._setState({ state: 'speaking', partial: String(msg.text || '').slice(0, 180) });
      } else if (ev === 'voice_end') {
        this._setState({ state: 'transcribing', message: '语音转写中…' });
      } else if (ev === 'segment') {
        if (!cloud) return;
        const wavB64 = String(msg.wav_b64 || '');
        if (!wavB64) return;
        const durMs = Number(msg.dur_ms) || 0;
        pending++;
        if (opts.wav && pending >= 3) rl.pause();
        this._setState({ state: 'transcribing', message: '云端识别中…' });
        this._asrChain = this._asrChain
          .then(() => {
            if (id == null || this.pendingSpeech.has(id)) return this._recognizeCloud(wavB64, durMs, asr, session.signal, id);
          })
          .finally(() => {
            pending--;
            if (opts.wav && pending < 3 && !session.signal.aborted) rl.resume();
          }).catch(() => {});
      } else if (ev === 'final') {
        this._setState({ state: 'listening', message: '正在监听…' });
        this.onFinal(String(msg.text || ''), Object.assign({ provider: asr.provider }, msg));
      } else if (ev === 'empty' || ev === 'too_short') {
        this._setState({ state: 'listening', message: '正在监听…' });
      } else if (ev === 'dropped') {
        this._setState({ state: 'listening', message: '正在监听…' });
        this.log(`识别跟不上说话速度，已丢弃一句（${msg.dur_ms || 0}ms，队列 ${msg.queued || 0}）`, 'warn');
      } else if (ev === 'error') {
        this._setState({ state: 'error', message: msg.error || '语音错误' });
        this.log('语音错误：' + (msg.error || ''), 'error');
      }
      if (['final', 'empty', 'too_short', 'dropped', 'error'].includes(ev)) {
        this.finishSpeech(id, ev === 'dropped' || ev === 'error' || ev === 'empty');
      }
    });
    procRef.stderr.on('data', (d) => {
      if (session.signal.aborted || this.proc !== procRef) return;
      const t = String(d || '').trim();
      if (t) this.log('[voice stderr] ' + t.slice(0, 240), 'warn');
    });
    procRef.on('error', (err) => {
      if (this.proc !== procRef) return;
      this.discardPending(true);
      session.abort();
      this.running = false;
      this.proc = null;
      this._setState({ state: 'error', message: '语音进程异常' });
      this.log('语音进程异常：' + err.message, 'error');
    });
    // close follows the final stdout data. A completed WAV can still have queued ASR.
    procRef.once('close', (code) => {
      if (this.proc !== procRef) return;
      if (!opts.wav || code !== 0) {
        session.abort();
        this.discardPending(true);
      }
      this.running = false;
      this.proc = null;
      if (this.state !== 'off') { this._setState({ state: 'off', message: '语音已停止' }); }
      if (code && code !== 0) this.log('语音进程退出 code=' + code, 'warn');
    });
  }

  // Cloud ASR: DeepSeek POST /v1/tools/asr (multipart/form-data, field `file`, 16-bit PCM WAV)
  async _cloudAsr(wavB64, durMs, asr, signal) {
    const t0 = Date.now();
    const buf = Buffer.from(wavB64, 'base64');
    const url = asrUrl(asr.baseUrl);
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'audio/wav' }), 'speech.wav');
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + asr.apiKey, Accept: 'application/json' },
        body: fd,
        signal: AbortSignal.any([signal, AbortSignal.timeout(asr.timeoutMs)]),
      });
    } catch (e) {
      const m = (e && e.name === 'TimeoutError') ? `超时(${asr.timeoutMs}ms)` : (e && e.message || String(e));
      throw new Error('网络错误：' + m);
    }
    const txt = await res.text();
    if (!res.ok) {
      let detail = txt.slice(0, 240);
      try { const j = JSON.parse(txt); detail = (j.error && (j.error.message || j.error)) || j.message || detail; } catch (_) {}
      const hint = { 400: '音频格式不被接受', 408: '上传超时', 413: '音频超过 8 MiB', 429: '请求过多', 503: '服务繁忙', 504: '识别超时' }[res.status] || '';
      throw new Error(`HTTP ${res.status}${hint ? '（' + hint + '）' : ''}${detail ? '：' + String(detail).slice(0, 180) : ''}`);
    }
    let j; try { j = JSON.parse(txt); } catch (_) { throw new Error('返回不是 JSON'); }
    return {
      text: String(j.text || '').trim(),
      requestId: j.request_id || '',
      durationMs: Number(j.duration_ms) || durMs || 0,
      ms: Date.now() - t0,
    };
  }

  async _recognizeCloud(wavB64, durMs, asr, signal, id) {
    if (signal.aborted) return;
    try {
      const r = await this._cloudAsr(wavB64, durMs, asr, signal);
      if (signal.aborted || (id != null && !this.pendingSpeech.has(id))) return;
      if (r.text) {
        this.log(`云端识别（${r.ms}ms，音频 ${r.durationMs}ms）：${r.text.slice(0, 60)}`, 'success');
        if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
        this.onFinal(r.text, { dur_ms: r.durationMs, asr_ms: r.ms, provider: 'deepseek', request_id: r.requestId, source: 'cloud-asr' });
      } else if (this.running) {
        this.finishSpeech(id, true);
        this._setState({ state: 'listening', message: '正在监听…' });
      }
    } catch (e) {
      if (signal.aborted) return;
      this.finishSpeech(id, true);
      this.log('云端识别失败：' + (e && e.message || e), 'error');
      if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
    } finally {
      if (!signal.aborted) this.finishSpeech(id);
    }
  }

  finishSpeech(id, failed = false) {
    if (this.pendingSpeech.delete(id)) this.onSpeech(this.pendingSpeech.size > 0, failed);
  }

  discardPending(failed = false) {
    if (!this.pendingSpeech.size) return;
    this.pendingSpeech.clear();
    if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
    this.onSpeech(false, failed);
  }

  _setState(s) {
    this.state = s.state;
    try { this.onState(s); } catch (_) {}
  }

  stop() {
    this.discardPending(true);
    const proc = this.proc;
    this.proc = null;
    this.running = false;
    this._session?.abort();
    this._session = null;
    this._setState({ state: 'off', message: '语音已停止' });
    if (!proc) return;
    // Always target this child, even if start() replaces it before the grace period ends.
    try { proc.kill('SIGTERM'); } catch (_) {}
    setTimeout(() => {
      if (proc.exitCode == null && proc.signalCode == null) {
        try { proc.kill('SIGKILL'); } catch (_) {}
      }
    }, 800).unref();
  }
}

module.exports = { VoiceService, asrUrl, normAsrConfig };
