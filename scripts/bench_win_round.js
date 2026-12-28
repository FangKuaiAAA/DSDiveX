'use strict';
// A controlled Agent executionStep, including real Node/Python IPC and JPEG encoding.
// Only run against a trusted DSDiveX checkout. No keyboard hook, live input, desktop
// capture, foreground enumeration, network, microphone or API key.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const fixture = String.raw`
import json, os, sys, tempfile
tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
os.environ["APPDATA"] = tmp.name
os.environ["DSD_CAPTURE_RAW"] = "0"
sys.path.insert(0, sys.argv[1])
import helper as h
from PIL import Image
size = (3200, 2000)
raw = Image.linear_gradient("L").resize(size).convert("RGB").tobytes("raw", "BGRX")
h._grab_primary_rgb = lambda: (*size, raw)
h.user32.GetCursorPos = lambda ptr: 1
h.quick_app_state = lambda: {"running": [], "windows": []}
def key(_):
    h._bump("visual")
    return {"ok": True}
h.do_key = key
for line in sys.stdin.buffer:
    obj = json.loads(line)
    if obj["cmd"] not in ("capture", "key", "quickstate", "wait_ui"):
        raise RuntimeError("unexpected request")
    if obj["cmd"] == "capture":
        obj["force"] = True
    h.handle_line(json.dumps(obj))
`;

async function main() {
  const [before, python, rounds = '25', delay = '600'] = process.argv.slice(2);
  const n = Number(rounds), modelMs = Number(delay);
  if (process.platform !== 'win32' || !before || !python || !Number.isInteger(n) || n < 1 ||
      !Number.isFinite(modelMs) || modelMs < 0) {
    throw Error('Usage on Windows: node scripts/bench_win_round.js <baseline dir> <python.exe> [rounds] [model ms]');
  }
  const agents = [path.resolve(before), path.resolve(__dirname, '..')].map(root => {
    const { Agent } = require(path.join(root, 'lib/agent'));
    const { NativeHelper } = require(path.join(root, 'lib/native'));
    const helper = new NativeHelper();
    helper.bin = python;
    helper.cmd = { args: ['-u', '-c', fixture, path.join(root, 'native/win')] };
    const agent = new Agent({ cfg: { settleMs: 100 }, helper });
    agent.runAbort = new AbortController();
    agent.gatherContext = async () => '';
    return agent;
  });
  const samples = [[], []];
  const originalFetch = global.fetch;
  global.fetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    assert.ok(payload.messages[0].content.some(p => p.image_url));
    await sleep(modelMs);
    return new Response('data: {"choices":[{"delta":{"content":"key up\\n"}}]}\n\ndata: [DONE]\n\n');
  };
  try {
    for (let i = 0; i < n + 2; i++) {
      for (const j of [i % 2, 1 - i % 2]) {
        const agent = agents[j];
        const start = performance.now();
        const result = await agent.executionStep(i, {});
        await agent.actionEndSnapPromise;
        const elapsed = performance.now() - start;
        assert.equal(result.results.length, 1);
        assert.ok(result.results[0].ok);
        assert.ok(result.results[0].wait);
        const capture = agent.helper.lastCapture();
        assert.ok(capture && !capture.share && !capture.stale);
        if (i >= 2) samples[j].push(elapsed);
      }
      assert.ok(agents[0].helper.lastCapture().desktop_b64 === agents[1].helper.lastCapture().desktop_b64,
        'different JPEG bytes');
    }
    for (const s of samples) s.sort((a, b) => a - b);
    const median = s => (s[Math.floor((n - 1) / 2)] + s[Math.floor(n / 2)]) / 2;
    const [a, b] = samples.map(median);
    console.log('Synthetic step (%d ms mock model), median ms: %s -> %s (%sx)', modelMs,
      a.toFixed(2), b.toFixed(2), (a / b).toFixed(2));
    console.log('p95 ms:', samples.map(s => s[Math.ceil(n * 0.95) - 1].toFixed(2)).join(' -> '));
  } finally {
    global.fetch = originalFetch;
    for (const agent of agents) agent.stop();
  }
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
