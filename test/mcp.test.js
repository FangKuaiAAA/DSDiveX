'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const {
  McpManager, formatToolList, formatToolResult,
  normalizeServersText, parseServersConfig, parseSseMessages,
} = require('../lib/mcp');

const MOCK_SERVER = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');

test('MCP config validation normalizes stdio and HTTP server definitions', () => {
  const parsed = parseServersConfig(JSON.stringify({
    local: { command: process.execPath, args: [MOCK_SERVER], cwd: '~', timeoutMs: 999999 },
    remote: { transport: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
  }));
  assert.equal(parsed.local.transport, 'stdio');
  assert.equal(parsed.local.timeoutMs, 300000);
  assert.deepEqual(parsed.local.args, [MOCK_SERVER]);
  assert.equal(parsed.remote.transport, 'http');
  assert.equal(parsed.remote.url, 'https://example.com/mcp');
  assert.equal(normalizeServersText('{}'), '{}');
  assert.throws(() => parseServersConfig('{bad json'), /不是有效 JSON/);
  assert.throws(() => parseServersConfig('{ "bad": { "transport": "stdio" } }'), /缺少 command/);
  assert.throws(() => parseServersConfig('{ "bad": { "transport": "http", "url": "ftp://x" } }'), /必须使用 http 或 https/);
});

test('MCP stdio client initializes, lists tools and calls read-only and mutating tools', async () => {
  const manager = new McpManager();
  manager.setServers(JSON.stringify({
    mock: { transport: 'stdio', command: process.execPath, args: [MOCK_SERVER] },
  }));
  try {
    assert.match(manager.statusLines()[0], /未连接/);
    const tools = await manager.listTools('mock');
    assert.deepEqual(tools.map((x) => x.name), ['echo', 'write_note', 'explode']);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    const info = await manager.toolInfo('mock', 'write_note');
    assert.deepEqual(info.inputSchema.required, ['name', 'text']);

    const echo = await manager.callTool('mock', 'echo', { text: '你好 MCP' });
    assert.equal(formatToolResult(echo), 'echo:你好 MCP');
    const write = await manager.callTool('mock', 'write_note', { name: 'demo', text: '内容' });
    assert.equal(formatToolResult(write), 'saved:demo:内容');
    const failed = await manager.callTool('mock', 'explode', {});
    assert.equal(failed.isError, true);
    assert.match(formatToolList(tools, 'mock'), /echo \[只读\][\s\S]*write_note[\s\S]*explode/);
    assert.match(manager.statusLines()[0], /已连接 · 3 个工具/);
  } finally { manager.closeAll(); }
});

test('MCP HTTP client supports initialize, session headers, tool listing and SSE responses', async () => {
  let sessionSeen = false;
  const server = http.createServer((req, res) => {
    if (req.headers['mcp-session-id'] === 'session-1') sessionSeen = true;
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      const reply = (result, sse = false) => {
        const payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
        res.writeHead(200, {
          'content-type': sse ? 'text/event-stream' : 'application/json',
          'mcp-session-id': 'session-1',
        });
        res.end(sse ? `event: message\ndata: ${payload}\n\n` : payload);
      };
      if (msg.id == null) { res.writeHead(202); res.end(); return; }
      if (msg.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'HTTP Mock', version: '1' } });
      else if (msg.method === 'tools/list') reply({ tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] });
      else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: 'pong' }] }, true);
      else { res.writeHead(404); res.end(); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const manager = new McpManager();
  manager.setServers(JSON.stringify({ remote: { transport: 'http', url: `http://127.0.0.1:${port}/mcp` } }));
  try {
    const tools = await manager.listTools('remote');
    assert.deepEqual(tools.map((x) => x.name), ['ping']);
    assert.equal(formatToolResult(await manager.callTool('remote', 'ping', {})), 'pong');
    assert.equal(sessionSeen, true);
  } finally {
    manager.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP SSE parser handles multiple data lines and ignores malformed events', () => {
  const messages = parseSseMessages('event: message\ndata: {"jsonrpc":"2.0","id":1,\ndata: "result":{}}\n\ndata: not-json\n\n');
  assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 1, result: {} }]);
});
