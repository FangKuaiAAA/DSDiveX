'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const platform = require('../lib/platform');
const { Agent } = require('../lib/agent');

function fixture(t, opts = {}) {
  const calls = [], requests = [], logs = [];
  const helper = {
    async capture() {
      return { ok: true, desktop_b64: 'same', desktop_dim: [1024, 640], full_px: [1280, 800],
        app_snapshot: { front: { wid: 12, pid: 100, name: 'Editor', frame: '1001' } } };
    },
    async click() { calls.push('click'); return { ok: true }; },
    async key(k) { calls.push(k); return { ok: true }; },
    async typeText(s) { calls.push(s); return { ok: true }; },
    async waitUi() { return { status: 'no_change' }; },
    ...opts.helper,
  };
  const cfg = { settleMs: 0, apiKey: 'test-only', maxSteps: 4, taskPrompt: '修改第一段', ...opts.cfg };
  const a = new Agent({ cfg, helper });
  a.gatherContext = async () => '';
  a.writeLog = log => logs.push(log);
  a.log = () => {};
  t.mock.method(global, 'fetch', async () => { throw Error('unexpected network request'); });
  a.streamRound = async (rec, payload, { onText }) => {
    requests.push(payload);
    const next = opts.replies?.[requests.length - 1] ?? 'done 完成';
    if (typeof next === 'function') await next(onText, a);
    else onText(next + '\n');
    return {};
  };
  return { a, helper, calls, requests, logs };
}

for (const source of ['voice', 'text']) {
  test(source + ' supersedes queued enter, stale done and the old plan', async t => {
    const { a, calls, requests } = fixture(t, { cfg: { planEnabled: true },
      replies: ['type "draft"\nkey enter\ndone 已发送', 'done 草稿'] });
    a.plan = async () => ({ plan: 'OLD_PLAN', planCall: {} });
    a.helper.typeText = async s => {
      calls.push(s);
      a.submitUserInput('先别发，留作草稿', { source });
      return { ok: true };
    };
    const result = await a.run();
    assert.deepEqual(calls, ['draft']);
    assert.equal(result.finalMessage, '草稿');
    assert.equal(requests.length, 2);
    assert.match(JSON.stringify(requests[1]), /留作草稿/);
    assert.doesNotMatch(JSON.stringify(requests[1]), /OLD_PLAN/);
  });
}

test('an interjection before a standalone done requires a fresh decision', async t => {
  const { a, requests } = fixture(t, { replies: [
    (send, a) => { a.addInterjection('改为第二段'); send('done 旧任务\n'); }, 'done 新任务',
  ] });
  assert.equal((await a.run()).finalMessage, '新任务');
  assert.match(JSON.stringify(requests[1]), /改为第二段/);
});

test('speech onset aborts inference before ASR. A manual pause survives recognition', { timeout: 2500 }, async t => {
  const { a, calls, requests } = fixture(t, { replies: [
    (send, a) => {
      const oldSignal = a.runAbort.signal;
      a.setSpeaking(true);
      assert.equal(oldSignal.aborted, true);
      send('key enter\n');
    }, 'done 继续',
  ] });
  const active = a.run();
  await tick();
  assert.equal(a.speaking, true);
  a.submitUserInput('先别发。', { source: 'voice' });
  a.setSpeaking(false);
  a.submitUserInput('留作草稿。', { source: 'voice' });
  await tick();
  assert.equal(a.paused, true);
  assert.equal(requests.length, 1);
  a.submitUserInput('继续。', { source: 'voice' });
  assert.equal((await active).finalMessage, '继续');
  assert.match(JSON.stringify(requests[1]), /先别发/);
  assert.deepEqual(calls, []);
});

test('local stop wakes a paused loop and never sends the stop word to the model', { timeout: 2500 }, async t => {
  const { a, requests } = fixture(t, { replies: [(_, a) => a.pause()] });
  const active = a.run();
  await tick();
  a.submitUserInput('停止。', { source: 'voice' });
  assert.equal((await active).completed, false);
  assert.equal(requests.length, 1);
  assert.equal(a.running, false);
});

test('blocks stale frames before planning and execution, bounded retries', async t => {
  const { a, calls, requests } = fixture(t, { cfg: { planEnabled: true },
    helper: { capture: async () => ({ ok: true, full_px: [10, 10], stale: true }) } });
  const result = await a.run();
  assert.equal(result.completed, false);
  assert.equal(result.steps, 3);
  assert.equal(requests.length, 0);
  assert.deepEqual(calls, []);
  assert.equal(global.fetch.mock.callCount(), 0);
});

test('unchanged screen prevents another click while loading including trailing input', async t => {
  const { a, calls } = fixture(t, { replies: ['c 100 200\nmay_wait', 'c 100 200\nkey enter', 'c 100 200\ndone', 'done ok'] });
  await a.run();
  assert.deepEqual(calls, ['click']);
});

test('changed frame permits reuse of coordinates', async t => {
  const { a, helper, calls } = fixture(t, { replies: ['c 100 200\nmay_wait', 'c 100 200'] });
  const capture = helper.capture;
  helper.capture = async () => ({ ...await capture(), desktop_b64: String(calls.length) });
  await a.run();
  assert.deepEqual(calls, ['click', 'click']);
});

test('rotating endpoint or credential drops prior prompts, app history and images', async t => {
  for (const patch of [{ baseUrl: 'https://b.invalid' }, { apiKey: 'replacement' }]) {
    const { a, requests } = fixture(t, { replies: ['key down', 'done first'] });
    await a.run();
    assert.ok(a.lastActionShot);
    a.updateConfig(patch);
    a.updateConfig({ taskPrompt: 'new task' });
    await a.run();
    assert.equal(requests.at(-1).messages[0].content.filter(c => c.image_url).length, 1);
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /修改第一段|key down →/);
  }
});

test('credentials changed mid-flight reject the old response', async t => {
  const { a, calls } = fixture(t, { replies: [
    (send, a) => { a.updateConfig({ apiKey: 'rotated' }); send('key enter\ndone\n'); },
  ] });
  assert.equal((await a.run()).completed, false);
  assert.deepEqual(calls, []);
  assert.equal(a.userMessages.length, 0);
  assert.equal(a.lastActionShot, null);
});

test('a draft or a sensitive shortcut cannot be committed in the same batch', async t => {
  for (const key of ['enter', 'shift+delete']) {
    const { a, calls } = fixture(t, { cfg: { taskPrompt: '只写草稿' },
      replies: ['type "draft"\nkey ' + key + '\ndone'] });
    const out = await a.run();
    assert.equal(out.completed, false);
    assert.deepEqual(calls, ['draft']);
  }
});

test('automatic thinking is opt-in, one recovery round only, never on a custom endpoint', async t => {
  for (const cfg of [{}, { adaptiveThinking: true }, { adaptiveThinking: true, baseUrl: 'https://other.invalid' },
    { adaptiveThinking: true, customParams: '{"temperature":0.3}' }]) {
    const { a, requests } = fixture(t, { cfg, helper: { key: async () => ({ ok: false }) },
      replies: ['key up', 'key down', 'key right', 'done ok'] });
    await a.run();
    const enabled = cfg.adaptiveThinking && !cfg.baseUrl && !cfg.customParams;
    assert.deepEqual(requests.map(r => r.thinking.type), ['disabled', 'disabled', enabled ? 'enabled' : 'disabled', 'disabled']);
  }
});

test('guard refusal cancels dependent input and discards done', async t => {
  const { a, calls } = fixture(t, { helper: { click: async () => ({ ok: false, guard_error: true, error: 'scene_changed' }) },
    replies: ['c 320 450\nkey enter\ndone old', 'done new'] });
  assert.equal((await a.run()).finalMessage, 'new');
  assert.deepEqual(calls, []);
});

test('HUD messages preserve the first frame check and repeated guard failures stop', async t => {
  const frames = [];
  const { a, requests, calls } = fixture(t, {
    replies: Array(4).fill('hud "操作中"\nc 320 450\nkey enter\ndone old'),
    helper: { async click(x, y, button, wait, count, target) {
      frames.push(target?.frame);
      return { ok: false, guard_error: true, error: 'foreground_changed' };
    } },
  });
  const out = await a.run();
  assert.equal(out.completed, false);
  assert.match(out.finalMessage, /无法确认界面状态/);
  assert.equal(requests.length, 3);
  if (platform.isWin) assert.deepEqual(frames, ['1001', '1001', '1001']);
  assert.deepEqual(calls, []);
});

test('Windows exact local focus checks window ID and PID; ambiguity falls back to vision', { skip: !platform.isWin }, async t => {
  for (const state of ['unique', 'ambiguous', 'wrongPid', 'corrected']) {
    const first = { id: 12, pid: 8, app: '计算器' };
    let snapshots = 0;
    const { a, requests, calls } = fixture(t, { cfg: { taskPrompt: '切到计算器' },
      helper: {
        async quickState() {
          if (state === 'corrected' && ++snapshots === 1) a.submitUserInput('改为记事本');
          return { ok: true, front: { wid: 12, pid: state === 'wrongPid' ? 9 : 8 },
            windows: state === 'ambiguous' ? [first, { ...first, id: 13 }] : [first] };
        },
        async win({ wid, expected_pid }) { calls.push([wid, expected_pid]); return { ok: true, wid, active: true }; },
      },
    });
    const result = await a.run();
    assert.equal(!!result.local, state === 'unique');
    assert.equal(requests.length, state === 'unique' ? 0 : 1);
    assert.deepEqual(calls, ['unique','wrongPid'].includes(state) ? [[12, 8]] : []);
  }
});

test('a moved pointer alone cannot authorize another submit on a stable thumbnail', async t => {
  const { a, calls, helper } = fixture(t, { replies: ['c 100 200\nmay_wait', 'c 100 200\nkey enter', 'done'] });
  const capture = helper.capture;
  helper.capture = async () => {
    const cap = await capture();
    cap.app_snapshot.front.scene = 'same-scene';
    cap.desktop_b64 += calls.length;
    return cap;
  };
  await a.run();
  assert.deepEqual(calls, ['click']);
});

test('an interrupted open SSE stream is aborted and the next turn can complete', { timeout: 2500 }, async t => {
  const { a, calls } = fixture(t);
  delete a.streamRound;
  let first;
  global.fetch.mock.mockImplementation(async (url, { signal }) => {
    if (first) {
      assert.notEqual(first, signal);
      return new Response('data: {"choices":[{"delta":{"content":"done 新任务"}}]}\n\ndata: [DONE]\n');
    }
    first = signal;
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"key ent"}}]}\n'));
        signal.addEventListener('abort', () => c.error(signal.reason), { once: true });
        setImmediate(() => a.submitUserInput('只看第二页'));
      },
    }));
  });
  const result = await a.run();
  assert.equal(first.aborted, true);
  assert.equal(result.finalMessage, '新任务');
  assert.equal(global.fetch.mock.callCount(), 2);
  assert.deepEqual(calls, []);
});
