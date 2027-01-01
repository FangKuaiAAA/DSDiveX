'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Agent, execRules, winRulesBody, parseMouseAction } = require('../lib/agent');

const MOCK_MCP_SERVER = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');

// Keep the real parser, execution queue and runTool. No Electron, API or native input.
function setup(extra = {}) {
  const calls = [];
  const helper = {
    async key(key) { calls.push(key); return { ok: true }; },
    async typeText(text) { calls.push(text); return { ok: true }; },
    async waitUi() { calls.push('wait_ui'); },
    ...extra,
  };
  const agent = new Agent({ cfg: {}, helper });
  agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: '' });
  agent.gatherContext = async () => '';
  const step = (text) => {
    agent.streamRound = async (rec, payload, { onText }) => {
      onText(text);
      return { aborted: false };
    };
    return agent.executionStep(0, {});
  };
  return { agent, calls, step };
}

test('stop during the first action cancels already queued keys', async () => {
  let rejectInput;
  const { agent, calls, step } = setup({
    typeText() {
      calls.push('started');
      return new Promise((resolve, reject) => {
        rejectInput = reject;
        queueMicrotask(() => agent.stop());
      });
    },
    abortPending() { rejectInput(new Error('helper restarted')); },
  });
  const out = await step('type "draft"\nkey enter\nkey down\n');
  assert.equal(out.aborted, true);
  assert.deepEqual(calls, ['started']);
});

test('ask pauses execution and resumes from a voice response', async () => {
  const { agent, calls, step } = setup();
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const pending = step('ask "是否保存当前文档？"\nkey enter');
  for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(agent.statusObj.state, 'waiting_user');
  assert.deepEqual(calls, []);
  const reply = agent.submitUserInput('允许', { source: 'voice' });
  assert.equal(reply.answered, true);
  const out = await pending;
  assert.equal(out.kind, 'tools');
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['enter']);
  assert.match(out.results[0].result, /用户已允许/);
});

test('denying ask stops the queued batch and marks a terminal safety stop', async () => {
  const { agent, calls, step } = setup();
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const pending = step('ask "是否删除这些文件？"\nkey delete\nkey enter');
  for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  agent.resolveUserRequest({ decision: 'deny', text: '不要删除', source: 'click' });
  const out = await pending;
  assert.deepEqual(calls, []);
  assert.equal(out.results[0].ok, false);
  assert.match(out.terminal, /停止任务/);
  assert.match(out.results[0].result, /后续不会继续查找或执行/);
});

test('Windows save shortcuts pause for approval and a denial prevents the action', async () => {
  const { agent, calls, step } = setup();
  agent.cfg.userSaveLocationAction = 'ask';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const pending = step('hotkey ctrl+s');
  for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(agent.statusObj.state, 'waiting_user');
  assert.deepEqual(calls, []);
  agent.resolveUserRequest({ decision: 'deny', text: '先不要保存', source: 'click' });
  const out = await pending;
  assert.deepEqual(calls, []);
  assert.equal(out.results[0].ok, false);
  assert.match(out.results[0].result, /未执行/);
});

test('an approved save shortcut runs once after explicit user confirmation', async () => {
  const { agent, calls, step } = setup();
  agent.cfg.userSaveLocationAction = 'ask';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const pending = step('hotkey ctrl+shift+s');
  for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  agent.submitUserInput('可以', { source: 'text' });
  const out = await pending;
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['ctrl+shift+s']);
  assert.match(out.results[0].result, /用户已确认/);
});

test('a visible Save control found through UIA is gated before clicking', async () => {
  const { agent, calls, step } = setup({
    async elementAt() { return { ok: true, name: '保存', automation_id: 'saveBtn' }; },
    async click(x, y, button) { calls.push(`click:${x},${y},${button}`); return { ok: true }; },
  });
  agent.cfg.userSaveLocationAction = 'ask';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const pending = step('c 500 500');
  for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(agent.statusObj.state, 'waiting_user');
  assert.deepEqual(calls, []);
  agent.resolveUserRequest({ decision: 'approve', source: 'click' });
  await pending;
  assert.equal(calls.filter((x) => x !== 'wait_ui').length, 1);
  assert.match(calls[0], /^click:/);
});

test('file deletion via Delete key or a UIA delete control requires authorization', async () => {
  const keyCase = setup({
    async quickState() { return { front: { name: '文件资源管理器', bundle: 'explorer' }, windows: [{ focused: true, title: '下载' }] }; },
  });
  keyCase.agent.running = true; keyCase.agent.stopFlag = false; keyCase.agent.runAbort = new AbortController();
  const pendingKey = keyCase.step('key delete');
  for (let i = 0; i < 100 && !keyCase.agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(keyCase.agent.statusObj.state, 'waiting_user');
  keyCase.agent.resolveUserRequest({ decision: 'deny', source: 'click' });
  const keyOut = await pendingKey;
  assert.deepEqual(keyCase.calls, []);
  assert.equal(keyOut.results[0].ok, false);
  assert.match(keyOut.terminal, /不会继续查找、点击或执行删除/);

  const axCase = setup({
    async axinfo(ref) { return { ok: true, name: '删除', automation_id: 'Delete', ref }; },
  });
  axCase.agent.running = true; axCase.agent.stopFlag = false; axCase.agent.runAbort = new AbortController();
  const pendingAx = axCase.step('press e3');
  for (let i = 0; i < 100 && !axCase.agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(axCase.agent.statusObj.state, 'waiting_user');
  axCase.agent.resolveUserRequest({ decision: 'deny', source: 'click' });
  const axOut = await pendingAx;
  assert.deepEqual(axCase.calls, []);
  assert.equal(axOut.results[0].ok, false);
  assert.match(axOut.terminal, /不会继续查找、点击或执行删除/);
});

test('the run loop stops immediately after a terminal user denial and never calls the model again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-terminal-deny-'));
  try {
    const agent = new Agent({ cfg: { apiKey: 'stub', planEnabled: false, maxSteps: 5 }, helper: {}, logDir: dir });
    let executions = 0;
    agent.executionStep = async () => {
      executions++;
      if (executions > 1) throw new Error('model must not run after denial');
      return {
        rec: { step: 1 }, kind: 'tools', tools_path: [], tools_parsed: [], errors: [], stageDone: [], end: null,
        results: [{ type: 'key', raw: 'key delete', ok: false, result: '等待用户决定后未执行', terminal: true, terminalMessage: '已拒绝删除，任务已停止；不会继续查找或执行删除。' }],
        terminal: '已拒绝删除，任务已停止；不会继续查找或执行删除。',
      };
    };
    const result = await agent.run();
    assert.equal(executions, 1);
    assert.equal(result.completed, false);
    assert.match(result.finalMessage, /不会继续查找或执行删除/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('full auto authorization lets protected save shortcuts continue immediately', async () => {
  const { agent, calls, step } = setup();
  agent.cfg.userDecisionAutoAuthorize = true;
  agent.cfg.userSaveLocationAction = 'ask';
  agent.cfg.userSensitiveAction = 'ask';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const out = await step('hotkey ctrl+s');
  assert.equal(agent._pendingUser, null);
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['ctrl+s']);
  assert.equal(out.kind, 'tools');
  assert.equal(agent._pendingLocationReport, null);
});

test('default save does not pause and queues a final location report', async () => {
  const { agent, calls, step } = setup();
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const notices = []; agent.on('notice', (n) => notices.push(n));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-save-location-'));
  const file = path.join(dir, '季度报告.docx');
  fs.writeFileSync(file, 'test');
  try {
  const saved = await step('hotkey ctrl+s');
  assert.equal(agent._pendingUser, null);
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['ctrl+s']);
  assert.ok(agent._pendingLocationReport);
  const reported = await step(`notify "已保存到：${file}"\ndone`);
  assert.equal(reported.end.kind, 'done');
  assert.equal(agent._pendingLocationReport, null);
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /季度报告\.docx/);
  assert.match(agent.withLocationInFinal('任务完成'), /季度报告\.docx/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reported Documents paths are corrected to the real OneDrive Known Folder', () => {
  const agent = new Agent({ cfg: {}, helper: {} });
  const actualDocuments = path.join(os.homedir(), 'OneDrive', 'Documents');
  agent.knownFolders = { documents: actualDocuments };
  const wrong = path.join(os.homedir(), 'Documents', '季度报告.docx');
  const resolved = agent.resolveReportedLocation(`已保存到：${wrong}`);
  assert.equal(resolved.path, path.join(actualDocuments, '季度报告.docx'));
  assert.match(resolved.message, /OneDrive/);
  agent._lastLocationReport = { path: resolved.path, message: resolved.message };
  assert.match(agent.withLocationInFinal('任务完成'), /OneDrive.*季度报告\.docx/);
});

test('location resolution prefers the freshly saved OneDrive copy over an older local file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-onedrive-resolve-'));
  try {
    const localDocs = path.join(root, 'Documents');
    const oneDrive = path.join(root, 'OneDrive');
    const oneDocs = path.join(oneDrive, 'Documents');
    fs.mkdirSync(localDocs, { recursive: true }); fs.mkdirSync(oneDocs, { recursive: true });
    const oldFile = path.join(localDocs, '报告.docx'); const newFile = path.join(oneDocs, '报告.docx');
    fs.writeFileSync(oldFile, 'old'); fs.writeFileSync(newFile, 'new');
    fs.utimesSync(oldFile, new Date(1000), new Date(1000)); fs.utimesSync(newFile, new Date(), new Date());
    const agent = new Agent({ cfg: {}, helper: {} });
    agent.knownFolders = { documents: localDocs, onedrive: oneDrive };
    const guess = path.join(os.homedir(), 'Documents', '报告.docx');
    const resolved = agent.resolveReportedLocation(`已保存到：${guess}`);
    assert.equal(resolved.path, newFile);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('sensitive actions can use notify-only mode without pausing', async () => {
  const { agent, calls, step } = setup();
  agent.cfg.userSensitiveAction = 'notify';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const notices = []; agent.on('notice', (n) => notices.push(n));
  await step('key alt+f4');
  assert.equal(agent._pendingUser, null);
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['alt+f4']);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'action_completed');
  assert.match(notices[0].message, /已完成操作/);
});

test('auto-approved actions emit an output-only yellow notice instead of a system toast request', async () => {
  const { agent, calls } = setup();
  agent.cfg.userSensitiveAction = 'auto';
  agent.running = true; agent.stopFlag = false; agent.currentStep = 1;
  const notices = []; agent.on('notice', (n) => notices.push(n));
  const out = await agent.runTool({ type: 'key', key: 'alt+f4', raw: 'key alt+f4' });
  assert.equal(out.ok, true);
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['alt+f4']);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'auto_approved');
  assert.equal(notices[0].channel, 'output');
  assert.equal(notices[0].tone, 'warning');
  assert.equal(notices[0].title, '自动审批');
  assert.match(notices[0].message, /已自动审批命令：key alt\+f4/);
});

test('manual handling waits for the user to return and then continues without repeating the action', async () => {
  const { agent, calls, step } = setup();
  agent.cfg.userSensitiveAction = 'ask';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const pending = step('key alt+f4');
  for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
  agent.resolveUserRequest({ decision: 'manual', source: 'click' });
  for (let i = 0; i < 100 && (!agent._pendingUser || agent._pendingUser.request.reason !== 'manual_return'); i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(agent._pendingUser.request.reason, 'manual_return');
  assert.deepEqual(calls, []);
  agent.submitUserInput('已完成', { source: 'voice' });
  const out = await pending;
  assert.deepEqual(calls, []);
  assert.match(out.results[0].result, /已自行处理并返回/);
});

test('stage_done milestones persist in later-round context without becoming tools', async () => {
  const { agent, calls, step } = setup();
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const out = await step('stage_done "已整理桌面上的文档"\nkey up');
  assert.deepEqual(out.stageDone, ['已整理桌面上的文档']);
  assert.equal(out.tools[0].type, 'key');
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['up']);
  agent.completedStages.push({ step: 1, text: '已整理桌面上的文档', at: Date.now() });
  const text = agent.buildExecText({ imgW: 1024, imgH: 640, contextText: '', lastResult: '', plan: '' }).dynamicText;
  assert.match(text, /已经完成的阶段任务/);
  assert.match(text, /\[已完成·第1步\] 已整理桌面上的文档/);
  assert.match(text, /历史 part_done 里程碑/);
  assert.match(text, /禁止重新打开、重复操作、撤销/);
  assert.match(text, /除了用户重复要求外，禁止重复执行上面已经完成的这些操作/);
});

test('a hud identical to the done reply is deduplicated so only one answer bubble appears', async () => {
  const { agent, step } = setup();
  const huds = [];
  agent.on('hud', (text) => huds.push(text));
  const out = await step('hud "你好呀"\ndone "你好呀"\n');
  assert.equal(out.end.kind, 'done');
  assert.deepEqual(huds, []);
  assert.equal((out.results || []).length, 0);
});

test('a distinct in-progress hud is still shown before the final reply', async () => {
  const { agent, calls, step } = setup();
  const huds = [];
  agent.on('hud', (text) => huds.push(text));
  const out = await step('hud "正在打开设置"\nkey up\ndone "任务完成"\n');
  assert.deepEqual(huds, ['正在打开设置']);
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), ['up']);
  assert.equal(out.end.kind, 'done');
});

test('multiline type content is accumulated until its closing quote instead of being truncated into a quoted fragment', async () => {
  const waits = [];
  const { agent, calls, step } = setup({
    async waitUi(spec) { waits.push(spec); return { ok: true, status: 'confirmed', source: 'visual', elapsed_ms: 500, changed: true }; },
  });
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const body = '小米公司特点总结\n\n一、高性价比\n二、手机×AIoT 生态链\n三、围绕用户社区的互联网思维\n四、持续技术创新与全球化';
  const out = await step(`type "${body}"\nhotkey ctrl+s\n`);
  assert.equal(out.kind, 'tools');
  assert.deepEqual(calls.filter((x) => x !== 'wait_ui'), [body, 'ctrl+s']);
  assert.equal(out.results[0].ok, true);
  assert.equal(out.results[0].raw.startsWith('type "小米公司特点总结'), true);
  assert.ok(waits[0].min_ms >= 500, 'long document paste and save should wait for Word to finish processing');
});

test('run loop detects repeated batches even when raw model text changes and hard-blocks the loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-repeat-loop-'));
  try {
    let keyCalls = 0;
    const agent = new Agent({
      cfg: { apiKey: 'stub', planEnabled: false, maxSteps: 4, settleMs: 0 },
      helper: { async key() { keyCalls++; return { ok: true }; }, async waitUi() { return { ok: true, status: 'confirmed', source: 'visual', elapsed_ms: 10 }; } },
      logDir: dir,
    });
    agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: 'frame', mime: 'image/png' });
    agent.gatherContext = async () => '';
    let round = 0;
    agent.streamRound = async (rec, payload, { onText }) => {
      round++;
      rec.raw_output = `模型每轮解释都不同 ${round}`;
      onText('key up\n');
      return { aborted: false };
    };
    await agent.run();
    assert.equal(round, 4);
    assert.equal(keyCalls, 1, 'next step cannot repeat the exact previous step action, so the same key is blocked from step 2 on');
    assert.match(agent.history.map((x) => x.text).join('\n'), /已阻止重复操作/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('same long text or select-all/delete input is blocked across adjacent steps before it can loop', async () => {
  const { agent, calls } = setup();
  agent.currentStep = 1;
  const doc = '完整正文第一段\n第二段\n第三段';
  const first = await agent.runTool({ type: 'type', text: doc, raw: 'type "完整正文"' });
  assert.equal(first.ok, true);
  assert.deepEqual(calls, [doc]);
  agent.currentStep = 2;
  const second = await agent.runTool({ type: 'type', text: doc, raw: 'type "完整正文"' });
  assert.equal(second.ok, false);
  assert.equal(second.repeatBlocked, true);
  assert.deepEqual(calls, [doc], 'identical document paste must not run twice within the guard window');
});

test('failed Word clipboard input is surfaced and a different retry is allowed; identical adjacent retry is blocked', async () => {
  const { agent, calls } = setup({
    async typeText() { calls.push('type_attempt'); return { ok: false, error: 'clipboard_failed' }; },
  });
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  agent.currentStep = 1;
  const first = await agent.runTool({ type: 'type', text: '第一版完整总结正文', raw: 'type "第一版完整总结"' });
  assert.equal(first.ok, false);
  assert.match(first.result, /clipboard_failed/);
  assert.match(first.result, /正文编辑区已激活/);
  agent.currentStep = 2;
  const second = await agent.runTool({ type: 'type', text: '第二版措辞不同的总结正文', raw: 'type "第二版总结"' });
  assert.equal(second.ok, false);
  assert.notEqual(second.repeatBlocked, true);
  agent.currentStep = 3;
  const third = await agent.runTool({ type: 'type', text: '第二版措辞不同的总结正文', raw: 'type "第二版总结"' });
  assert.equal(third.ok, false);
  assert.equal(third.repeatBlocked, true);
  assert.match(third.result, /下一步操作不能与上一步相同/);
  assert.deepEqual(calls, ['type_attempt', 'type_attempt'], 'changed retry allowed, identical action on the very next step blocked');
});

test('MCP DSL lists servers/tools, distinguishes read-only tools and executes tool calls', async () => {
  const { agent } = setup();
  const servers = agent.parseToolLine('mcp servers', {});
  const tools = agent.parseToolLine('mcp tools mock', {});
  const call = agent.parseToolLine(`mcp call mock echo '{"text":"你好 MCP"}'`, {});
  assert.equal(servers.tool.action, 'servers');
  assert.equal(tools.tool.action, 'tools');
  assert.deepEqual(call.tool.arguments, { text: '你好 MCP' });
  assert.equal(agent.parseToolLine('mcp call mock echo {bad}', {}).error, 'mcp_json_invalid');

  agent.updateConfig({ mcpServers: JSON.stringify({ mock: { transport: 'stdio', command: process.execPath, args: [MOCK_MCP_SERVER] } }) });
  try {
    const safe = await agent.confirmationForTool({ type: 'mcp', action: 'call', server: 'mock', tool: 'echo', arguments: { text: 'x' } });
    const mutating = await agent.confirmationForTool({ type: 'mcp', action: 'call', server: 'mock', tool: 'write_note', arguments: { name: 'a', text: 'b' } });
    assert.equal(safe, null);
    assert.equal(mutating.category, 'sensitive');
    assert.equal(mutating.reason, 'mcp_tool_call');

    agent.currentStep = 1;
    const listed = await agent.runTool(tools.tool);
    assert.equal(listed.ok, true);
    assert.match(listed.result, /echo \[只读\][\s\S]*write_note/);
    const called = await agent.runTool(call.tool);
    assert.equal(called.ok, true);
    assert.equal(called.result, 'echo:你好 MCP');
  } finally { agent.closeMcp(); }
});

test('failed open drops dependent input and stale completion, next round can recover', async () => {
  const { calls, step } = setup({
    async openApp() { return { ok: false, error: 'app_not_found' }; },
  });
  const out = await step('open Missing\ntype "draft"\nkey enter\nmaybe_done\ndone');
  assert.deepEqual(calls, ['wait_ui']);
  assert.deepEqual(out.rec.tools_parsed, ['open Missing']);
  assert.equal(out.results[0].ok, false);
  assert.equal(out.end, null);
  assert.equal(out.maybe, false);
  await step('key up');
  assert.deepEqual(calls, ['wait_ui', 'up', 'wait_ui']);
});

test('helper rejection stops the batch and retains the error', async () => {
  const { calls, step } = setup({
    async click() { throw new Error('helper timeout'); },
  });
  const out = await step('c 100 100\nkey enter');
  assert.deepEqual(calls, []);
  assert.match(out.results[0].result, /helper timeout/);
});

test('an unconfirmed foreground app must not receive blind follow-up input', async () => {
  const { calls, step } = setup({
    async openApp() { return { ok: true, activated: false }; },
  });
  await step('open Editor\ntype "draft"');
  assert.deepEqual(calls, ['wait_ui']);
});

test('stop between the two window operations skips the second tile', async () => {
  const { agent, calls, step } = setup({
    async win({ app }) { calls.push(app); queueMicrotask(() => agent.stop()); return { ok: true }; },
  });
  await step('win arrange A B');
  assert.deepEqual(calls, ['A']);
});

test('a negative click reply never counts as a successful click', async () => {
  const { calls, step } = setup({
    async click() { return { ok: false, error: 'denied' }; },
  });
  const out = await step('c 100 100\nkey enter');
  assert.deepEqual(calls, ['wait_ui']);
  assert.match(out.results[0].result, /denied/);
});

test('a broken stream cannot execute its unterminated final command', async () => {
  const { agent, calls } = setup();
  agent.streamRound = async (rec, payload, { onText }) => {
    onText('key up\nkey down');
    return { streamError: 'connection lost' };
  };
  await agent.executionStep(0, {});
  assert.deepEqual(calls, ['up', 'wait_ui']);
});

test('success preserves order, the five-action cap and one UI wait', async () => {
  const { calls, step } = setup();
  const out = await step('key up\nkey down\nkey left\nkey right\nkey enter\nkey up\ndone');
  assert.deepEqual(calls, ['up', 'down', 'left', 'right', 'enter', 'wait_ui']);
  assert.equal(out.end.kind, 'done');
});

test('virtual machine context stays guest-only and hides host app controls', async () => {
  const helper = {
    async sysinfo() {
      return {
        ok: true,
        vm_console: true,
        front: { name: 'VMware Workstation', bundle: 'vmware', pid: 7 },
        installed: [{ name: 'Excel' }],
        running: [{ name: 'VMware Workstation', bundle: 'vmware', pid: 7, active: true }],
        windows: [{ id: 9, app: 'VMware Workstation', title: 'Windows 10 x64', focused: true }],
      };
    },
    async axtree() { throw new Error('host shell AX must not be queried in VM mode'); },
  };
  const agent = new Agent({ cfg: {}, helper });
  const text = await agent.gatherContext();
  assert.match(text, /【虚拟机模式】/);
  assert.match(text, /不要激活宿主机上同名的 Excel\/Word 等程序/);
  assert.match(text, /guest 内部控件树不可用/);
  assert.doesNotMatch(text, /已安装App列表/);
  assert.doesNotMatch(text, /焦点窗口控件树\(/);
});

test('dynamic execution text includes today date and current time without polluting static prefix', () => {
  const { agent } = setup();
  const out = agent.buildExecText({ imgW: 1024, imgH: 640, contextText: '', lastResult: '无', plan: '' });
  assert.match(out.dynamicText, /当前日期与时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}（星期[日一二三四五六]）/);
  assert.doesNotMatch(out.staticText, /当前日期与时间/);
});

test('part_done DSL marks partial stage completion and does not reject or truncate descriptions longer than 15 chars', async () => {
  const { agent, step } = setup();
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const shortOut = await step('part_done "已打开设置页"\nkey up');
  assert.deepEqual(shortOut.stageDone, ['已打开设置页']);
  assert.equal(shortOut.tools[0].type, 'key');
  const longText = '已完成桌面所有文件整理并归档完毕';
  assert.ok(Array.from(longText).length > 15);
  const longOut = await step(`part_done "${longText}"`);
  assert.deepEqual(longOut.stageDone, [longText]);
  assert.equal(longOut.stageDone[0], longText, 'over-15-char description must not be truncated or rejected');
  assert.match(agent.buildExecText({ imgW: 1024, imgH: 640, contextText: '', lastResult: '', plan: '' }).staticText, /part_done "描述"，用 15 字符以内/);
});

test('open app auto-enters may_wait with default 2-round expiry and actions expire it immediately', async () => {
  const calls = [];
  const queue = [];
  const helper = {
    async key(k) { calls.push(k); return { ok: true }; },
    async waitUi() { return { ok: true, status: 'confirmed', source: 'visual', elapsed_ms: 10 }; },
    async openApp(name) { calls.push('open:' + name); return { ok: true, name, pid: 42, activated: true, elapsed_ms: 10 }; },
  };
  const agent = new Agent({ cfg: {}, helper });
  agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: 'shot' });
  agent.gatherContext = async () => '';
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  let stepNo = 0;
  const run = async () => {
    const text = queue.shift() ?? '';
    agent.streamRound = async (rec, payload, { onText }) => { onText(text); return { aborted: false }; };
    agent.currentStep = stepNo + 1;
    return agent.executionStep(stepNo++, {});
  };

  // 1) open app → automatically treated as may_wait without model emitting it
  queue.push('open Safari');
  const openStep = await run();
  assert.equal(openStep.tools[0].type, 'open');
  assert.equal(openStep.rec.may_wait_out, false, 'model did not explicitly output may_wait');
  assert.equal(openStep.rec.may_wait_auto, true);
  assert.equal(openStep.rec.may_wait_ttl, 2);

  // 2) pure waits consume the default 2-round TTL and expire normally
  queue.push('', '', '');
  const wait1 = await run();
  assert.equal(wait1.rec.may_wait_prev, true);
  assert.equal(wait1.rec.may_wait_ttl, 1);
  const wait2 = await run();
  assert.equal(wait2.rec.may_wait_prev, true);
  assert.equal(wait2.rec.may_wait_ttl, 0);
  const wait3 = await run();
  assert.equal(wait3.rec.may_wait_prev, false);
  assert.equal(wait3.rec.may_wait_ttl, 0);

  // 3) auto wait after open app still expires immediately when model outputs an action
  agent.maybeWaitTtl = 0;
  queue.push('open Safari');
  const openAgain = await run();
  assert.equal(openAgain.rec.may_wait_ttl, 2);
  queue.push('key up');
  const acted = await run();
  assert.equal(acted.rec.may_wait_ttl, 0);
  const after = await run();
  assert.equal(after.rec.may_wait_prev, false);
});

test('prompt rules are synced and screen-change monitoring is removed from helpers', () => {
  const macRules = execRules(1024, 640, 100);
  const winRules = winRulesBody('0.1s');
  for (const rules of [macRules, winRules]) {
    assert.match(rules, /part_done "描述"/);
    assert.match(rules, /15 字符以内/);
    assert.match(rules, /先认真对比当前截图与上一步截图/);
    assert.match(rules, /【完成证据必须独立于输入动作】/);
    assert.match(rules, /而不是输入框里仍显示着刚刚键入的文本/);
    assert.match(rules, /新建文稿/);
    assert.match(rules, /新开游戏/);
    assert.match(rules, /新开对话/);
    assert.match(rules, /访问网址/);
    assert.match(rules, /新增邮件/);
    assert.match(rules, /在文稿中写入新内容/);
    assert.match(rules, /除了用户重复要求外，禁止重复这些操作/);
    assert.match(rules, /【完成结果逐项核验】/);
    assert.match(rules, /把用户目标的每个必需条件拆成清单/);
    assert.match(rules, /搜索结果出现在结果区/);
    assert.match(rules, /不能把输入框里残留的待发送文字/);
    assert.match(rules, /未完成的加载\/进度条/);
    assert.match(rules, /所有必需条件都有独立、可见的结果证据时立即输出 done/);
    assert.match(rules, /【置灰先补前置】/);
    assert.match(rules, /等待前置条件满足/);
    assert.match(rules, /不要干等它自己变亮/);
    assert.match(rules, /【先确认选中与焦点】/);
    assert.match(rules, /先确认目标项已高亮选中/);
    assert.match(rules, /【历史记录仅作摘要】/);
    assert.match(rules, /不要因为显示截断而重复输入或重发/);
    assert.match(rules, /【子目标停损】/);
    assert.match(rules, /连续 3 轮没有可见推进/);
    assert.match(rules, /【保存前核对】/);
    assert.match(rules, /保存位置；②文件名（含扩展名）；③文件格式/);
    assert.match(rules, /不要反复 esc 取消重开或连续保存/);
    assert.match(rules, /输入框或输入面板输入内容后必须有确认动作/);
    assert.match(rules, /若有专用的输入面板/);
    assert.match(rules, /必须确保输入面板得到确认后消失/);
    assert.match(rules, /否则视为输入尚未完成/);
    assert.match(rules, /不能判断任务已完成，也不能直接输出 done/);
    assert.match(rules, /【不可操作先排查】/);
    assert.match(rules, /先认真排查它为什么不能操作/);
    assert.match(rules, /是有前提条件/);
    assert.match(rules, /还是操作顺序不对/);
    assert.match(rules, /还是它本来就不可点击/);
    assert.match(rules, /不要执行任何重试操作/);
    assert.match(rules, /使用 (?:AX|UIA) 控件操作/);
    assert.match(rules, /同样必须确认截图中输入面板已经消失/);
    assert.match(rules, /若用户指令包含数据（如任务时间、参数数值、需要填入的信息）/);
    assert.match(rules, /专用填入入口并使用该入口填入对应值/);
    assert.match(rules, /不要把这些数据值填入标题输入框/);
  }
  const agentSrc = fs.readFileSync(path.join(__dirname, '../lib/agent.js'), 'utf8');
  const swift = fs.readFileSync(path.join(__dirname, '../native/helper.swift'), 'utf8');
  const py = fs.readFileSync(path.join(__dirname, '../native/win/helper.py'), 'utf8');
  assert.match(agentSrc, /maybeWaitTtl = Math\.max\(this\.maybeWaitTtl \|\| 0, 2\)/);
  assert.doesNotMatch(agentSrc, /visualSigDiffRatio|visual_sig/);
  assert.doesNotMatch(swift, /visualSignature|visual_sig/);
  assert.doesNotMatch(py, /_visual_sig|visual_sig/);
});

test('repeating may_wait markers or literal 空行 is not treated as a repeated operation or format error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-wait-marker-'));
  try {
    let rounds = 0;
    const agent = new Agent({
      cfg: { apiKey: 'stub', planEnabled: false, maxSteps: 3, settleMs: 0 },
      helper: { async waitUi() { return { ok: true, status: 'confirmed', source: 'visual', elapsed_ms: 10 }; } },
      logDir: dir,
    });
    agent.captureScreen = async () => ({ desktopDim: [1024, 640], desktopB64: 'frame', mime: 'image/png' });
    agent.gatherContext = async () => '';
    agent.streamRound = async (rec, payload, { onText }) => {
      rounds++;
      onText('\n\nmay_wait');
      return { aborted: false };
    };
    await agent.run();
    assert.equal(rounds, 3);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.json'))), 'utf8'));
    for (const st of saved.steps) {
      assert.equal(st.repeat_count, 1, 'may_wait marker must not be compared as an operation');
      assert.equal(st.warning_after, '');
      assert.doesNotMatch(st.last_result || '', /本轮行动失败/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const { agent, step } = setup();
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const blank = await step('\n\n空行');
  assert.equal(blank.kind, 'tools');
  assert.equal((blank.tools || []).length, 0);
  assert.deepEqual(blank.errors || [], []);
  assert.notEqual(blank.kind, 'error');
});

test('new user messages add the screen-change focus prompt for exactly one following model step', async () => {
  const { agent, step } = setup();
  agent._pushUser('打开设置', 'text', 'goal');
  const first = await step('');
  assert.match(first.rec.request_text, /【用户发来新消息】重点关注屏幕上的内容变化，用户可能执行了新的操作。/);
  const second = await step('');
  assert.doesNotMatch(second.rec.request_text, /重点关注屏幕上的内容变化/);
  agent._pushUser('先看看日历', 'voice', 'interjection');
  const third = await step('');
  assert.match(third.rec.request_text, /【用户发来新消息】重点关注屏幕上的内容变化，用户可能执行了新的操作。/);
  const fourth = await step('');
  assert.doesNotMatch(fourth.rec.request_text, /重点关注屏幕上的内容变化/);
  const other = setup();
  other.agent._pushUser('配置目标', 'config', 'goal');
  const cfgStep = await other.step('');
  assert.doesNotMatch(cfgStep.rec.request_text, /重点关注屏幕上的内容变化/);
});

test('maybe_done reminder requires item-by-item completion evidence in the next round', () => {
  const { agent } = setup();
  const out = agent.buildExecText({ imgW: 1024, imgH: 640, contextText: '', lastResult: '', plan: '', maybeDone: true });
  assert.match(out.dynamicText, /必须按【完成结果逐项核验】检查/);
  assert.match(out.dynamicText, /只有当前截图\/实时变化中存在独立于刚才输入动作的结果证据/);
  assert.match(out.dynamicText, /禁止只凭输入框内容或操作回执判完成/);
});

test('scroll amplitude is capped at 5 lines in parser and both platform helpers', () => {
  const geo = { deskW: 1000, deskH: 1000 };
  for (const line of ['s 500 500 down 10', 's 500 500 up 9', 's 500 500 down']) {
    const a = parseMouseAction(line, geo).action;
    assert.ok(a.count >= 1 && a.count <= 3, `count must be capped: ${line} -> ${a.count}`);
  }
  assert.equal(parseMouseAction('s 500 500 down 9', geo).action.count, 3);
  assert.equal(parseMouseAction('s 500 500 down 3', geo).action.count, 3);
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const macRules = execRules(1024, 640, 100);
  const winRules = winRulesBody('0.1s');
  assert.match(macRules, /单次最多 5 行/);
  assert.match(winRules, /单次最多 5 行/);
  const swift = read('native/helper.swift');
  assert.match(swift, /let count = min\(3, max\(1, Int\(num\(obj, "count", 3\)\)\)\)/);
  assert.match(swift, /let pxPer = min\(32\.0, max\(1\.0, num\(obj, "px_per_notch", 32\)\)\)/);
  const py = read('native/win/helper.py');
  assert.match(py, /禁止超过 5 行的滑动/);
  assert.match(py, /n = min\(1, n\)/);
});

test('history display marks success/failure and summarizes long typed input without implying truncation', () => {
  const { agent } = setup();
  const longText = '很长的一段输入内容'.repeat(12);
  const okLine = agent.formatHistoryOp(8, { type: 'type', raw: 'type "很长的一段输入内容…"', text: longText, ok: true, result: '已键盘输入「很长的一段输入内容」' });
  assert.match(okLine, /^第8步 \[成功\] type "/);
  assert.match(okLine, /仅摘要，实际已完整输入/);
  assert.ok(okLine.includes(`共${Array.from(longText).length}字`));
  const shortLine = agent.formatHistoryOp(2, { type: 'type', raw: 'type "短文本"', text: '短文本', ok: true, result: '已键盘输入「短文本」' });
  assert.match(shortLine, /^第2步 \[成功\] type "短文本" → 已键盘输入「短文本」$/);
  const failLine = agent.formatHistoryOp(3, { type: 'key', raw: 'key enter', ok: false, result: '按键失败（?）' });
  assert.match(failLine, /^第3步 \[失败\] key enter → 按键失败/);
  const dyn = agent.buildExecText({ imgW: 1024, imgH: 640, contextText: '', lastResult: '', plan: '' }).dynamicText;
  assert.match(dyn, /格式：第X步 \[成功\/失败\] 命令 → 结果；较长的输入文字仅显示摘要并标注总字数，实际已按完整内容执行/);
  assert.match(dyn, /\[阶段完成·part_done\] 表示该阶段已确认完成/);
});

