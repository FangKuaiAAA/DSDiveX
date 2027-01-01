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
const { UtteranceAssembler } = require('./voiceStream');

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

function findSpeakerModel(modelDirs) {
  const preferred = [
    'speaker-embedding.onnx', 'speaker_embedding.onnx', 'speaker.onnx',
    '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
    '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx',
    'wespeaker_en_voxceleb_CAM++_16k.onnx',
  ];
  for (const d of modelDirs || []) {
    if (!d) continue;
    for (const sub of ['', 'speaker', 'speaker-embedding']) {
      const dir = sub ? path.join(d, sub) : d;
      for (const name of preferred) {
        const p = path.join(dir, name);
        if (fs.existsSync(p)) return p;
      }
      let names = [];
      try { names = fs.readdirSync(dir); } catch (_) { continue; }
      const hit = names.find((n) => /(speaker|wespeaker|3dspeaker|eres2net|titanet).*\.onnx$/i.test(n));
      if (hit) return path.join(dir, hit);
    }
  }
  return '';
}

class VoiceService {
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this.onState = opts.onState || (() => {});
    this.onFinal = opts.onFinal || (() => {});
    this.onPartial = opts.onPartial || (() => {});
    this.onLevel = opts.onLevel || (() => {}); // 真实语音电平（0..1，录音中约 16Hz）
    this.onSpeaker = opts.onSpeaker || (() => {});
    this.onModelState = opts.onModelState || (() => {});
    this._modelLoading = false;
    this.proc = null;
    this.running = false;
    this._inputListening = true;
    this.state = 'off';
    this.root = path.join(__dirname, '..');
    this.appPath = opts.appPath || null;
    this.modelsDir = opts.modelsDir || null; // 指定模型目录（独立模型包解压位置：用户文稿/DSDiveXModel，仅 ASR）
    this.bundledModelsDir = opts.bundledModelsDir || null; // 随 App 打包的小模型目录（silero_vad.onnx、speaker-embedding.onnx）
    this._asrChain = Promise.resolve();
    this._session = null;
    this._cloudHotwordUnsupported = false;
  }

  _resolve() {
    const root = this.root; // mac/ in dev, Contents/Resources/app in packaged
    // 平台相关：mac 为 bin/python3.12 + .venv/bin/python；Windows 为 python.exe + .venv/Scripts/python.exe
    const pyCandidates = platform.pythonCandidates(root, process.resourcesPath);
    const python = firstExisting(pyCandidates);
    const workerCandidates = [path.join(root, 'voice', 'voice_worker.py'), path.resolve(root, '..', '..', '..', '..', '..', 'voice', 'voice_worker.py')];
    const worker = firstExisting(workerCandidates);
    const modelDirs = [
      this.bundledModelsDir, // 打包内置小模型：Resources/DSDiveXModel（VAD + 声纹）；开发态为 mac/models
      this.modelsDir, // 主进程传入：用户“文稿”/DSDiveXModel（仅 ASR 模型）
      path.join(root, 'DSDiveXModel'), // 开发态兜底：仓库根/DSDiveXModel
      path.resolve(root, '..', '..', 'DSDiveXModel'), // 兼容旧布局兜底
    ].filter(Boolean);
    return { python, worker, modelDirs };
  }

  start(opts = {}) {
    if (this.running) return;
    this._session?.abort();
    this._modelLoading = true;
    try { this.onModelState(true); } catch (_) {}
    const asr = normAsrConfig(opts && opts.asr);
    const cloud = asr.provider === 'deepseek';
    const mlx = asr.provider === 'qwen3mlx';
    const vk = asr.provider === 'qwen3vulkan'; // Windows: Qwen3-ASR GGUF via llama-server (Vulkan)
    const { python, worker, modelDirs } = this._resolve();
    const speakerOpts = (opts && opts.speaker) || {};
    const speakerEnabled = !!speakerOpts.enabled;
    const speakerModel = speakerEnabled ? findSpeakerModel(modelDirs) : '';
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
    if (!vad) { this.log('语音未启动：找不到内置的 silero_vad.onnx（应随 App 打包在 Resources/DSDiveXModel，或开发态 mac/models）', 'warn'); this.onState({ state: 'error', message: '缺少 VAD 模型' }); return; }
    if (mlx && !mlxDir) {
      this.log(`语音未启动：找不到本地 Qwen3-ASR MLX 模型（请把独立模型包解压到用户“文稿”文件夹，需得到 DSDiveXModel/Qwen3-ASR-0.6B-bf16/model.safetensors；VAD 与声纹模型随 App 内置）`, 'warn');
      this.onState({ state: 'error', message: '缺少 Qwen3-ASR MLX 模型' });
      return;
    }
    if (vk && !llamaServer) {
      this.log('语音未启动：找不到 llama-server（请确认 native/llama-vulkan/llama-server.exe 存在，或设置环境变量 DSD_LLAMA_SERVER 指向 llama-server.exe）', 'warn');
      this.onState({ state: 'error', message: '缺少 llama-server（Vulkan）' });
      return;
    }
    if (vk && (!ggufModel || !ggufMmproj)) {
      this.log(`语音未启动：找不到本地 Qwen3-ASR GGUF 模型（请把独立模型包解压到用户“文稿”文件夹，需得到 DSDiveXModel/qwen3-asr/*.gguf（主模型 Qwen3-ASR-0.6B-*.gguf + mmproj-*.gguf）；VAD 与声纹模型随 App 内置）`, 'warn');
      this.onState({ state: 'error', message: '缺少 Qwen3-ASR GGUF 模型' });
      return;
    }
    if (!cloud && !mlx && !vk && !model) { this.log('语音未启动：找不到 DSDiveXModel/sensevoice（本地识别模型）', 'warn'); this.onState({ state: 'error', message: '缺少本地语音模型' }); return; }

    try {
      const muteMs = Math.max(0, Math.round(Number(opts && opts.muteMs) || 0));
      const args = [worker, '--vad', vad];
      if (opts && opts.controlStdin !== false) args.push('--control-stdin');
      if (opts && opts.startPaused) args.push('--start-paused');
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
      args.push('--utterance-gap-ms', String(Math.max(300, Math.min(5000, Number(opts && opts.utteranceGapMs) || Number(process.env.DSD_VOICE_UTTERANCE_GAP_MS) || 1400))));
      if (speakerEnabled && speakerModel) {
        args.push('--speaker-model', speakerModel);
        if (speakerOpts.profilePath) args.push('--speaker-profile', String(speakerOpts.profilePath));
        args.push('--speaker-threshold', String(Math.max(0.30, Math.min(0.98, Number(speakerOpts.threshold) || 0.45))));
      }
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
      this.proc = spawn(python, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
    } catch (e) {
      this.log('语音进程启动失败：' + e.message, 'error'); return;
    }
    this.running = true;
    this._inputListening = !(opts && opts.startPaused);
    const session = this._session = new AbortController();
    const procRef = this.proc;
    this._assembler = new UtteranceAssembler({
      onPartial: (text, meta) => {
        if (session.signal.aborted || this.proc !== procRef || !this._inputListening) return;
        try {
          this.onPartial(text, Object.assign({}, meta, { provider: asr.provider, source: 'stream' }));
        } catch (_) {}
      },
      onFinal: (text, meta) => {
        if (session.signal.aborted || this.proc !== procRef || !this._inputListening) return;
        if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
        this.onFinal(text, Object.assign({}, meta, { provider: meta.provider || asr.provider }));
      },
    });
    let pending = 0;
    this._asrChain = Promise.resolve();
    this._setState({ state: 'starting', message: '语音加载中…' });
    if (cloud) this.log(`语音识别：云端 DeepSeek ASR（${asrUrl(asr.baseUrl)}）${asr.hotwordCount ? `，热词 ${asr.hotwordCount} 条（作为 prompt 上下文提交）` : '，未启用热词'}`, 'info');
    else if (mlx) this.log(`语音识别：本地 Qwen3-ASR-0.6B（MLX）${asr.hotwordCount ? `，热词 ${asr.hotwordCount} 条` : '，未启用热词'}`, 'info');
    else if (vk) this.log(`语音识别：本地 Qwen3-ASR-0.6B GGUF（llama.cpp Vulkan）${asr.hotwordCount ? `，热词 ${asr.hotwordCount} 条` : '，未启用热词'}`, 'info');
    else this.log('语音识别：本地 SenseVoice-Small', 'info');
    if (speakerEnabled) {
      if (speakerModel) this.log(`说话人过滤：已启用（${path.basename(speakerModel)}，阈值 ${speakerOpts.threshold || 0.45}）`, 'info');
      else this.log('说话人过滤：已启用但未找到 speaker-embedding ONNX 模型，已自动降级为不过滤', 'warn');
    }
    const rl = readline.createInterface({ input: procRef.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (session.signal.aborted || this.proc !== procRef) return;
      let msg; try { msg = JSON.parse(line); } catch (_) { return; }
      const ev = msg.event;
      if (!this._inputListening && [
        'voice_start', 'voice_end', 'segment', 'final', 'empty', 'utterance_start',
        'utterance_end', 'dropped', 'speaker_calibrating', 'speaker_enrolled', 'speaker_rejected', 'too_short',
      ].includes(ev)) return;
      if (ev === 'ready') {
        this._inputListening = true;
        this._setState({ state: 'listening', message: '正在监听…' });
        this.log('语音监听已启动（' + (msg.device || '麦克风') + '）', 'success');
      } else if (ev === 'listening_paused') {
        this._inputListening = false;
        try { if (this._assembler) this._assembler.clear(); } catch (_) {}
        this._setState({ state: 'off', message: '监听已关闭（语音模型保持加载）' });
        this.log('麦克风监听已关闭（语音模型保持加载）');
      } else if (ev === 'listening_resumed') {
        this._inputListening = true;
        this._setState({ state: 'listening', message: '正在监听…' });
        this.log('语音监听已恢复（模型保持加载）', 'success');
      } else if (ev === 'model_loaded') {
        this._modelLoading = false;
        try { this.onModelState(false); } catch (_) {}
        if (cloud) this.log('Silero VAD 已就绪（云端识别模式，不加载本地 ASR）');
        else if (mlx) this.log(`Qwen3-ASR-0.6B（MLX）已加载（${msg.load_ms}ms，上下文预算 ${msg.max_context || VOICE_MAX_CONTEXT} tokens${msg.hotwords_chars ? `，热词 ${msg.hotwords_tokens != null ? msg.hotwords_tokens + ' tokens' : msg.hotwords_chars + ' 字符'}` : '，未启用热词'}）`);
        else if (vk) this.log(`Qwen3-ASR-0.6B（Vulkan/llama.cpp）已加载（${msg.load_ms}ms，上下文预算 ${msg.max_context || VOICE_MAX_CONTEXT} tokens${msg.hotwords_chars ? `，热词 ${msg.hotwords_tokens != null ? msg.hotwords_tokens + ' tokens' : msg.hotwords_chars + ' 字符'}` : '，未启用热词'}${msg.device ? '，' + msg.device : ''}）`);
        else this.log(`SenseVoice-Small 已加载（${msg.load_ms}ms）`);
      } else if (ev === 'level') {
        try { this.onLevel(Number(msg.v) || 0); } catch (_) {}
      } else if (ev === 'voice_start') {
        if (msg.utterance_id != null) this._assembler.start(msg.utterance_id);
        this._setState({ state: 'speaking', message: '正在聆听…' });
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
          .then(() => this._recognizeCloud(wavB64, durMs, asr, session.signal, {
            utterance_id: msg.utterance_id, seg_index: msg.seg_index,
          }))
          .finally(() => {
            pending--;
            if (opts.wav && pending < 3 && !session.signal.aborted) rl.resume();
          }).catch(() => {});
      } else if (ev === 'final') {
        this._assembler.add(String(msg.text || ''), msg);
      } else if (ev === 'empty') {
        this._assembler.add('', msg);
        this._setState({ state: 'listening', message: '正在监听…' });
      } else if (ev === 'utterance_start') {
        this._assembler.start(msg.utterance_id);
      } else if (ev === 'utterance_end') {
        this._assembler.end(msg.utterance_id, msg.segments, msg);
      } else if (ev === 'dropped') {
        this._setState({ state: 'listening', message: '正在监听…' });
        this.log(`识别跟不上说话速度，已丢弃一句（${msg.dur_ms || 0}ms，队列 ${msg.queued || 0}）`, 'warn');
      } else if (ev === 'speaker_ready') {
        this.log(`说话人声纹模型已加载（${msg.model || 'speaker'}，阈值 ${msg.threshold || speakerOpts.threshold || 0.45}，${msg.profile_exists ? '已载入当前用户声纹' : '可在设置的“语音与热词”中点击“开始声纹采集”完成三句引导采集'}）`, 'info');
        this._emitSpeaker({
          event: 'speaker_ready', model: msg.model || '', threshold: msg.threshold || speakerOpts.threshold || 0.45,
          profileExists: !!msg.profile_exists,
        });
      } else if (ev === 'speaker_enrollment_started') {
        this.log(`[说话人] 已开始引导式声纹采集（共 ${msg.required || 3} 句）`, 'info');
        this._emitSpeaker({ event: 'speaker_enrollment_started', required: msg.required || 3, phrases: msg.phrases || [] });
      } else if (ev === 'speaker_enrollment_progress') {
        if (!msg.accepted) this.log(msg.reason === 'too_short' ? '这一句太短，请完整读出提示句' : '这一句未能生成声纹，请再说一次', 'warn');
        this._emitSpeaker({ event: 'speaker_enrollment_progress', accepted: msg.accepted !== false,
          count: Number(msg.count) || 0, required: Number(msg.required) || 3,
          durationMs: Number(msg.duration_ms) || 0, reason: msg.reason || '',
          heardText: msg.heard_text || '', contentRatio: msg.content_ratio,
          contentChecked: msg.content_checked === true, noiseDb: msg.noise_db,
          noiseFloor: msg.noise_floor, speechRms: msg.speech_rms, clipping: msg.clipping,
          voiceActivityRatio: msg.voice_activity_ratio });
      } else if (ev === 'speaker_enrollment_done') {
        this.log(`[说话人] 引导式声纹采集完成（${msg.count || 3} 句 / ${((Number(msg.duration_ms) || 0) / 1000).toFixed(1)} 秒）`, 'success');
        this._emitSpeaker({ event: 'speaker_enrollment_done', count: Number(msg.count) || 3,
          durationMs: Number(msg.duration_ms) || 0, prototypes: Number(msg.prototypes) || 0, profileExists: true,
          noiseDb: msg.noise_db, noiseFloor: msg.noise_floor, speechRms: msg.speech_rms,
          clipping: msg.clipping, voiceActivityRatio: msg.voice_activity_ratio });
      } else if (ev === 'speaker_enrollment_cancelled') {
        this._emitSpeaker({ event: 'speaker_enrollment_cancelled', profileExists: !!msg.profile_exists });
      } else if (ev === 'speaker_enrollment_error') {
        const error = msg.error === 'speaker_enrollment_requires_local_asr' ? '增强识别需要本地 ASR 引擎，请将识别引擎切换为本地 Qwen3-ASR' : (msg.error || 'unknown');
        this.log('[说话人] 增强识别失败：' + error, 'error');
        this._emitSpeaker({ event: 'speaker_enrollment_error', error });
      } else if (ev === 'speaker_calibrating') {
        const count = Number(msg.profile_count) || 1;
        const seconds = Math.max(0, Number(msg.duration_ms) || 0) / 1000;
        this.log(`[说话人] 声纹校准中：已采集 ${count} 句 / ${seconds.toFixed(1)} 秒；请继续说 2 句正常语音，校准完成前不会因阈值拒绝`, 'info');
        this._emitSpeaker({ event: 'speaker_calibrating', profileExists: true, profileCount: count, durationMs: Number(msg.duration_ms) || 0 });
      } else if (ev === 'speaker_enrolled') {
        this.log('[说话人] 声纹校准完成并已自动录入当前用户声纹；后续只接受相似度达标的语音指令', 'success');
        this._emitSpeaker({
          event: 'speaker_enrolled', model: speakerModel ? path.basename(speakerModel) : '',
          threshold: msg.threshold || speakerOpts.threshold || 0.45, profileExists: true,
        });
      } else if (ev === 'speaker_rejected') {
        this.log(`已忽略其他说话人声音（相似度 ${msg.similarity != null ? msg.similarity : '?'} < 阈值 ${msg.threshold != null ? msg.threshold : '?'}）`, 'info');
        this._emitSpeaker({
          event: 'speaker_rejected', similarity: msg.similarity, threshold: msg.threshold,
          profileExists: msg.profile_exists !== false,
        });
        if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
      } else if (ev === 'too_short') {
        if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
      } else if (ev === 'speaker_unavailable') {
        this.log('说话人声纹过滤不可用（' + (msg.error || 'sherpa_onnx unavailable') + '），继续使用普通识别', 'warn');
        this._emitSpeaker({ event: 'speaker_unavailable', error: msg.error || 'sherpa_onnx unavailable', profileExists: false });
      } else if (ev === 'speaker_embedding_unavailable') {
        this.log('本段语音无法生成声纹，已跳过说话人过滤', 'warn');
        this._emitSpeaker({ event: 'speaker_embedding_unavailable', profileExists: !!msg.profile_exists });
      } else if (ev === 'speaker_profile_error') {
        this.log('[说话人] 声纹自动录入失败：无法保存说话人声纹文件', 'error');
        this._emitSpeaker({ event: 'speaker_profile_error', error: msg.error || 'profile_save_failed', profileExists: false });
      } else if (ev === 'speaker_reset') {
        this._emitSpeaker({ event: 'speaker_reset', threshold: msg.threshold, profileExists: false });
      } else if (ev === 'error') {
        this._modelLoading = false;
        try { this.onModelState(false); } catch (_) {}
        this._setState({ state: 'error', message: msg.error || '语音错误' });
        this.log('语音错误：' + (msg.error || ''), 'error');
      }
    });
    procRef.stderr.on('data', (d) => {
      if (session.signal.aborted || this.proc !== procRef) return;
      const t = String(d || '').trim();
      if (t) this.log('[voice stderr] ' + t.slice(0, 240), 'warn');
    });
    procRef.on('error', (err) => {
      if (this.proc !== procRef) return;
      this._modelLoading = false;
      try { this.onModelState(false); } catch (_) {}
      session.abort();
      this.running = false;
      this.proc = null;
      this._setState({ state: 'error', message: '语音进程异常' });
      this.log('语音进程异常：' + err.message, 'error');
    });
    // close follows the final stdout data. A completed WAV can still have queued ASR.
    procRef.once('close', (code) => {
      if (this.proc !== procRef) return;
      this._modelLoading = false;
      try { this.onModelState(false); } catch (_) {}
      if (!opts.wav || code !== 0) session.abort();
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
    const hotwordPrompt = String(asr.hotwords || '').trim().slice(0, 2000);
    let usedHotwords = false;
    if (hotwordPrompt && !this._cloudHotwordUnsupported) { fd.append('prompt', hotwordPrompt); usedHotwords = true; }
    const send = async (body) => fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + asr.apiKey, Accept: 'application/json' },
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(asr.timeoutMs)]),
    });
    let res, txt;
    try {
      res = await send(fd);
      txt = await res.text();
      if (usedHotwords && res.status === 400 &&
          /prompt/i.test(txt) && /(?:unknown|unexpected|unsupported|unrecognized|invalid|extra|not allowed)/i.test(txt)) {
        this._cloudHotwordUnsupported = true;
        this.log('云端 ASR 端点不接受 prompt 热词字段，已自动降级为无热词请求', 'warn');
        const plain = new FormData();
        plain.append('file', new Blob([buf], { type: 'audio/wav' }), 'speech.wav');
        res = await send(plain);
        txt = await res.text();
        usedHotwords = false;
      }
    } catch (e) {
      const m = (e && e.name === 'TimeoutError') ? `超时(${asr.timeoutMs}ms)` : (e && e.message || String(e));
      throw new Error('网络错误：' + m);
    }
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
      hotwordsApplied: usedHotwords,
    };
  }

  async _recognizeCloud(wavB64, durMs, asr, signal, voiceMeta = {}) {
    if (signal.aborted || !this._inputListening) return;
    try {
      const r = await this._cloudAsr(wavB64, durMs, asr, signal);
      if (signal.aborted || !this._inputListening) return;
      if (r.text) {
        this.log(`云端识别（${r.ms}ms，音频 ${r.durationMs}ms）：${r.text.slice(0, 60)}`, 'success');
        if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
        if (this._assembler) this._assembler.add(r.text, Object.assign({}, voiceMeta, {
          dur_ms: r.durationMs, asr_ms: r.ms, provider: 'deepseek', request_id: r.requestId, source: 'cloud-asr',
        }));
      } else if (this.running) {
        if (this._assembler) this._assembler.add('', voiceMeta);
        this._setState({ state: 'listening', message: '正在监听…' });
      }
    } catch (e) {
      if (signal.aborted) return;
      this.log('云端识别失败：' + (e && e.message || e), 'error');
      if (this._assembler) this._assembler.add('', voiceMeta);
      if (this.running) this._setState({ state: 'listening', message: '正在监听…' });
    }
  }

  _setState(s) {
    this.state = s.state;
    try { this.onState(s); } catch (_) {}
  }

  _emitSpeaker(event) {
    try { this.onSpeaker(event); } catch (_) {}
  }

  setListening(enabled) {
    const on = !!enabled;
    this._inputListening = on;
    if (!on) {
      try { if (this._assembler) this._assembler.clear(); } catch (_) {}
    } else if (this.running) {
      this._setState({ state: 'starting', message: this._modelLoading ? '等待语音模型加载…' : '恢复语音监听…' });
    }
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return false;
    try {
      proc.stdin.write(JSON.stringify({ cmd: 'set_listening', enabled: on }) + '\n');
      return true;
    } catch (_) {
      return false;
    }
  }

  resetSpeaker() {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return false;
    try {
      proc.stdin.write(JSON.stringify({ cmd: 'reset_speaker' }) + '\n');
      return true;
    } catch (_) {
      return false;
    }
  }

  beginSpeakerEnrollment() {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return false;
    try { proc.stdin.write(JSON.stringify({ cmd: 'start_speaker_enrollment' }) + '\n'); return true; }
    catch (_) { return false; }
  }

  cancelSpeakerEnrollment() {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return false;
    try { proc.stdin.write(JSON.stringify({ cmd: 'cancel_speaker_enrollment' }) + '\n'); return true; }
    catch (_) { return false; }
  }

  stop() {
    const proc = this.proc;
    this.proc = null;
    this.running = false;
    this._inputListening = false;
    this._session?.abort();
    this._session = null;
    try { if (this._assembler) this._assembler.clear(); } catch (_) {}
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

module.exports = { VoiceService, asrUrl, normAsrConfig, findSpeakerModel };
