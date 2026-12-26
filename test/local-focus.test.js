'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Agent } = require('../lib/agent');
const { tryLocalFocus } = require('../lib/local-focus');

function fixture(goal = '切到 Safari') {
  const app = { name: 'Safari', pid: 20, bundle: 'com.apple.Safari', hasWin: true };
  const state = { running: [app], front: { pid: 7 }, windows: [{ pid: 20, id: 42 }] };
  const calls = [];
  const helper = {
    async quickState() { calls.push('state'); return state; },
    async win(target) {
      calls.push(target);
      state.front = app;
      return { ok: true, active: true, wid: target.wid };
    },
  };
  const agent = new Agent({ helper, cfg: { apiKey: 'offline', settleMs: 0, maxSteps: 1 } });
  agent.log = agent.writeLog = () => {};
  agent._pushUser(goal, 'voice', 'goal');
  agent.goalOverride = goal;
  agent.streamRound = async () => { throw Error('unexpected network path'); };
  return { state, app, calls, helper, agent, attempt: () => tryLocalFocus(agent, goal) };
}

test('complete run verifies pid, bundle and window without image or model', async () => {
  const { agent, calls } = fixture();
  let log;
  agent.writeLog = value => { log = value; };
  const out = await agent.run();
  assert.equal(out.completed, true);
  assert.equal(log.steps[0].local_complete, true);
  assert.equal(agent.running, false);
  assert.deepEqual(calls, ['state', { action: 'focus', wid: 42 }, 'state']);
});

test('the real voice submission entry dispatches and records a local step', async () => {
  const { agent, calls } = fixture();
  agent.userMessages = [];
  agent.goalOverride = null;
  const run = agent.run.bind(agent);
  let pending;
  agent.run = () => (pending = run());
  assert.equal(agent.submitUserInput('切到 Safari', { source: 'voice' }).started, true);
  assert.equal((await pending).completed, true);
  assert.equal(calls[1].wid, 42);
});

test('opt-out and configured tasks keep the model path', async () => {
  const previous = process.env.DSD_LOCAL_FOCUS;
  try {
    for (const optOut of [true, false]) {
      const { agent, calls } = fixture();
      process.env.DSD_LOCAL_FOCUS = optOut ? '0' : '1';
      if (!optOut) agent.goalOverride = null;
      agent.captureScreen = async () => { calls.push('capture'); return { desktopDim: [1024,640] }; };
      agent.streamRound = async (rec, payload, { onText }) => {
        calls.push('model'); onText('done'); return {};
      };
      assert.equal((await agent.run()).completed, true);
      assert.deepEqual(calls, ['capture','model','state']);
    }
  } finally {
    if (previous === undefined) delete process.env.DSD_LOCAL_FOCUS;
    else process.env.DSD_LOCAL_FOCUS = previous;
  }
});

test('Chinese and English commands, including a goal already met', async () => {
  for (const text of ['请帮我打开Safari。','切换到 Safari','open safari','Switch to SAFARI!']) {
    const { state, app, attempt, calls } = fixture(text);
    state.front = app;
    assert.equal((await attempt()).action, 'already-front');
    assert.deepEqual(calls, ['state']);
  }
});

test('do not route partial names, questions, paths, compound goals, or arbitrary input', async () => {
  for (const text of ['打开 Saf','别打开 Safari','打开 Safari，并搜索','打开 Safari 然后搜索',
    '切到 Safari？','打开 /Applications/Safari.app','打开 https://example.com','type "Safari"']) {
    const { attempt, calls } = fixture(text);
    assert.equal(await attempt(), null);
    assert.ok(calls.every(x => x === 'state'));
  }
});

test('decline ambiguous, truncated, missing, hidden and invalid targets', async () => {
  for (const change of [
    s => s.running.push({ ...s.running[0], pid: 88 }),
    s => s.windows.push({ pid: 20, id: 43 }),
    s => { s.running[0].hidden = true; },
    s => { s.running[0].bundle = ''; },
    s => { s.windows.length = 0; },
    s => { s.windows[0].id = 0; },
    s => { s.windows.length = 40; },
    s => { s.running.length = 60; },
  ]) {
    const { state, calls, attempt } = fixture();
    change(state);
    assert.equal(await attempt(), null);
    assert.deepEqual(calls, ['state']);
  }
});

test('stop or a new instruction during lookup prevents dispatch', async () => {
  for (const update of [a => a.stop(), a => a.addInterjection('等一下')]) {
    const { agent, state, helper, calls, attempt } = fixture();
    helper.quickState = async () => { update(agent); return state; };
    assert.equal(await attempt(), null);
    assert.deepEqual(calls, []);
  }
});

test('stop while focusing does not start verification or a model request', async () => {
  const { agent, calls, helper } = fixture();
  helper.win = async () => { agent.stop(); return { ok: true, active: true, wid: 42 }; };
  const out = await agent.run();
  assert.equal(out.completed, false);
  assert.deepEqual(calls, ['state']);
  assert.equal(agent.statusObj.state, 'stopped');
});

test('a stale window, helper error or interjection cannot produce a false success', async () => {
  for (const change of [
    s => { s.front = { ...s.front, pid: 88 }; },
    s => { s.front = { ...s.front, bundle: 'other' }; },
    s => { s.windows[0].id = 13; },
    () => { throw Error('stale'); },
    (s,a) => a.addInterjection('先别动'),
  ]) {
    const { agent, state, helper, attempt } = fixture();
    const win = helper.win;
    helper.win = async target => { const r = await win(target); change(state, agent); return r; };
    assert.equal((await attempt()).verified, false);
  }
});

test('failed focus reobserves before taking another action', async () => {
  const { agent, helper, calls } = fixture();
  helper.win = async () => { calls.push('failed'); return { ok: false }; };
  agent.captureScreen = async () => { calls.push('capture'); return { desktopDim: [1024,640] }; };
  agent.streamRound = async (rec, payload, { onText }) => {
    calls.push('model'); onText('fail 窗口已消失'); return {};
  };
  assert.equal((await agent.run()).completed, false);
  // The normal path takes a final snapshot as the next step's baseline.
  assert.deepEqual(calls, ['state','failed','capture','model','state']);
});

test('context reads overlap, keep output order and suppress mismatched AX refs', async () => {
  const { agent, helper } = fixture();
  let release, started = false;
  helper.sysinfo = () => new Promise(resolve => { release = resolve; });
  helper.axtree = async () => { started = true; return { ok: true, pid: 55, lines: ['e1 test'] }; };
  const context = agent.gatherContext();
  await Promise.resolve();
  assert.equal(started, true);
  release({ ok: true, front: { pid: 55 } });
  assert.match(await context, /已安装App列表[^]*e1 test/);
  helper.sysinfo = async () => ({ ok: true, front: { pid: 7 } });
  assert.doesNotMatch(await agent.gatherContext(), /e1 test/);
  helper.sysinfo = () => { throw Error('no info'); };
  assert.match(await agent.gatherContext(), /e1 test/);
  helper.axtree = async () => { throw Error('no ax'); };
  assert.match(await agent.gatherContext(), /用户主文件夹/);
});
