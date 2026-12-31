'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: tick, setTimeout: sleep } = require('node:timers/promises');
const childProcess = require('node:child_process');
const fs = require('node:fs');

function setup(t) {
  const children = [], finals = [];
  t.mock.method(childProcess, 'spawn', () => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: t.mock.fn(),
      send(data) { this.stdout.write(JSON.stringify(data) + '\n'); },
    });
    children.push(proc);
    return proc;
  });
  delete require.cache[require.resolve('../lib/voice')];
  const { VoiceService } = require('../lib/voice');
  t.mock.method(fs, 'existsSync', () => true);
  const service = new VoiceService({ onFinal: text => finals.push(text) });
  service._resolve = () => ({ python: 'stub', worker: 'stub', modelDirs: ['fake'] });
  const start = (wave = false) => {
    service.start({ asr: { provider: 'deepseek', apiKey: 'stub' }, wav: wave ? 'stub.wav' : '' });
    return children.at(-1);
  };
  t.after(() => service.stop());
  return { service, start, finals };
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

test('local partials only update the UI and overlapping turns keep the speech gate closed', t => {
  const { service, start, finals } = setup(t);
  const states = [], gate = [];
  service.onState = value => states.push(value);
  service.onSpeech = (active, failed) => gate.push([active, !!failed]);
  const p = start();
  p.send({ event: 'voice_start', turn_id: 1 });
  p.send({ event: 'partial', turn_id: 1, text: '预览' });
  assert.equal(states.at(-1).partial, '预览');
  assert.deepEqual(finals, []);
  p.send({ event: 'voice_start', turn_id: 2 });
  p.send({ event: 'final', turn_id: 1, text: '第一句' });
  assert.deepEqual(gate.at(-1), [true, false]);
  p.send({ event: 'too_short', turn_id: 2 });
  assert.deepEqual(gate.at(-1), [false, false]);
  p.send({ event: 'voice_start', turn_id: 3 });
  p.send({ event: 'dropped', turn_id: 3 });
  assert.deepEqual(gate.at(-1), [false, true]);
  assert.deepEqual(finals, ['第一句']);
});

test('stop or typing supersedes queued local and delayed cloud results', async t => {
  const { service, start, finals } = setup(t);
  const p = start();
  let respond;
  service._cloudAsr = () => new Promise(resolve => { respond = resolve; });
  p.send({ event: 'voice_start', turn_id: 10 });
  p.send({ event: 'segment', turn_id: 10, wav_b64: 'AAAA' });
  await tick();
  p.send({ event: 'voice_start', turn_id: 11 });
  service.discardPending();
  respond({ text: 'old cloud' });
  p.send({ event: 'final', turn_id: 11, text: 'old local' });
  await service._asrChain;
  assert.deepEqual(finals, []);
  p.send({ event: 'voice_start', turn_id: 12 });
  p.send({ event: 'final', turn_id: 12, text: 'fresh' });
  assert.deepEqual(finals, ['fresh']);
});
