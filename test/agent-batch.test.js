'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Agent } = require('../lib/agent');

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
  assert.match(text, /已整理桌面上的文档/);
  assert.match(text, /禁止重新打开、重复操作、撤销/);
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

test('browser navigation waits for the page and blocks immediate query retries while loading', async () => {
  const waits = [];
  const { agent, calls, step } = setup({
    async openApp() { calls.push('open_edge'); return { ok: true, activated: true, was_running: false, name: 'Microsoft Edge', pid: 1, window: { id: 2 }, elapsed_ms: 100 }; },
    async waitUi(spec) { waits.push(spec); return { ok: true, status: 'animating', source: 'visual', elapsed_ms: spec.min_ms, changed: true }; },
  });
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  const query = '小米公司 特点 商业模式 生态链';
  const first = await step(`open Microsoft Edge\nhotkey ctrl+l\ntype "${query}"\nkey enter\n`);
  assert.equal(first.kind, 'tools');
  assert.ok(waits[0] && waits[0].min_ms >= 1200);
  assert.ok(agent._navigationLockUntil > Date.now());
  const executed = calls.slice();
  const retry = await step(`hotkey ctrl+l\ntype "${query}"\nkey enter\n`);
  assert.equal(retry.results[0].navigationBlocked, true);
  assert.match(retry.results[0].result, /网页仍在加载/);
  assert.deepEqual(calls, executed, 'retry must not press ctrl+l, retype, or submit again');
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
    assert.equal(keyCalls, 2, 'same action may only execute once before the loop guard blocks it in subsequent rounds');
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

test('failed Word clipboard input is surfaced and similar retries are stopped instead of looping', async () => {
  const { agent, calls } = setup({
    async typeText() { calls.push('type_attempt'); return { ok: false, error: 'clipboard_failed' }; },
  });
  agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController();
  agent.currentStep = 1;
  const first = await agent.runTool({ type: 'type', text: '第一版完整总结正文', raw: 'type "第一版完整总结"' });
  assert.equal(first.ok, false);
  assert.match(first.result, /clipboard_failed/);
  assert.match(first.result, /新建文档改用 docx/);
  agent.currentStep = 2;
  const second = await agent.runTool({ type: 'type', text: '第二版措辞不同的总结正文', raw: 'type "第二版总结"' });
  assert.equal(second.ok, false);
  assert.equal(second.repeatBlocked, true);
  assert.match(second.result, /docx 工具直接生成/);
  assert.deepEqual(calls, ['type_attempt'], 'similar large paste must not be retried after focus/paste failure');
});

test('docx tool creates a complete Word document directly in the real Documents folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-docx-'));
  try {
    const { agent } = setup();
    agent.knownFolders.documents = dir;
    agent.running = true; agent.stopFlag = false; agent.currentStep = 1;
    const notices = []; agent.on('notice', (n) => notices.push(n));
    const artifacts = []; agent.on('artifact', (a) => artifacts.push(a));
    const parsed = agent.parseToolLine(
      'docx "小米公司特点总结.docx" "小米公司特点总结\n\n一、公司概况\n小米公司成立于2010年。\n\n二、核心特点\n高性价比与手机×AIoT生态链。"',
      {},
    );
    assert.equal(parsed.kind, 'tool');
    assert.equal(parsed.tool.type, 'docx');
    const out = await agent.runTool(parsed.tool);
    assert.equal(out.ok, true);
    const target = agent._lastLocationReport.path;
    assert.equal(path.dirname(target), dir);
    assert.equal(path.basename(target), '小米公司特点总结.docx');
    const buf = fs.readFileSync(target);
    assert.equal(buf.subarray(0, 2).toString(), 'PK');
    assert.ok(buf.includes(Buffer.from('word/document.xml')));
    assert.ok(buf.includes(Buffer.from('小米公司特点总结')));
    assert.ok(buf.includes(Buffer.from('手机×AIoT生态链')));
    assert.equal(agent._pendingLocationReport, null);
    assert.match(agent.withLocationInFinal('任务完成'), /小米公司特点总结\.docx/);
    assert.equal(notices.length, 1);
    assert.match(notices[0].message, /已保存到/);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].path, target);
    assert.equal(artifacts[0].kind, 'docx');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CLI and npm DSL tools parse commands, switch cwd and classify mutating work for authorization', async () => {
  const { agent, calls } = setup();
  const npm = agent.parseToolLine('npm install lodash', {});
  assert.equal(npm.kind, 'tool');
  assert.equal(npm.tool.type, 'cli');
  assert.equal(npm.tool.command, 'npm install lodash');
  const shell = agent.parseToolLine('cli "Get-ChildItem -Force"', {});
  assert.equal(shell.tool.command, 'Get-ChildItem -Force');
  const cd = agent.parseToolLine('cd "~/project"', {});
  assert.equal(cd.tool.action, 'cwd');
  assert.equal(cd.tool.path.startsWith('~'), false);

  const safe = await agent.confirmationForTool({ type: 'cli', action: 'run', command: 'npm --version' });
  const mutate = await agent.confirmationForTool({ type: 'cli', action: 'run', command: 'npm install lodash' });
  const destroy = await agent.confirmationForTool({ type: 'cli', action: 'run', command: 'Remove-Item foo.txt' });
  assert.equal(safe, null);
  assert.equal(mutate.category, 'sensitive');
  assert.equal(mutate.reason, 'mutating_cli_command');
  assert.equal(destroy.reason, 'destructive_cli_command');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-cli-agent-'));
  try {
    agent.currentStep = 1;
    const changed = await agent.runTool({ type: 'cli', action: 'cwd', path: dir, raw: `cd "${dir}"` });
    assert.equal(changed.ok, true);
    assert.equal(agent._cliCwd, dir);
    const located = await agent.runTool({ type: 'cli', action: 'run', command: 'Get-Location', raw: 'cli "Get-Location"' });
    assert.equal(located.ok, true);
    assert.match(located.result.toLowerCase(), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').toLowerCase()));
    assert.deepEqual(calls, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('denying a destructive CLI command prevents the process from running and keeps the file intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-cli-deny-'));
  const file = path.join(dir, 'keep.txt');
  fs.writeFileSync(file, 'safe');
  try {
    const { agent } = setup();
    agent.cfg.userSensitiveAction = 'ask';
    agent.running = true; agent.stopFlag = false; agent.runAbort = new AbortController(); agent.currentStep = 2;
    const pending = agent.runTool({ type: 'cli', action: 'run', command: `Remove-Item -LiteralPath "${file}"`, raw: 'cli "Remove-Item keep.txt"' });
    for (let i = 0; i < 100 && !agent._pendingUser; i++) await new Promise((r) => setTimeout(r, 2));
    assert.equal(agent.statusObj.state, 'waiting_user');
    agent.resolveUserRequest({ decision: 'deny', source: 'click' });
    const out = await pending;
    assert.equal(out.ok, false);
    assert.equal(out.terminal, true);
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'safe');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
