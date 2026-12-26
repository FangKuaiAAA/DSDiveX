'use strict';
// Offline A/B harness: real Agent.run + parser, simulated native and model calls.
// Run with a separate checkout of the unmodified lib/agent.js as argv[2].
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const path = require('node:path');
const { Agent: Candidate } = require('../lib/agent');
if (!process.argv[2]) throw Error('usage: node bench/focus.js path/to/baseline/lib/agent.js [samples]');
const { Agent: Original } = require(path.resolve(process.argv[2]));
const samples = Number(process.argv[3] || 15);
assert(Number.isInteger(samples) && samples >= 3);
assert.notEqual(Original, Candidate);
assert.notEqual(process.env.DSD_LOCAL_FOCUS, '0');
const delay = ms => ms ? sleep(ms) : Promise.resolve();
const profiles = [
  // label, model, native focus, snapshot, capture, settle, sysinfo, AX tree, goal
  ['zero-delay control', 0, 0, 0, 0, 0, 0, 0],
  ['default settle only', 0, 10, 2, 0, 100, 0, 0],
  ['low RTT', 100, 30, 4, 30, 100, 12, 24],
  ['warm switch', 600, 40, 5, 60, 100, 20, 50],
  ['slow focus', 600, 180, 10, 60, 100, 20, 50],
  ['ordinary visual', 600, 40, 5, 60, 100, 20, 50, '切到显示文档的窗口'],
  ['AX bound', 100, 30, 4, 30, 100, 180, 240, '切到显示文档的窗口'],
];

async function run(Agent, [, model, focus, snapshot, capture, settleMs, info, ax, goal = '切到 Safari']) {
  const app = { name: 'Safari', pid: 42, bundle: 'com.apple.Safari', hasWin: true };
  const windows = [{ id: 99, pid: 42, app: 'Safari', title: '文档' }];
  let front = { pid: 4, bundle: 'com.apple.finder' };
  let activated, dispatch, modelCalls = 0, captures = 0, actions = 0;
  const helper = {
    async quickState() {
      await delay(snapshot);
      return { front, running: [app], windows };
    },
    async sysinfo() { await delay(info); return { ok: true, front, windows }; },
    async axtree() { await delay(ax); return { ok: true, pid: front.pid, lines: [] }; },
    async capture() {
      captures++;
      await delay(capture);
      return { ok: true, desktop_b64: 'AA==', desktop_dim: [1024,640], full_px: [1710,1112] };
    },
    async win({ action, wid }) {
      assert.equal(action, 'focus');
      assert.equal(wid, 99);
      actions++;
      dispatch = performance.now();
      await delay(focus);
      front = app;
      activated = performance.now();
      return { ok: true, active: true, wid };
    },
    async waitUi() { return {}; }, // deliberately no simulated UI wait for baseline
  };
  const agent = new Agent({ cfg: { settleMs, apiKey: 'offline', maxSteps: 1 }, helper });
  agent.writeLog = agent.log = () => {};
  agent.streamRound = async (rec, payload, { onText }) => {
    modelCalls++;
    await delay(model);
    onText('win focus 99\ndone');
    return { aborted: false };
  };
  agent.goalOverride = goal;
  agent._pushUser(goal, 'voice', 'goal');
  const start = performance.now();
  const out = await agent.run();
  const total = performance.now() - start;
  assert.equal(out.completed, true);
  assert.equal(actions, 1);
  assert.equal(front.pid, 42);
  const expectedCalls = Agent === Candidate && goal === '切到 Safari' ? 0 : 1;
  assert.equal(modelCalls, expectedCalls);
  assert.equal(captures, expectedCalls);
  return { total, dispatch: dispatch - start, activated: activated - start, modelCalls, captures };
}

function summary(rows) {
  const q = (k, p) => rows.map(r => r[k]).sort((a,b) => a-b)[Math.ceil(rows.length*p)-1];
  return { dispatch: q('dispatch',.5), activated: q('activated',.5),
    total: q('total',.5), p95: q('total',.95), requests: rows[0].modelCalls, captures: rows[0].captures };
}
async function compare(profile) {
  const pairs = [[], []];
  for (let i = -1; i < samples; i++) {
    for (const j of i % 2 ? [1, 0] : [0, 1]) {
      const row = await run(j ? Candidate : Original, profile);
      if (i >= 0) pairs[j].push(row);
    }
  }
  const [before, after] = pairs.map(summary);
  return { scenario: profile[0], before, after, ratio: before.total/after.total,
    activationRatio: before.activated/after.activated };
}
(async () => {
  console.log('Offline simulation. Times in ms, median except p95. Samples per arm:', samples);
  const rows = await Promise.all(profiles.map(compare));
  console.log(JSON.stringify(rows, (k,v) => typeof v === 'number' ? +v.toFixed(3) : v, 2));
})().catch(err => { console.error(err); process.exitCode = 1; });
