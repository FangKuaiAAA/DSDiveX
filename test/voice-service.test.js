'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: tick, setTimeout: sleep } = require('node:timers/promises');
const childProcess = require('node:child_process');
const fs = require('node:fs');

function setup(t) {
  const children = [], finals = [], partials = [];
  t.mock.method(childProcess, 'spawn', () => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: t.mock.fn(),
      send(data) { this.stdout.write(JSON.stringify(data) + '\n'); },
    });
    children.push(proc);
    return proc;
  });
  delete require.cache[require.resolve('../lib/voice')];
  const { VoiceService } = require('../lib/voice');
  t.mock.method(fs, 'existsSync', () => true);
  const service = new VoiceService({
    onFinal: text => finals.push(text),
    onPartial: text => partials.push(text),
  });
  service._resolve = () => ({ python: 'stub', worker: 'stub', modelDirs: ['fake'] });
  const start = (wave = false, extra = {}) => {
    service.start(Object.assign({ asr: { provider: 'deepseek', apiKey: 'stub' }, wav: wave ? 'stub.wav' : '' }, extra));
    return children.at(-1);
  };
  t.after(() => service.stop());
  return { service, start, finals, partials };
}

test('rapid restart isolates old stdout, close and delayed kill', async t => {
  const { service, start, finals } = setup(t);
  const first = start();
  service.stop();
  const second = start();
  second.send({ event: 'ready' });
  first.send({ event: 'final', text: 'stale' });
  first.send({ event: 'error', error: 'late error' });
  await sleep(850);
  assert.deepEqual(first.kill.mock.calls.map(call => call.arguments[0]), ['SIGTERM', 'SIGKILL']);
  assert.equal(second.kill.mock.callCount(), 0);
  first.emit('close', 1);
  assert.equal(service.state, 'listening');
  second.send({ event: 'final', text: 'new' });
  assert.deepEqual(finals, ['new']);
});

test('stop aborts in-flight ASR and discards pending segments before restart', async t => {
  const { service, start, finals } = setup(t);
  let signal;
  const fetch = t.mock.method(global, 'fetch', (_url, options) => new Promise((resolve, reject) => {
    signal = options.signal;
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const proc = start();
  for (let i = 0; i < 2; i++) proc.send({ event: 'segment', wav_b64: 'AAAA' });
  await tick();
  const pending = service._asrChain;
  service.stop();
  start();
  assert.equal(signal.aborted, true);
  await pending;
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(finals, []);
});

test('cloud ASR sends hotword context through the multipart prompt field', async t => {
  const { service } = setup(t);
  const requests = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    requests.push(options);
    return new Response(JSON.stringify({ text: '测试', duration_ms: 1000 }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  });
  const signal = new AbortController().signal;
  const asr = { provider: 'deepseek', apiKey: 'stub', baseUrl: 'https://api.deepseek.com', timeoutMs: 5000, hotwords: '热词甲、热词乙' };
  await service._cloudAsr(Buffer.from('RIFFtest').toString('base64'), 1000, asr, signal);
  assert.equal(requests[0].body.get('prompt'), '热词甲、热词乙');
  assert.ok(requests[0].body.get('file'));
  await service._cloudAsr(Buffer.from('RIFFtest').toString('base64'), 1000, Object.assign({}, asr, { hotwords: '' }), signal);
  assert.equal(requests[1].body.has('prompt'), false);
});

test('cloud ASR falls back without prompt when an endpoint rejects the hotword field', async t => {
  const { service } = setup(t);
  const requests = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    requests.push(options);
    if (requests.length === 1) return new Response(JSON.stringify({ error: { message: 'unknown field: prompt' } }), { status: 400 });
    return new Response(JSON.stringify({ text: '降级成功', duration_ms: 1000 }), { status: 200 });
  });
  const asr = { provider: 'deepseek', apiKey: 'stub', baseUrl: 'https://api.deepseek.com', timeoutMs: 5000, hotwords: '热词甲' };
  const result = await service._cloudAsr(Buffer.from('RIFFtest').toString('base64'), 1000, asr, new AbortController().signal);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.get('prompt'), '热词甲');
  assert.equal(requests[1].body.has('prompt'), false);
  assert.equal(result.hotwordsApplied, false);
  await service._cloudAsr(Buffer.from('RIFFtest').toString('base64'), 1000, asr, new AbortController().signal);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.has('prompt'), false);
});

test('a completed offline file drains transcripts in order after stdout closes', async t => {
  const { service, start, finals } = setup(t);
  let count = 0;
  service._cloudAsr = async () => ({ text: String(++count) });
  const proc = start(true);
  for (let i = 0; i < 10; i++) proc.send({ event: 'segment', wav_b64: 'AAAA' });
  proc.stdout.end();
  await tick();
  proc.emit('close', 0);
  await service._asrChain;
  assert.deepEqual(finals, Array.from({ length: 10 }, (_, i) => String(i + 1)));
  assert.equal(service.state, 'off');
});

test('spawn failure reports an error and permits restart', t => {
  const { service, start } = setup(t);
  const child = start();
  child.emit('error', new Error('ENOENT'));
  child.emit('close', 1);
  assert.equal(service.state, 'error');
  assert.equal(service.running, false);
  assert.notEqual(start(), child);
});

test('one utterance streams merged partials and emits a single final', t => {
  const { service, start, finals, partials } = setup(t);
  const proc = start();
  proc.send({ event: 'utterance_start', utterance_id: 3 });
  proc.send({ event: 'final', utterance_id: 3, seg_index: 0, text: '打开' });
  proc.send({ event: 'final', utterance_id: 3, seg_index: 1, text: '浏览器' });
  assert.deepEqual(finals, []);
  assert.deepEqual(partials, ['打开', '打开浏览器']);
  proc.send({ event: 'utterance_end', utterance_id: 3, segments: 2 });
  assert.deepEqual(finals, ['打开浏览器']);
  assert.equal(service.state, 'listening');
});

test('listening pause keeps the loaded voice worker and model alive', async t => {
  const { service, start } = setup(t);
  const proc = start();
  const control = [];
  proc.stdin.on('data', chunk => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) control.push(JSON.parse(line));
  });
  proc.send({ event: 'ready', device: 'mock mic' });
  assert.equal(service.running, true);
  assert.equal(service.state, 'listening');

  assert.equal(service.setListening(false), true);
  await tick();
  assert.deepEqual(control.at(-1), { cmd: 'set_listening', enabled: false });
  proc.send({ event: 'listening_paused', microphone: false });
  assert.equal(service.running, true);
  assert.equal(service.state, 'off');
  assert.equal(proc.kill.mock.callCount(), 0);

  assert.equal(service.setListening(true), true);
  await tick();
  assert.deepEqual(control.at(-1), { cmd: 'set_listening', enabled: true });
  proc.send({ event: 'listening_resumed', device: 'mock mic' });
  assert.equal(service.running, true);
  assert.equal(service.state, 'listening');
  assert.equal(proc.kill.mock.callCount(), 0);
});

test('startPaused loads the worker with microphone listening disabled', t => {
  const { service, start } = setup(t);
  const proc = start(false, { startPaused: true });
  assert.equal(service.running, true);
  assert.equal(service._inputListening, false);
  assert.equal(proc.kill.mock.callCount(), 0);
});
