'use strict';
// Replay decoded chunks through the production JSON parser. Excludes OS pipe I/O.
// Optional argument: path to another checkout's lib/native.js.
const path = require('node:path');
const assert = require('node:assert/strict');
const { NativeHelper } = require(path.resolve(process.argv[2] || 'lib/native.js'));
const helper = new NativeHelper();
helper.bin = process.execPath;
helper.cmd = { args: ['-e', 'process.stdin.resume()'] };
helper.start();

try {
  for (const kib of [160, 1024, 4096]) {
    const wire = JSON.stringify({ id: 1, desktop_b64: 'A'.repeat(kib * 1024), label: '测试' }) + '\r\n';
    const chunks = [];
    const bytes = Buffer.from(wire);
    const decoder = new TextDecoder();
    for (let i = 0; i < bytes.length; i += 65536) {
      chunks.push(decoder.decode(bytes.subarray(i, i + 65536), { stream: true }));
    }
    const times = [];
    for (let i = -3; i < 25; i++) {
      let len = 0;
      helper.pending.set(1, { resolve: (r) => { len = r.desktop_b64.length; } });
      const start = performance.now();
      for (const chunk of chunks) helper.proc.stdout.emit('data', chunk);
      const ms = performance.now() - start;
      assert.equal(len, kib * 1024);
      if (i >= 0) times.push(ms);
    }
    times.sort((a, b) => a - b);
    console.log(kib + ' KiB: median ' + times[12].toFixed(3) + ' ms, p95 ' + times[23].toFixed(3) + ' ms');
  }
} finally {
  helper.abortPending();
}
