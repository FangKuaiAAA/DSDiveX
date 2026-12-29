'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { NativeHelper } = require('../lib/native');

// Use an inert child as a pipe endpoint. No Electron, screenshots or input hooks.
function setup(t) {
  const h = new NativeHelper();
  h.bin = process.execPath;
  h.cmd = { args: ['-e', 'process.stdin.resume()'] };
  t.after(() => h.abortPending());
  return h;
}

test('decode large split replies, CRLF, events and out-of-order ids', async (t) => {
  const h = setup(t);
  const events = [];
  h.onEvent((e) => events.push(e.event));
  const first = h.send({ cmd: 'first' });
  const second = h.send({ cmd: 'second' });
  const data = 'a'.repeat(2 ** 20);
  const wire = Buffer.from('\n{"id":2,"text":"测试🙂"}\r\n{"event":"double_esc"}\n' +
    'invalid\n{"id":1,"data":"' + data + '"}\r\n');
  const out = h.proc.stdout;
  // Feed bytes through the real UTF-8 decoder, including a split code point.
  for (let i = 0; i < 24; i++) out.push(wire.subarray(i, i + 1));
  for (let i = 24; i < wire.length; i += 8191) out.push(wire.subarray(i, i + 8191));
  assert.equal((await second).text, '测试🙂');
  assert.equal((await first).data, data);
  assert.deepEqual(events, ['double_esc']);
  assert.equal(h.pending.size, 0);
});

test('an old child exiting cannot reject requests sent to the replacement', async (t) => {
  const h = setup(t);
  h.start();
  const exited = once(h.proc, 'exit');
  h.abortPending();
  const response = h.send({ cmd: 'status' });
  const replacement = h.proc;
  await exited;
  replacement.stdout.push('{"id":1,"ok":true}\n');
  assert.equal((await response).ok, true);
  assert.equal(h.proc, replacement);
});

test('aborting an in-flight screenshot cancels retries and clears the cache', async (t) => {
  const h = setup(t);
  const first = h.capture();
  assert.equal(first, h.capture());
  h.proc.stdout.push('{"id":1,"ok":true,"desktop_b64":"abc"}\n');
  assert.equal((await first).desktop_b64, 'abc');
  const next = h.capture();
  assert.notEqual(first, next);
  h.abortPending();
  await assert.rejects(next, /restarted/);
  assert.equal(h.lastCapture(), null);
  assert.equal(h.nextId, 3);
  assert.equal(h.proc, null);
});

test('stale replies cannot extend the Windows fallback lifetime', { skip: process.platform !== 'win32' }, async (t) => {
  const h = setup(t);
  const first = h.capture();
  h.proc.stdout.push('{"id":1,"ok":true,"desktop_b64":"abc"}\n');
  assert.equal(await first, h.lastCapture());
  h._lastCaptureAt -= 6000;
  const fallback = h.capture();
  h.proc.stdout.push('{"id":2,"ok":true,"stale":true,"desktop_b64":"abc"}\n');
  assert.equal((await fallback).stale, true);
  assert.equal(h.lastCapture(), null);
});

test('Windows wait references the previous completed input only in the same helper', { skip: process.platform !== 'win32' }, async t => {
  const h = setup(t);
  const input = h.key('up');
  const send = t.mock.method(h, 'send', msg => msg);
  assert.equal(h.waitUi().after_id, undefined);
  h.proc.stdout.push('{"id":1,"ok":true}\n');
  await input;
  assert.deepEqual(h.waitUi({ stable_ms: 70 }), { cmd: 'wait_ui', after_id: 1, wait: { stable_ms: 70 } });
  h.abortPending();
  assert.equal(h.waitUi().after_id, undefined);
  send.mock.restore();
});

test('a broken input pipe promptly rejects pending jobs', async (t) => {
  const h = setup(t);
  const pending = h.send({ cmd: 'test' });
  h.proc.stdin.emit('error', new Error('broken pipe'));
  await assert.rejects(pending, /broken pipe/);
  assert.equal(h.pending.size, 0);
  assert.equal(h.proc, null);
});
