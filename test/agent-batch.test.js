'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Agent } = require('../lib/agent');

// Keep the real parser, execution queue and runTool. No Electron, API or native input.
function setup(extra = {}) {
  const calls = [];
  const helper = {
    async key(key) { calls.push(key); return { ok: true }; },
    async typeText(text) { calls.push(text); return { ok: true }; },
    async waitUi() { calls.push('wait_ui'); },
    ...extra,
  };
  const agent = new Agent({ cfg: {}, helper });
  agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: '' });
  agent.gatherContext = async () => '';
  const step = (text) => {
    agent.streamRound = async (rec, payload, { onText }) => {
      onText(text);
      return { aborted: false };
    };
    return agent.executionStep(0, {});
  };
  return { agent, calls, step };
}

test('stop during the first action cancels already queued keys', async () => {
  let rejectInput;
  const { agent, calls, step } = setup({
    typeText() {
      calls.push('started');
      return new Promise((resolve, reject) => {
        rejectInput = reject;
        queueMicrotask(() => agent.stop());
      });
    },
    abortPending() { rejectInput(new Error('helper restarted')); },
  });
  const out = await step('type "draft"\nkey enter\nkey down\n');
  assert.equal(out.aborted, true);
  assert.deepEqual(calls, ['started']);
});

test('failed open drops dependent input and stale completion, next round can recover', async () => {
  const { calls, step } = setup({
    async openApp() { return { ok: false, error: 'app_not_found' }; },
  });
  const out = await step('open Missing\ntype "draft"\nkey enter\nmaybe_done\ndone');
  assert.deepEqual(calls, ['wait_ui']);
  assert.deepEqual(out.rec.tools_parsed, ['open Missing']);
  assert.equal(out.results[0].ok, false);
  assert.equal(out.end, null);
  assert.equal(out.maybe, false);
  await step('key up');
  assert.deepEqual(calls, ['wait_ui', 'up', 'wait_ui']);
});

test('helper rejection stops the batch and retains the error', async () => {
  const { calls, step } = setup({
    async click() { throw new Error('helper timeout'); },
  });
  const out = await step('c 100 100\nkey enter');
  assert.deepEqual(calls, []);
  assert.match(out.results[0].result, /helper timeout/);
});

test('an unconfirmed foreground app must not receive blind follow-up input', async () => {
  const { calls, step } = setup({
    async openApp() { return { ok: true, activated: false }; },
  });
  await step('open Editor\ntype "draft"');
  assert.deepEqual(calls, ['wait_ui']);
});

test('stop between the two window operations skips the second tile', async () => {
  const { agent, calls, step } = setup({
    async win({ app }) { calls.push(app); queueMicrotask(() => agent.stop()); return { ok: true }; },
  });
  await step('win arrange A B');
  assert.deepEqual(calls, ['A']);
});

test('a negative click reply never counts as a successful click', async () => {
  const { calls, step } = setup({
    async click() { return { ok: false, error: 'denied' }; },
  });
  const out = await step('c 100 100\nkey enter');
  assert.deepEqual(calls, ['wait_ui']);
  assert.match(out.results[0].result, /denied/);
});

test('a broken stream cannot execute its unterminated final command', async () => {
  const { agent, calls } = setup();
  agent.streamRound = async (rec, payload, { onText }) => {
    onText('key up\nkey down');
    return { streamError: 'connection lost' };
  };
  await agent.executionStep(0, {});
  assert.deepEqual(calls, ['up', 'wait_ui']);
});

test('success preserves order, the five-action cap and one UI wait', async () => {
  const { calls, step } = setup();
  const out = await step('key up\nkey down\nkey left\nkey right\nkey enter\nkey up\ndone');
  assert.deepEqual(calls, ['up', 'down', 'left', 'right', 'enter', 'wait_ui']);
  assert.equal(out.end.kind, 'done');
});
