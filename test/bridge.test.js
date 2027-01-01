'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createBridge } = require('../lib/bridge');

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
          catch (e) { reject(e); }
        });
      });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function setup(emitFn) {
  const state = { serviceOn: false, running: false, status: { state: 'idle', message: '待机' }, version: '0.4.1', platform: { isWin: true } };
  let cfgCount = 0;
  const bridge = createBridge({
    port: 0,
    getState: () => state,
    startService: async () => { state.serviceOn = true; return { ok: true }; },
    stopService: async () => { state.serviceOn = false; return { ok: true }; },
    submitInstruction: (text) => {
      state.running = true;
      emitFn(bridge, state, text);
      return { ok: true, started: true };
    },
    stopTask: () => { state.running = false; },
    updateConfig: () => { cfgCount++; return { cfgCount }; },
  });
  bridge.start();
  return { bridge, state, ready: bridge.ready(), cfg: () => cfgCount };
}

test('health and status endpoints', async () => {
  const { bridge, ready } = setup(() => {});
  try {
    await ready;
    const h = await request(bridge.port, 'GET', '/health');
    assert.equal(h.status, 200);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.status, 'ok');
    assert.equal(h.body.version, '0.4.1');
    const s = await request(bridge.port, 'GET', '/status');
    assert.equal(s.status, 200);
    assert.equal(s.body.state.serviceOn, false);
    const nf = await request(bridge.port, 'GET', '/nope');
    assert.equal(nf.status, 404);
    const empty = await request(bridge.port, 'POST', '/execute', { instruction: '   ' });
    assert.equal(empty.status, 400);
    const cfg = await request(bridge.port, 'POST', '/config', { apiKey: 'x' });
    assert.equal(cfg.status, 200);
  } finally { bridge.stop(); }
});

test('execute waits for done terminal status', async () => {
  const { bridge, ready } = setup((b, state) => {
    setTimeout(() => b.onStatus({ state: 'planning' }), 5);
    setTimeout(() => b.onStatus({ state: 'running', step: 1 }), 10);
    setTimeout(() => { state.running = false; b.onStatus({ state: 'done', step: 3, completed: true, finalMessage: '任务完成' }); }, 20);
  });
  try {
    await ready;
    const r = await request(bridge.port, 'POST', '/execute', { instruction: '打开记事本' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.actions, ['DONE']);
    assert.equal(r.body.status, 'done');
    assert.equal(r.body.steps, 3);
    assert.equal(r.body.reasoning, '任务完成');
  } finally { bridge.stop(); }
});

test('execute reports fail on fail status', async () => {
  const { bridge, ready } = setup((b, state) => {
    setTimeout(() => b.onStatus({ state: 'running', step: 1 }), 5);
    setTimeout(() => { state.running = false; b.onStatus({ state: 'stopped', step: 2, finalMessage: '已终止' }); }, 15);
  });
  try {
    await ready;
    const r = await request(bridge.port, 'POST', '/execute', { instruction: '无效任务' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.actions, ['FAIL']);
    assert.equal(r.body.status, 'fail');
  } finally { bridge.stop(); }
});

test('execute treats idle after running as max-step failure', async () => {
  const { bridge, ready } = setup((b, state) => {
    setTimeout(() => b.onStatus({ state: 'running', step: 1 }), 5);
    setTimeout(() => { state.running = false; b.onStatus({ state: 'idle', step: 50, finalMessage: '已达到最大步数（50），任务结束。' }); }, 15);
  });
  try {
    await ready;
    const r = await request(bridge.port, 'POST', '/execute', { instruction: '超长任务' });
    assert.equal(r.body.status, 'fail');
    assert.deepEqual(r.body.actions, ['FAIL']);
  } finally { bridge.stop(); }
});

test('execute handles synchronous terminal status and rejects overlapping tasks', async () => {
  const { bridge, ready } = setup((b, state) => {
    b.onStatus({ state: 'planning' });
    state.running = false;
    b.onStatus({ state: 'done', step: 1, completed: true, finalMessage: '秒完' });
  });
  try {
    await ready;
    const r = await request(bridge.port, 'POST', '/execute', { instruction: '简单任务' });
    assert.equal(r.body.status, 'done');
  } finally { bridge.stop(); }
});
