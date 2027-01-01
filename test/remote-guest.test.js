'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { RemoteGuestHelper, pyKey } = require('../lib/remoteGuest');

function pngHeader(width = 1920, height = 1080) {
  const b = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(b, 0);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

test('remote guest key mapping supports hotkeys and aliases', () => {
  assert.deepEqual(pyKey('ctrl+shift+s'), ['ctrl', 'shift', 's']);
  assert.deepEqual(pyKey('win+r'), ['win', 'r']);
  assert.deepEqual(pyKey('pgdn'), ['pagedown']);
});

test('remote guest capture and input use the OSWorld guest endpoints', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === '/screenshot') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngHeader());
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'success', returncode: 0, output: '', error: '' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const guest = new RemoteGuestHelper(`http://127.0.0.1:${server.address().port}`);
  guest.useRulers = false;
  const cap = await guest.capture();
  assert.deepEqual(cap.desktop_dim, [1920, 1080]);
  assert.equal(cap.mime, 'image/png');
  const click = await guest.click(321, 654, 1, null, 2);
  assert.equal(click.ok, true, JSON.stringify(click));
  const wait = await guest.waitUi({ nochange_ms: 40 });
  assert.equal(wait.ok, true);

  const executes = requests.filter((r) => r.url === '/execute');
  assert.equal(executes.length, 1);
  const payload = JSON.parse(executes[0].body);
  assert.deepEqual(payload.command.slice(0, 2), ['python', '-c']);
  assert.match(payload.command[2], /pyautogui\.click\(x=321, y=654, button="left", clicks=2/);
  assert.equal(guest.localAddress, undefined);
  guest.stop();
});
