'use strict';
// Local HTTP bridge for OSWorld (opt-in via DSD_BRIDGE_PORT).
// Allows an external harness (mm_agents/dsdivex_agent.py) to submit one task
// instruction to the running DSDiveX agent and wait for its terminal status.
// Only loopback connections are accepted; the server is never started unless
// DSD_BRIDGE_PORT is explicitly set.
const http = require('http');

const MAX_BODY = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('invalid JSON: ' + e.message)); }
    });
    req.on('error', reject);
  });
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * @param {object} opts
 * @param {number} opts.port          loopback port (0 picks a free port)
 * @param {function} opts.getState     returns { serviceOn, running, status, version, platform }
 * @param {function} opts.startService async, ensures agent/helper are ready
 * @param {function} opts.stopService  async
 * @param {function} opts.submitInstruction (text) => { ok, ... }
 * @param {function} opts.stopTask     () => void
 * @param {function} [opts.updateConfig] (patch) => object
 * @param {function} [opts.getLogs]    () => string[]
 */
function createBridge(opts) {
  const listeners = new Set();
  let seq = 0;
  let lastResult = null;
  let active = null; // { id, resolve, timer, startStatusSeq }
  let pendingTerminal = null; // terminal status emitted synchronously during submit
  let server = null;
  let readyPromise = null;

  function onStatus(s) {
    seq++;
    if (active && s) emitStatus(active, s);
    else if (isTerminal(s, true)) pendingTerminal = { seq, s };
  }

  function isTerminal(s, seenRunning) {
    const state = String((s && s.state) || '');
    // agent.run() emits idle when maxSteps is exhausted (completed=false).
    if (state === 'done' || state === 'stopped' || state === 'error') return true;
    return state === 'idle' && !!seenRunning;
  }
  function resultOf(s, id) {
    const status = (s.state === 'done' || s.completed === true) ? 'done' : 'fail';
    const message = String((s && (s.finalMessage || s.message)) || '').trim();
    return {
      ok: status === 'done', status,
      actions: [status === 'done' ? 'DONE' : 'FAIL'],
      reasoning: message, message,
      steps: (s && s.step) || 0, task_id: id,
    };
  }

  function emitStatus(job, s) {
    const state = String(s.state || '');
    if (state === 'planning' || state === 'running') { job.seenRunning = true; return; }
    if (!isTerminal(s, job.seenRunning)) return;
    finish(job, (s.state === 'done' || s.completed === true) ? 'done' : 'fail', s);
  }

  function finish(job, status, s) {
    if (job.done) return;
    job.done = true;
    clearTimeout(job.timer);
    active = null;
    const message = String((s && (s.finalMessage || s.message)) || '').trim();
    const result = {
      ok: status === 'done',
      status,
      actions: [status === 'done' ? 'DONE' : 'FAIL'],
      reasoning: message,
      message,
      steps: (s && s.step) || 0,
      task_id: job.id,
    };
    lastResult = result;
    job.resolve({ code: 200, body: result });
  }

  async function handleExecute(body) {
    const instruction = String(body.instruction == null ? '' : body.instruction).trim();
    if (!instruction) return { code: 400, body: { ok: false, error: 'empty_instruction' } };
    if (active) return { code: 409, body: { ok: false, error: 'task_in_progress', task_id: active.id } };
    const timeoutMs = Math.max(5000, Math.min(3600000,
      Number(body.timeout_ms) || DEFAULT_TIMEOUT_MS));

    const started = await opts.startService();
    if (started && started.ok === false) {
      return { code: 503, body: { ok: false, error: 'service_start_failed', detail: started } };
    }
    const state = opts.getState();
    if (state.running) {
      return { code: 409, body: { ok: false, error: 'agent_already_running' } };
    }

    const id = 'dsd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const startStatusSeq = seq;
    const submitted = opts.submitInstruction(instruction, body);
    if (!submitted || submitted.ok === false) {
      return { code: 500, body: { ok: false, error: 'submit_failed', detail: submitted } };
    }

    // A synchronous mock or immediate failure may have already produced a
    // terminal status while submitInstruction was executing.
    const curr = opts.getState().status;
    const syncTerminal = (pendingTerminal && pendingTerminal.seq > startStatusSeq) ? pendingTerminal.s
      : ((curr && /^(done|stopped|error)$/.test(String(curr.state)) && seq > startStatusSeq) ? curr : null);
    pendingTerminal = null;
    if (syncTerminal && isTerminal(syncTerminal, true)) {
      lastResult = resultOf(syncTerminal, id);
      return { code: 200, body: lastResult };
    }

    return await new Promise((resolve) => {
      const job = { id, resolve, startStatusSeq, seenRunning: false, done: false, timer: null };
      job.timer = setTimeout(() => {
        try { opts.stopTask(); } catch (_) {}
        finish(job, 'fail', { state: 'stopped', message: 'bridge timeout (' + timeoutMs + 'ms)' });
      }, timeoutMs);
      active = job;
    });
  }

  function route(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const remote = req.socket.remoteAddress || '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      return send(res, 403, { ok: false, error: 'loopback_only' });
    }
    (async () => {
      try {
        if (req.method === 'GET' && pathname === '/health') {
          const s = opts.getState();
          return send(res, 200, {
            ok: true, status: 'ok', serviceOn: !!s.serviceOn, running: !!s.running,
            agent: s.status || null, version: s.version || null,
            platform: s.platform || null, busy: !!active,
          });
        }
        if (req.method === 'GET' && pathname === '/status') {
          return send(res, 200, {
            ok: true, state: opts.getState(), active: active ? active.id : null,
            lastResult,
          });
        }
        if (req.method === 'POST' && pathname === '/execute') {
          const body = await readJson(req);
          const out = await handleExecute(body);
          return send(res, out.code, out.body);
        }
        if (req.method === 'POST' && pathname === '/stop') {
          try { opts.stopTask(); } catch (_) {}
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && pathname === '/config' && typeof opts.updateConfig === 'function') {
          const body = await readJson(req);
          return send(res, 200, { ok: true, config: opts.updateConfig(body || {}) });
        }
        return send(res, 404, { ok: false, error: 'not_found', path: pathname });
      } catch (e) {
        if (active) {
          const job = active;
          active = null;
          job.done = true;
          clearTimeout(job.timer);
          const failed = { ok: false, status: 'fail', actions: ['FAIL'], reason: String((e && e.message) || e), task_id: job.id };
          lastResult = failed;
          job.resolve({ code: 200, body: failed });
        }
        try { return send(res, 500, { ok: false, error: String((e && e.message) || e) }); }
        catch (_) {}
      }
    })();
  }

  function start() {
    if (server) return server;
    server = http.createServer(route);
    readyPromise = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port == null ? 0 : opts.port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve(server.address().port);
      });
    });
    return server;
  }
  function ready() { return readyPromise || Promise.resolve(null); }
  function stop() {
    if (active) finish(active, 'fail', { state: 'stopped', message: 'bridge stopped' });
    if (server) { try { server.close(); } catch (_) {} server = null; }
  }
  return { start, ready, stop, onStatus, get port() { return server && server.address() ? server.address().port : null; } };
}

module.exports = { createBridge };
