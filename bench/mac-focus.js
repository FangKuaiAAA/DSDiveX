'use strict';
// Opt-in native A/B. Alternates two already visible apps; no network or disk captures.
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { Agent } = require('../lib/agent');
const { NativeHelper } = require('../lib/native');
const { uniqueTarget } = require('../lib/local-focus');

async function main() {
  const [flag, first, second, count = '6'] = process.argv.slice(2);
  const n = Number(count);
  if (process.platform !== 'darwin' || flag !== '--switch' || !first || !second ||
      !Number.isInteger(n) || n < 2 || n > 50) {
    throw Error('macOS only: node bench/mac-focus.js --switch "Safari" "Notes" [pairs per mode, 2-50]');
  }
  delete process.env.DSD_SAVE_IMAGES;
  const helper = new NativeHelper();
  let stopped = false, agent;
  const stop = () => { stopped = true; agent?.stop(); };
  process.once('SIGINT', stop);
  helper.onEvent(e => { if (e.event === 'double_esc') stop(); });
  const times = [[], []];
  try {
    const initial = await helper.quickState();
    const targets = [first, second].map(name => uniqueTarget(initial, name.toLowerCase()));
    assert(targets.every(Boolean) && targets[0].pid !== targets[1].pid,
      'Select two distinct running apps, each with exactly one visible window.');
    console.log('Switching real windows in 3s. Double Esc or Ctrl+C to stop. No API requests.');
    await delay(3000);
    for (let i = -1; i < n; i++) {
      for (const local of (i % 2 ? [1, 0] : [0, 1])) {
        process.env.DSD_LOCAL_FOCUS = String(local);
        for (const j of [0, 1]) {
          if (stopped) return;
          const target = targets[j], name = [first, second][j];
          const before = await helper.quickState();
          if (stopped) return;
          assert.deepEqual(uniqueTarget(before, name.toLowerCase()), target, 'Target changed');
          if (i >= 0) assert.notEqual(before.front.pid, target.pid, 'Unexpected foreground');
          agent = new Agent({ helper, cfg: { apiKey: 'offline', maxSteps: 1, settleMs: 100 } });
          agent.log = agent.writeLog = () => {};
          let modelCalls = 0;
          agent.streamRound = async (rec, payload, { onText }) => {
            modelCalls++;
            // Give the regular route the correct action immediately, no inference delay.
            if (!stopped && !local) onText('win focus ' + target.wid + '\ndone');
            return { aborted: stopped || !!local };
          };
          const goal = 'switch to ' + name;
          agent._pushUser(goal, 'text', 'goal');
          agent.goalOverride = goal;
          const start = performance.now();
          const result = await agent.run();
          const elapsed = performance.now() - start;
          if (stopped) return;
          assert.equal(result.completed, true, 'Switch was not confirmed');
          assert.equal(modelCalls, 1 - local, 'Unexpected fallback');
          const after = await helper.quickState();
          assert.equal(after.front.pid, target.pid);
          assert.equal(after.front.bundle, target.bundle);
          assert.deepEqual(uniqueTarget(after, name.toLowerCase()), target);
          if (i >= 0) times[local].push(elapsed);
          await delay(250);
        }
      }
    }
    if (stopped) return;
    const summary = times.map(arr => {
      arr.sort((a,b) => a-b);
      return { samples: arr.length, median: arr[Math.ceil(arr.length/2)-1],
        p95: arr[Math.ceil(.95*arr.length)-1] };
    });
    console.log({ visualMs: summary[0], localMs: summary[1], ratio: summary[0].median/summary[1].median });
  } finally {
    process.removeListener('SIGINT', stop);
    helper.stop();
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
