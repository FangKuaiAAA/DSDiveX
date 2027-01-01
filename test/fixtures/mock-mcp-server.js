'use strict';
const readline = require('readline');

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch (_) { return; }
  if (!msg || msg.id == null) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (message, code) => send({ jsonrpc: '2.0', id: msg.id, error: { code: code || -32000, message } });
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'DSDiveX Mock MCP', version: '1.0.0' },
    });
  } else if (msg.method === 'tools/list') {
    reply({
      tools: [
        {
          name: 'echo', description: 'Echo text without side effects',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'write_note', description: 'Pretend to write a note',
          inputSchema: { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' } }, required: ['name', 'text'] },
          annotations: { readOnlyHint: false },
        },
        { name: 'explode', description: 'Return an MCP tool error', inputSchema: { type: 'object', properties: {} } },
      ],
    });
  } else if (msg.method === 'tools/call') {
    const name = String(msg.params && msg.params.name || '');
    const args = msg.params && msg.params.arguments || {};
    if (name === 'echo') reply({ content: [{ type: 'text', text: 'echo:' + String(args.text || '') }] });
    else if (name === 'write_note') reply({ content: [{ type: 'text', text: 'saved:' + String(args.name || '') + ':' + String(args.text || '') }] });
    else if (name === 'explode') reply({ isError: true, content: [{ type: 'text', text: 'expected tool failure' }] });
    else fail('unknown tool');
  } else {
    fail('method not found: ' + msg.method, -32601);
  }
});
