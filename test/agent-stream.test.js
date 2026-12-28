'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Agent } = require('../lib/agent');

function setup(helper = {}) {
  const agent = new Agent({ cfg: { settleMs: 1000 }, helper });
  agent.runAbort = new AbortController();
  agent.gatherContext = async () => '';
  return agent;
}

function openStream(t, data) {
  const cancelled = t.mock.fn(() => new Promise(() => {}));
  const body = new ReadableStream({
    start(controller) {
      const bytes = Buffer.from(data);
      // Split a UTF-8 character and leave the connection open after the terminal event.
      const cut = bytes.indexOf('好') + 1;
      controller.enqueue(bytes.subarray(0, cut));
      controller.enqueue(bytes.subarray(cut));
    },
    cancel: cancelled,
  });
  t.mock.method(global, 'fetch', async () => new Response(body));
  return cancelled;
}

test('DONE ends an open SSE stream, preserves usage and excludes trailing commands', { timeout: 1500 }, async (t) => {
  const cancelled = openStream(t, ': keepalive\r\ndata: {"choices":[{"delta":{"content":"你好"}}]}\r\n' +
    'data: {"usage":{"prompt_tokens":7}}\n\ndata: [DONE]\r\n\r\ndata: {"choices":[{"delta":{"content":"key enter\\n"}}]}\n');
  const rec = {}, pieces = [];
  const result = await setup().streamRound(rec, {}, { onText: p => pieces.push(p) });
  assert.equal(result.streamError, null);
  assert.deepEqual(pieces, ['你好']);
  assert.equal(rec.usage.prompt_tokens, 7);
  assert.equal(cancelled.mock.callCount(), 1);
});

test('a terminal model error cannot become an empty round or run a trailing command', { timeout: 1500 }, async t => {
  openStream(t, 'data: {"error":{"message":"quota"}}\n\ndata: {"choices":[{"delta":{"content":"key enter\\n"}}]}\n');
  const key = t.mock.fn();
  const agent = setup({ key });
  agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: 'frame' });
  const out = await agent.executionStep(0, {});
  assert.equal(out.end.kind, 'fail');
  assert.match(out.end.message, /quota/);
  assert.equal(key.mock.callCount(), 0);
});

test('stopping during the settle delay never starts another screenshot', async t => {
  const capture = t.mock.fn();
  const agent = setup({ capture });
  const pending = agent.captureScreen();
  agent.stop();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(capture.mock.callCount(), 0);
});

test('one previous action image survives empty rounds and expires after 20 skips', async () => {
  const agent = setup({ key: async () => ({ ok: true }), waitUi: async () => {} });
  let frame = 0, images, output = 'key up\n';
  agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: 'frame' + (++frame), mime: 'image/png' });
  agent.streamRound = async (rec, payload, { onText }) => {
    images = payload.messages[0].content.filter(c => c.image_url).map(c => c.image_url.url);
    onText(output);
    return {};
  };
  for (let i = 0; i < 25; i++) {
    await agent.executionStep(i, {});
    assert.equal(images.length, i === 0 ? 1 : 2);
    if (i) assert.equal(images[1], 'data:image/png;base64,frame' + i);
  }
  output = '';
  for (let i = 0; i < 20; i++) {
    const { rec } = await agent.executionStep(25 + i, {});
    assert.equal(rec.prev_shots_skipped_empty, i);
    assert.equal(images[1], 'data:image/png;base64,frame25');
    output = 'done ok\n';
  }
  const { rec } = await agent.executionStep(45, {});
  assert.equal(rec.prev_shots_skipped_empty, 20);
  assert.deepEqual(images, ['data:image/png;base64,frame46']);
  assert.equal(agent.lastActionShot, null);
});
