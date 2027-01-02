'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadAgentMemory, formatAgentMemory } = require('../lib/agentMemory');
const { buildTrayMenuModel, buildTrayMenuTemplate } = require('../lib/trayMenu');
const { PROJECT_URL, buildAppMenuTemplate } = require('../lib/appMenu');
const { UtteranceAssembler, joinTranscriptParts } = require('../lib/voiceStream');
const { Agent, DEFAULT_TASK_PROMPT } = require('../lib/agent');
const { voiceControlIntent } = require('../lib/voiceCommands');

test('long-term memory persists and teaches DSDiveX not to use its own input as address bar', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-memory-'));
  try {
    const first = loadAgentMemory(dir);
    assert.ok(fs.existsSync(first.file));
    assert.match(fs.readFileSync(first.file, 'utf8'), /不是浏览器、地址栏或用户要操作的目标应用/);
    const text = formatAgentMemory(first);
    assert.match(text, /绝不是浏览器地址栏/);
    assert.match(text, /不要.*DSDiveX 输入框/);
    fs.writeFileSync(first.file, JSON.stringify({ version: 1, builtinVersion: 1, notes: ['用户偏好：浏览器只用 Edge。'] }));
    const second = loadAgentMemory(dir);
    assert.match(formatAgentMemory(second), /用户偏好：浏览器只用 Edge/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent context includes the persistent self-identity memory', async () => {
  const helper = {
    async sysinfo() { return { ok: true, front: { name: 'Explorer', bundle: 'explorer' }, installed: [], running: [], windows: [] }; },
    async axtree() { return { ok: true, app: 'Explorer', lines: ['e1 Pane'] }; },
  };
  const agent = new Agent({ cfg: {}, helper, longTermMemory: 'DSDiveX 自己的输入框不是浏览器地址栏。' });
  const context = await agent.gatherContext();
  assert.match(context, /【长期记忆（跨任务保留，必须遵守）】/);
  assert.match(context, /不是浏览器地址栏/);
});

test('tray menu shows 监听 checkbox only when voice is configured and toggles it', () => {
  const toggles = [];
  const shown = buildTrayMenuTemplate({
    serviceOn: true, voiceConfigured: true, listenEnabled: true, onToggleListen: (v) => toggles.push(v),
  });
  const item = shown.find((x) => x.label === '监听');
  assert.ok(item);
  assert.equal(item.type, 'checkbox');
  assert.equal(item.checked, true);
  const stoppedModel = buildTrayMenuModel({ serviceOn: false, voiceConfigured: true, listenEnabled: false });
  const stoppedItem = stoppedModel.items.find((x) => x.id === 'listen');
  assert.equal(stoppedItem.checked, true);
  assert.equal(stoppedItem.disabled, true);
  item.click({ checked: false });
  assert.deepEqual(toggles, [false]);

  const hidden = buildTrayMenuTemplate({ voiceConfigured: false, listenEnabled: true });
  assert.equal(hidden.some((x) => x.label === '监听'), false);

  const unchecked = buildTrayMenuTemplate({
    serviceOn: true, voiceConfigured: true, listenEnabled: false, onToggleListen: (v) => toggles.push(v),
  });
  const offItem = unchecked.find((x) => x.label === '监听');
  assert.ok(offItem);
  assert.equal(offItem.checked, false);
  offItem.click({ checked: true });
  assert.deepEqual(toggles, [false, true]);

  const disabled = buildTrayMenuTemplate({
    serviceOn: false, voiceConfigured: true, listenEnabled: false, onToggleListen: (v) => toggles.push(v),
  });
  const disabledItem = disabled.find((x) => x.label === '监听');
  assert.ok(disabledItem);
  assert.equal(disabledItem.checked, true);
  assert.equal(disabledItem.enabled, false);
  disabledItem.click({ checked: false });
  assert.deepEqual(toggles, [false, true]);
});

test('tray menu disables and unchecks 监听 when voice is unavailable', () => {
  const toggles = [];
  const opts = {
    serviceOn: true, voiceConfigured: true, voiceUnavailable: true, listenEnabled: true,
    onToggleListen: (v) => toggles.push(v),
  };
  const modelItem = buildTrayMenuModel(opts).items.find((x) => x.id === 'listen');
  assert.ok(modelItem);
  assert.equal(modelItem.checked, false);
  assert.equal(modelItem.disabled, true);
  const templateItem = buildTrayMenuTemplate(opts).find((x) => x.label === '监听');
  assert.ok(templateItem);
  assert.equal(templateItem.checked, false);
  assert.equal(templateItem.enabled, false);
  templateItem.click({ checked: true });
  assert.deepEqual(toggles, []);
});

test('voice control commands stop and resume listening without becoming agent tasks', () => {
  for (const text of ['停止监听', '停止监听。', '请关闭监听功能', '不要监听', '停止 DSDiveX 的监听']) {
    assert.equal(voiceControlIntent(text), 'stop', text);
  }
  assert.equal(voiceControlIntent('继续监听'), 'start');
  assert.equal(voiceControlIntent('打开文件后停止监听'), '');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const settings = fs.readFileSync(path.join(__dirname, '../src/settings.html'), 'utf8');
  assert.match(main, /if \(voiceControlIntent\(t\)\)[\s\S]*?handleVoiceControlCommand\(t\)[\s\S]*?return;[\s\S]*?agent\.submitUserInput/);
  assert.match(main, /if \(intent === 'stop'\)[\s\S]*?setVoiceListening\(false\)/);
  assert.doesNotMatch(main, /annotation\.hud\('监听已关闭'\)/);
  assert.match(settings, /vc\.classList\.add\('warn'\); vct\.textContent = '监听已关闭'/);
  assert.match(settings, /label = '待机（监听已关闭）'/);
  const indicator = fs.readFileSync(path.join(__dirname, '../src/indicator.html'), 'utf8');
  assert.match(indicator, /\.dot\.listening-off\s*\{[^}]*var\(--orange\)/);
  assert.match(indicator, /const listeningOff = vs === 'off'[\s\S]*?监听已关闭/);
  assert.match(indicator, /else if \(listeningOff\) label = '待机（监听已关闭）'/);
});

test('custom tray menu renders the listening checkbox on the right with a blue cutout check', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/tray-menu.html'), 'utf8');
  const model = buildTrayMenuModel({ serviceOn: true, voiceConfigured: true, listenEnabled: true });
  const item = model.items.find((x) => x.id === 'listen');
  assert.ok(item);
  assert.equal(item.type, 'checkbox');
  assert.equal(item.checked, true);
  assert.ok(model.height >= 195 && model.height <= 205);
  assert.equal(model.width, 192);
  assert.match(html, /\.item\s*\{[\s\S]*justify-content:\s*space-between/);
  assert.match(html, /\.item\s*\{[\s\S]*height:\s*32px/);
  assert.match(html, /\.box\s*\{[\s\S]*border-radius:\s*5px/);
  assert.match(html, /--accent:\s*#0a84ff/);
  assert.match(html, /\.menu\s*\{[\s\S]*background:\s*#171b24/);
  assert.doesNotMatch(html, /\.menu\s*\{[^}]*box-shadow/);
  assert.doesNotMatch(html, /\.menu\s*\{[^}]*animation/);
  assert.doesNotMatch(html, /backdrop-filter/);
  assert.match(html, /<mask id="cutout-check">[\s\S]*stroke="black"/);
  assert.match(html, /fill="currentColor" mask="url\(#cutout-check\)"/);
  assert.match(html, /\.item:disabled\s*\{[^}]*cursor:\s*default/);
  assert.match(html, /\.item:disabled \.box\.on\s*\{[^}]*color:\s*#8e8e93/);
  assert.match(html, /button\.disabled = item\.disabled === true/);
  const rendered = [...html.matchAll(/button\.appendChild\(/g)].length >= 2;
  assert.equal(rendered, true);
});

test('unchecking listening only stops voice and keeps the DSDiveX service running', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const fn = main.match(/async function setVoiceListening\(enabled\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fn);
  assert.match(fn[0], /voice\.setListening\(true\)/);
  assert.match(fn[0], /voice\.setListening\(false\)/);
  assert.match(fn[0], /监听已关闭（语音模型保持加载）/);
  assert.doesNotMatch(fn[0], /stopService\(|startService\(/);
  const action = main.match(/ipcMain\.on\('tray:action'[\s\S]*?\n  \}\);/);
  assert.ok(action);
  assert.match(action[0], /if \(action === 'listen'\)[\s\S]*?return;[\s\S]*?hideTrayMenu\(\)/);
});

test('starting the service always enables microphone listening by default', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const fn = main.match(/async function startService\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fn);
  assert.match(fn[0], /serviceOn = true;[\s\S]*?if \(cfg\.listenEnabled === false\) saveCfg\(\{ listenEnabled: true \}\);[\s\S]*?startVoice\(muteMs\)/);
});

test('internal default task prompt never leaks into the GUI interjection stream', async () => {
  const agent = new Agent({
    cfg: { taskPrompt: DEFAULT_TASK_PROMPT, apiKey: '', mock: false },
    helper: {},
  });
  const shown = [];
  agent.on('interjection', (i) => shown.push(i));
  await agent.run();
  assert.equal(agent.userMessages[0].text, DEFAULT_TASK_PROMPT);
  assert.equal(agent.userMessages[0].source, 'config');
  assert.deepEqual(shown, []);

  agent.addInterjection('请先确认文件名');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].kind, 'interjection');
});

test('tray availability is independent of the checked listening state and GUI prompt is sanitized', () => {
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const settings = fs.readFileSync(path.join(__dirname, '../src/settings.html'), 'utf8');
  assert.match(main, /taskPrompt:\s*'',\s*\/\/ 内部默认目标只在运行时兜底/);
  assert.match(main, /function normTaskPrompt\([\s\S]*?DEFAULT_TASK_PROMPT[\s\S]*?return '';/);
  assert.match(main, /function voiceConfigured\(\)\s*\{[\s\S]*?return normAsrProvider\(cfg\.asrProvider\) !== 'none' && !process\.env\.DSD_NO_VOICE && !bridge;[\s\S]*?\}/);
  assert.doesNotMatch(main, /function voiceConfigured\(\)\s*\{[^}]*listenEnabled/);
  const voiceFn = main.match(/function voiceConfigured\(\)\s*\{[\s\S]*?\n\}/)[0];
  assert.doesNotMatch(voiceFn, /qwen3|deepseek/i);
  assert.match(settings, /i\.kind && i\.kind !== 'interjection'/);
  const reveal = main.match(/function revealTrayMenu\(bounds\)\s*\{[\s\S]*?\n\}/);
  assert.ok(reveal);
  assert.doesNotMatch(reveal[0], /updateTrayMenu\(/);
  assert.equal((reveal[0].match(/webContents\.send/g) || []).length, 1);
});

test('tray menu is prewarmed off-screen, waits for paint, and ignores initial blur', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const preload = read('tray-preload.js');
  const page = read('src/tray-menu.html');
  assert.match(preload, /ready:\s*\(\)\s*=>\s*ipcRenderer\.send\('tray:ready'\)/);
  assert.match(page, /requestAnimationFrame\(\(\)\s*=>\s*requestAnimationFrame\(\(\)\s*=>\s*window\.trayApi\.ready\(\)\)\)/);
  assert.match(page, /const stateKey = JSON\.stringify\(state\);\s*if \(stateKey !== lastStateKey\)/);
  assert.match(main, /ipcMain\.on\('tray:ready',[\s\S]*?e\.sender !== trayMenuWin\.webContents[\s\S]*?trayMenuReady = true/);
  assert.match(main, /show:\s*false,\s*paintWhenInitiallyHidden:\s*true/);
  assert.match(main, /const TRAY_MENU_FADE_MS = 180/);
  assert.match(main, /function animateTrayMenuOpacity[\s\S]*?const from = trayMenuOpacity[\s\S]*?const eased = t \* t \* \(3 - 2 \* t\)/);
  assert.match(main, /trayMenuWin\.setOpacity\(trayMenuOpacity\)/);
  assert.match(main, /if \(!wasOnscreen\) setTrayMenuOpacity\(0\)/);
  assert.match(main, /animateTrayMenuOpacity\(0, TRAY_MENU_FADE_MS/);
  assert.match(main, /animateTrayMenuOpacity\(1, TRAY_MENU_FADE_MS\)/);
  assert.match(main, /function trayMenuParkingBounds\(\)[\s\S]*?left - 256/);
  assert.match(main, /function prewarmTrayMenuWindow\(\)[\s\S]*?showInactive\(\)[\s\S]*?Date\.now\(\) \+ 140/);
  assert.match(main, /trayMenuWin\.on\('blur',[\s\S]*?trayMenuHiding[\s\S]*?Date\.now\(\) < trayMenuRevealGuardUntil[\s\S]*?cursorIsOverTrayIcon\(\)[\s\S]*?hideTrayMenu\(\)/);
  assert.match(main, /function showTrayMenu\(bounds\)[\s\S]*?Date\.now\(\) < trayMenuIgnoreOpenUntil/);
  assert.match(main, /trayMenuRevealGuardUntil = Date\.now\(\) \+ 180/);
});

test('speaker similarity threshold defaults to 0.45 across UI, service and worker', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const voice = read('lib/voice.js');
  const worker = read('voice/voice_worker.py');
  const settings = read('src/settings.html');
  const preload = read('preload.js');
  assert.match(main, /const DEFAULT_SPEAKER_THRESHOLD = 0\.45/);
  assert.match(main, /thresholdVersion < 3[\s\S]*0\.58/);
  assert.match(main, /thresholdVersion < 4[\s\S]*0\.65/);
  assert.match(main, /oldDefaultThreshold[\s\S]*DEFAULT_SPEAKER_THRESHOLD/);
  assert.match(voice, /speakerOpts\.threshold\) \|\| 0\.45/);
  assert.match(worker, /def __init__\(self, model_path, profile_path, threshold=0\.45\)/);
  assert.match(worker, /--speaker-threshold", type=float, default=0\.45/);
  assert.match(worker, /def _prepare_audio\(samples\)/);
  assert.match(worker, /self\.prototypes/);
  assert.match(worker, /"version": 3/);
  assert.match(worker, /def _effective_threshold\(self\)/);
  assert.match(worker, /speaker_calibrating/);
  assert.match(voice, /speaker_calibrating/);
  assert.match(worker, /start_speaker_enrollment/);
  assert.match(worker, /speaker_enrollment_progress/);
  assert.match(worker, /def enrollment_text_match\(text, phrase_index\)/);
  assert.match(worker, /SPEAKER_ENROLL_MIN_RMS = 0\.005/);
  assert.match(worker, /effective_noise > SPEAKER_ENROLL_MAX_AMBIENT_RMS[\s\S]*?snr_db < SPEAKER_ENROLL_MIN_SNR_DB[\s\S]*?segment_voice_ratio > SPEAKER_ENROLL_MAX_VOICE_RATIO/);
  assert.match(worker, /ambient_voice_history/);
  assert.match(voice, /voiceActivityRatio: msg\.voice_activity_ratio/);
  assert.match(settings, /applySpeakerEnrollmentQuality/);
  assert.match(voice, /beginSpeakerEnrollment\(\)/);
  assert.match(main, /ipcMain\.handle\('speaker:enroll:start'/);
  assert.match(preload, /startSpeakerEnrollment:/);
  assert.doesNotMatch(settings, /siri-orb|siriOrb/);
  assert.match(settings, /id="startSpeakerEnrollBtn"/);
  assert.match(settings, /id="speakerEnrollPhrase"/);
  assert.match(settings, /id="vpVolume"/);
  assert.match(settings, /id="vpNoise"/);
  assert.match(settings, /id="vpContent"/);
  assert.match(settings, />增强识别</);
  assert.match(settings, /renderSpeakerEnrollmentProgress/);
  assert.match(settings, /\.voiceprint-actions \.btn\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(settings, /latestCfg\.speakerThreshold\) \|\| 0\.45/);
});

test('speaker enrollment is logged live and reset clears the worker memory profile', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const voice = read('lib/voice.js');
  const worker = read('voice/voice_worker.py');
  const main = read('main.js');
  const preload = read('preload.js');
  const settings = read('src/settings.html');
  assert.match(voice, /this\.onSpeaker = opts\.onSpeaker/);
  assert.match(voice, /\[说话人\] 声纹校准完成并已自动录入当前用户声纹/);
  assert.match(voice, /event:\s*'speaker_enrolled'[\s\S]*?profileExists:\s*true/);
  assert.match(voice, /resetSpeaker\(\)[\s\S]*?reset_speaker/);
  assert.match(worker, /cmd == "reset_speaker"/);
  assert.match(worker, /speaker_profile_error/);
  assert.match(main, /onSpeaker:\s*\(event\)\s*=>\s*\{[^}]*broadcast\('speaker'/);
  assert.match(main, /voice\.resetSpeaker\(\)/);
  assert.match(preload, /onSpeaker:/);
  assert.match(settings, /applySpeakerEvent[\s\S]*?已自动录入当前用户/);
  assert.match(settings, /window\.dsapi\.onSpeaker\(applySpeakerEvent\)/);
});

test('Windows user-decision gate supports popup, toast, click, text and voice replies', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const agent = read('lib/agent.js');
  const main = read('main.js');
  const preload = read('preload.js');
  const settings = read('src/settings.html');
  assert.match(agent, /requestUser\(prompt, meta = \{\}\)/);
  assert.match(agent, /resolveUserRequest\(input\)/);
  assert.match(agent, /if \(this\._pendingUser\) \{[\s\S]*?resolveUserRequest/);
  assert.match(agent, /confirmationForTool\(tool\)/);
  assert.match(agent, /(?:保存|另存|导出|覆盖|删除|替换)/);
  assert.match(agent, /【Windows 专业应用覆盖】/);
  assert.match(agent, /Office[\s\S]*?Photoshop[\s\S]*?AutoCAD/);
  assert.match(main, /new Notification/);
  assert.match(main, /function presentAgentUserRequest/);
  assert.match(main, /ipcMain\.handle\('user:respond'/);
  assert.match(preload, /respondUser:/);
  assert.match(preload, /onUserRequest:/);
  assert.match(preload, /onUserResolved:/);
  assert.match(settings, /id="userPromptBackdrop"/);
  assert.match(settings, /async function respondUserPrompt/);
  assert.match(settings, /id="userPromptManual"/);
  assert.match(settings, /Date\.now\(\) \+ 5000/);
  assert.match(main, /const manualReturn = request\.reason === 'manual_return'/);
  assert.match(agent, /answer\.decision === 'manual'/);
  assert.match(settings, /waiting_user/);
  assert.match(main, /userDecisionGateEnabled:\s*true/);
  assert.match(main, /userDecisionAutoAuthorize:\s*false/);
  assert.match(main, /userSaveLocationAction:\s*'notify'/);
  assert.match(main, /userSensitiveAction:\s*'ask'/);
  assert.match(main, /cfg\.userNoticePopupEnabled !== false/);
  assert.match(main, /cfg\.userNoticeToastEnabled === false/);
  assert.match(main, /silent:\s*cfg\.userNoticeSoundEnabled === false/);
  const indicator = read('src/indicator.html');
  assert.match(main, /const outputOnly = notice\.channel === 'output' \|\| notice\.kind === 'auto_approved'/);
  assert.match(main, /if \(outputOnly\) \{[\s\S]*?indicatorWin\.webContents\.send\('notice', notice\)[\s\S]*?return;/);
  assert.match(agent, /guardPolicy === 'auto' && hasActed[\s\S]*?kind:\s*'auto_approved'[\s\S]*?channel:\s*'output'/);
  assert.doesNotMatch(settings, /autoApprovalBar|auto-approval-bar/);
  assert.match(indicator, /#bubble\.approval\.on[\s\S]*?rgba\(76, 63, 14/);
  assert.match(indicator, /function showAutoApprovalNotice\(notice\)/);
  assert.match(indicator, /window\.dsapi\.onNotice\(showAutoApprovalNotice\)/);
  assert.match(agent, /c\.userDecisionAutoAuthorize === true/);
  assert.match(agent, /\['notify', 'ask', 'auto'\]\.includes\(c\.userSaveLocationAction\)/);
  assert.match(agent, /\['notify', 'ask', 'auto'\]\.includes\(c\.userSensitiveAction\)/);
  assert.match(agent, /type === 'notify'/);
  assert.match(agent, /resolveReportedLocation\(message\)/);
  assert.match(agent, /withLocationInFinal\(finalText\)/);
  assert.match(agent, /!fs\.existsSync\(reportedPath\)/);
  const helper = read('native/win/helper.py');
  assert.match(helper, /def known_folders\(\)/);
  assert.match(helper, /"known_folders": known_folders\(\)/);
  assert.match(agent, /OneDrive 下的真实路径/);
  assert.match(main, /function presentAgentNotice/);
  assert.match(preload, /onNotice:/);
  assert.match(settings, /function collect\(\)[\s\S]*?userNoticeSoundEnabled:\s*\$\('userNoticeSoundEnabled'\)\.checked/);
});

test('confirmation toast exposes allow/open/deny actions and brings the main window to the front', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const preload = read('confirm-toast-preload.js');
  const html = read('src/confirm-toast.html');
  assert.match(main, /function createConfirmToastWindow/);
  assert.match(main, /src', 'confirm-toast\.html/);
  assert.match(main, /confirm-toast:action/);
  assert.match(main, /function bringMainWindowToFront[\s\S]*?moveTop\(\)[\s\S]*?setAlwaysOnTop/);
  assert.match(main, /function handleConfirmToastAction[\s\S]*?action !== 'approve'[\s\S]*?action !== 'deny'/);
  assert.match(main, /if \(action === 'open'\) \{\s*openPendingAgentRequestInMain\(\);\s*return \{ ok: true \};\s*\}\s*if \(action !== 'approve'/);
  assert.match(main, /confirmToastShown = presentConfirmToast\(request\)/);
  assert.match(main, /const showPopup = !confirmToastShown &&/);
  assert.match(main, /const showPopup = !confirmToastShown[\s\S]*?if \(showPopup\) \{\s*openSettingsWindow\(\)/);
  assert.match(preload, /confirmToastApi/);
  assert.match(preload, /confirm-toast:action/);
  assert.match(html, />拒绝<\/button>[\s\S]*?打开软件[\s\S]*?>允许<\/button>/);
  assert.match(html, /toast\.addEventListener\('click'[\s\S]*?act\('open'\)/);
  assert.match(html, /border-radius:\s*16px/);
});

test('long text input supports multiline writes and blocks retry loops', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const agent = read('lib/agent.js');
  const settings = read('src/settings.html');
  assert.match(main, /maxTokens:\s*2048/);
  assert.match(main, /Number\(cfg\.maxTokens\) <= 256 && cfg\.maxTokensUserSet !== true/);
  assert.match(settings, /id="maxTokens" min="160" max="8192"/);
  assert.match(agent, /startsUnclosedTypeText/);
  assert.match(agent, /text\.slice\(0, 12000\)/);
  assert.match(agent, /repeatBlocked: true/);
  const preload = read('preload.js');
  assert.match(main, /ipcMain\.handle\('artifact:open'/);
  assert.match(main, /shell\.openPath\(latestAgentArtifact\.path\)/);
  assert.match(preload, /openArtifact:/);
  assert.match(preload, /onArtifact:/);
  assert.match(settings, /id="artifactLink"/);
  assert.match(settings, /function setArtifact\(artifact\)/);
  assert.match(settings, /window\.dsapi\.onArtifact\(setArtifact\)/);
});

test('authorization has its own drawer, delete is gated, and stage milestones persist', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const settings = read('src/settings.html');
  const agent = read('lib/agent.js');
  const helper = read('native/win/helper.py');
  assert.match(settings, /data-view="policy" data-title="授权与通知"/);
  assert.match(settings, /<section class="view" id="view-policy">[\s\S]*?<h2>授权策略与通知<\/h2>/);
  assert.doesNotMatch(settings, /<select id="userSaveLocationAction"/);
  assert.match(settings, /id="savePolicyTrigger"[\s\S]*?id="savePolicyMenu"[\s\S]*?data-value="notify"[\s\S]*?data-value="ask"[\s\S]*?data-value="auto"/);
  assert.match(settings, /const savePolicySelect = createAppleSelect/);
  assert.match(settings, /\.policy-row \.select-option\[aria-selected="true"\]::after\s*\{\s*content:\s*none/);
  assert.match(settings, /\.policy-row \.select-option:hover,[\s\S]*?\.policy-row \.select-option\.is-active\s*\{[^}]*background:\s*rgba\(255, 255, 255, \.075\)/);
  assert.match(settings, /\.policy-row \.select-option\[aria-selected="true"\],[\s\S]*?\.policy-row \.select-option\[aria-selected="true"\]\.is-active\s*\{[^}]*background:\s*rgba\(10, 132, 255, \.24\)/);
  assert.match(settings, /const appleSelectControllers = \[\]/);
  assert.match(settings, /options:\s*Array\.from\(\$\('asrMenu'\)\.querySelectorAll\('\.select-option'\)\)/);
  assert.doesNotMatch(settings, /options:\s*Array\.from\(document\.querySelectorAll\('\.select-option'\)\)/);
  assert.match(settings, /for \(const other of appleSelectControllers\) if \(other !== controller\) other\.close\(\)/);
  assert.match(settings, /function openAsrSelect[\s\S]*?for \(const controller of appleSelectControllers\) controller\.close\(\)/);
  const runView = settings.match(/<section class="view" id="view-run">[\s\S]*?<\/section>/);
  assert.ok(runView); assert.doesNotMatch(runView[0], /授权策略与通知/);
  assert.match(agent, /reason: 'keyboard_delete'/);
  assert.match(agent, /reason: 'destructive_ax_control'/);
  assert.match(agent, /reason: 'destructive_shell_command'/);
  assert.match(helper, /def do_axinfo\(obj\)/);
  assert.match(agent, /kind: 'stage_done'/);
  assert.match(agent, /completedStages/);
  assert.match(agent, /已经完成的阶段任务/);
  assert.match(agent, /整体全部完成仍输出 done/);
});

test('application menu is localized and Help contains guide/about routes', () => {
  let opened = '', about = 0;
  const template = buildAppMenuTemplate({
    isMac: false,
    onGuide: (url) => { opened = url; },
    onAbout: () => { about++; },
  });
  assert.deepEqual(template.map((x) => x.label), ['文件', '编辑', '视图', '窗口', '帮助']);
  const help = template.find((x) => x.label === '帮助').submenu;
  const guide = help.find((x) => x.label === '使用说明');
  const aboutItem = help.find((x) => x.label === '关于');
  guide.click();
  aboutItem.click();
  assert.equal(opened, PROJECT_URL);
  assert.equal(about, 1);
});

test('utterance assembler streams merged partials and flushes one merged final', () => {
  const partials = [], finals = [];
  const asm = new UtteranceAssembler({ onPartial: (t, m) => partials.push([t, m.partial]), onFinal: (t, m) => finals.push([t, m.segments]) });
  asm.start(7);
  asm.add('打开', { utterance_id: 7, seg_index: 0 });
  asm.add('浏览器', { utterance_id: 7, seg_index: 1 });
  assert.deepEqual(finals, []);
  asm.end(7, 2);
  assert.deepEqual(partials, [['打开', true], ['打开浏览器', true]]);
  assert.deepEqual(finals, [['打开浏览器', 2]]);
  assert.equal(joinTranscriptParts(['open', 'browser']), 'open browser');
});

test('settings page uses fixed dark Apple-style select and exposes speaker controls', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/settings.html'), 'utf8');
  assert.match(html, /select\s*\{[\s\S]*background-color:\s*#141923/);
  assert.match(html, /select option[\s\S]*background-color:\s*#151a23/);
  assert.match(html, /\.select-trigger\s*\{[\s\S]*background:\s*#141923/);
  assert.match(html, /\.select-menu\s*\{[\s\S]*border-radius:\s*var\(--dsd-radius\)/);
  assert.match(html, /\.select-menu\s*\{[\s\S]*display:\s*flex;[\s\S]*flex-direction:\s*column;[\s\S]*gap:\s*4px/);
  assert.match(html, /\.select-option\s*\{[\s\S]*border-radius:\s*var\(--dsd-radius-inner\)/);
  assert.doesNotMatch(html, /select:active\s*\{[^}]*transform\s*:/);
  assert.match(html, /input:focus[^}]*background-color:\s*#141923/);
  assert.match(html, /id="speakerFilterEnabled"/);
  assert.doesNotMatch(html, /id="speakerThreshold"/);
  assert.doesNotMatch(html, /id="maxSteps"/);
  assert.match(html, /id="resetSpeakerBtn"/);
  assert.match(html, /id="userSaveLocationAction"/);
  assert.match(html, /id="userSensitiveAction"/);
  assert.doesNotMatch(html, /<select id="userSaveLocationAction"/);
  assert.doesNotMatch(html, /<select id="userSensitiveAction"/);
  assert.match(html, /id="savePolicyMenu"[\s\S]*?id="sensitivePolicyMenu"/);
  assert.match(html, /id="userAutoAuthorizeBtn"/);
  assert.match(html, /id="autoAuthBackdrop"/);
  assert.match(html, /id="autoAuthConfirm"[^>]*disabled/);
  assert.match(html, /\.auto-auth-actions \.btn\s*\{[^}]*width:\s*136px;[^}]*min-width:\s*136px;[^}]*flex:\s*0 0 136px/);
  assert.match(html, /\.auto-auth-confirm\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(html, /id="userNoticePopupEnabled"/);
  assert.match(html, /id="userNoticeToastEnabled"/);
  assert.match(html, /id="userNoticeSoundEnabled"/);
  assert.match(html, /id="noticeToastOption"/);
  assert.match(html, /id="noticeSoundOption"/);
  assert.match(html, /el\.style\.display = PLAT\.isWin \? '' : 'none'/);
  assert.match(html, /USER_DECISION_FIELDS/);
  assert.match(html, /id="openDeveloperBtn"/);
  assert.match(html, /onShowView/);
  assert.match(html, /const cloud = provider === 'deepseek';\s*const local = provider === 'qwen3mlx' \|\| provider === 'qwen3vulkan';\s*\/\/ DeepSeek 云端识别接口不支持热词上下文：仅本地引擎可用\s*const hotwordsSupported = local;/);
  assert.match(html, /云端 DeepSeek 不支持热词上下文/);
  assert.match(html, /async function refreshModelStatus\(\)[\s\S]*?getRuntime\(\)/);
  assert.match(html, /setDisabled\('asrApiKey', !cloud, cloudOnly\)/);
  assert.match(html, /setDisabled\('asrBaseUrl', !cloud, cloudOnly\)/);
  assert.match(html, /for \(const id of \['hotwordsEnabled', 'hotwordsIncludeApps', 'hotwordsExtra'\]\) setDisabled\(id, !hotwordsSupported, hotwordsReason\)/);
  assert.match(html, /setDisabled\('previewHotBtn', !hotwordsSupported, hotwordsReason\)/);
  assert.match(html, /for \(const id of \['speakerFilterEnabled', 'resetSpeakerBtn', 'startSpeakerEnrollBtn', 'cancelSpeakerEnrollBtn'\]\) setDisabled\(id, none, voiceOnly\)/);
  const mainSrc = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(mainSrc, /state: 'idle', message: serviceOn \? '待机' : '服务未启动', step: 0,[\s\S]*?maxSteps: Math\.max\(1, Number\(cfg\.maxSteps\) \|\| 50\)/);
  assert.match(html, /stStep'\)\.textContent = \(s\.step \|\| 0\) \+ '\/' \+ \(s\.maxSteps \|\| latestCfg\.maxSteps \|\| 50\)/);
});

test('developer options is a separate page with a yellow warning and advanced controls', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const settings = read('src/settings.html');
  const developer = read('src/developer.html');
  const preload = read('preload.js');
  const devPreload = read('developer-preload.js');
  assert.match(settings, /id="openDeveloperBtn"[\s\S]*开发者选项/);
  assert.match(main, /function openDeveloperWindow\(\)/);
  assert.match(main, /ipcMain\.handle\('developer:open'/);
  assert.match(main, /next\.maxSteps = Math\.max\(1, Math\.min\(200, next\.maxSteps\)\)/);
  assert.match(main, /if \(agent && !agent\.running\)[\s\S]*?agent\.setStatus\(\{ maxSteps: nextMaxSteps \}\)/);
  assert.match(settings, /function resizeReqRows\(n\)[\s\S]*?body\.replaceChildren\(next\)/);
  assert.match(settings, /function syncRequestRowsToConfig\(n\)[\s\S]*?resizeReqRows\(count\)/);
  assert.match(settings, /if \(nextMaxSteps !== previousMaxSteps\) syncRequestRowsToConfig\(nextMaxSteps\)/);
  assert.match(preload, /openDeveloper: \(\) => ipcRenderer\.invoke\('developer:open'\)/);
  assert.match(devPreload, /saveConfig: \(patch\) => ipcRenderer\.invoke\('cfg:save', patch\)/);
  assert.match(developer, /role="alert"/);
  assert.match(developer, /阈值过低时，其他人的声音可能被误识别为指令/);
  assert.match(developer, /最大轮数过大可能延长任务运行时间/);
  assert.match(developer, /id="speakerThreshold"/);
  assert.match(developer, /id="maxSteps"/);
  assert.match(developer, /默认 0\.45/);
  assert.match(developer, /id="speakerThresholdRange" min="0\.30" max="0\.95"/);
  assert.match(developer, /id="speakerThreshold" min="0\.30" max="0\.95"/);
  assert.match(developer, /v >= 0\.30 && v <= 0\.95/);
  assert.match(main, /speakerThreshold < 0\.30/);
  assert.match(main, /Math\.max\(0\.30, Math\.min\(0\.95/);
  assert.match(developer, /默认 50/);
});

test('MCP servers are configurable in developer options and exposed through the Agent DSL', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const agent = read('lib/agent.js');
  const developer = read('src/developer.html');
  assert.match(main, /mcpServers:\s*'\{\}'/);
  assert.match(main, /normalizeMcpServersText\(next\.mcpServers\)/);
  assert.match(main, /agent\.closeMcp\(\)/);
  assert.match(developer, /id="mcpServers"/);
  assert.match(developer, /function parseMcpConfig\(text\)/);
  assert.match(developer, /mcpServers: value\.mcp\.normalized/);
  assert.match(agent, /const mcpLib = require\('\.\/mcp'\)/);
  assert.match(agent, /type:\s*'mcp'/);
  assert.match(agent, /【MCP 工具原则】/);
  assert.match(agent, /mcp call <server> <tool>/);
});

test('repeated messages use a restrained Apple-style shake across app surfaces', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const css = read('src/app-menubar.css');
  const js = read('src/app-menubar.js');
  const settings = read('src/settings.html');
  const developer = read('src/developer.html');
  const indicator = read('src/indicator.html');
  const confirmToast = read('src/confirm-toast.html');
  assert.match(css, /@keyframes dsd-repeat-shake[\s\S]*?translateX\(-4px\)[\s\S]*?translateX\(4px\)/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?\.dsd-repeat-shake\s*\{\s*animation:\s*none/);
  assert.match(js, /window\.dsdShakeOnRepeat = function \(el, key, windowMs\)/);
  assert.match(js, /previous != null && now - previous <=/);
  assert.match(settings, /showUserNotice[\s\S]*?dsdShakeOnRepeat\(\$\('userNoticeBanner'\)/);
  assert.match(settings, /state === 'warn'[\s\S]*?dsdShakeOnRepeat\(el, 'voice-check:'/);
  assert.match(settings, /voice-fail:' \+ reason/);
  assert.match(settings, /pre\.appendChild\(el\);[\s\S]*?dsdShakeOnRepeat\(el, 'log:'/);
  assert.match(settings, /isListeningToggleLog = \/监听\(\?:已启动\|已关闭\|已恢复\)\//);
  assert.match(settings, /!isListeningToggleLog && typeof window\.dsdShakeOnRepeat === 'function'/);
  assert.match(developer, /dsdShakeOnRepeat\(\$\('saveStatus'\), 'save-error:'/);
  assert.match(indicator, /#bubble\.shake\s*\{\s*animation:\s*dsd-repeat-shake/);
  assert.match(indicator, /lastBubbleShown\.key === key/);
  assert.match(confirmToast, /\.toast\.shake\s*\{\s*animation:\s*dsd-repeat-shake/);
  assert.match(confirmToast, /const repeated = lastStateKey === key/);
});

test('custom app menu bar uses the shared rounded hover style and replaces the native Windows bar', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const css = read('src/app-menubar.css');
  const js = read('src/app-menubar.js');
  const main = read('main.js');
  const settings = read('src/settings.html');
  const permissions = read('src/permissions.html');
  const preload = read('preload.js');
  const developerPreload = read('developer-preload.js');
  assert.match(css, /--dsd-radius:\s*16px/);
  assert.match(css, /--dsd-radius-inner:\s*10px/);
  assert.match(css, /--dsd-menu-radius:\s*var\(--dsd-radius-inner\)/);
  assert.match(css, /--dsd-menu-hover:\s*rgba\(255, 255, 255, \.075\)/);
  assert.match(css, /\.dsd-menubar-item\s*\{[\s\S]*border-radius:\s*var\(--dsd-menu-radius\)/);
  assert.match(css, /#dsd-app-menubar\s*\{[\s\S]*background:\s*#0f1219/);
  assert.doesNotMatch(css, /#dsd-app-menubar\s*\{[^}]*backdrop-filter/);
  assert.doesNotMatch(css, /#dsd-app-menubar\s*\{[^}]*-webkit-app-region:\s*drag/);
  assert.match(css, /#dsd-app-menubar\s*\{[\s\S]*?-webkit-app-region:\s*no-drag/);
  assert.match(css, /\.dsd-window-btn\s*\{[\s\S]*border-radius:\s*var\(--dsd-radius-inner\)/);
  assert.match(css, /::-webkit-scrollbar-thumb\s*\{[\s\S]*border-radius:\s*999px/);
  for (const label of ['文件', '编辑', '视图', '窗口', '帮助', '使用说明', '关于']) assert.match(js, new RegExp(label));
  for (const action of ['minimize', 'maximize-toggle', 'close']) assert.match(js, new RegExp(action));
  assert.match(js, /platform\.isMac/);
  assert.match(js, /dragWindow\('start'/);
  assert.match(js, /< 4\) return/);
  assert.match(js, /pointermove[\s\S]*?event\.preventDefault\(\)/);
  assert.match(js, /dblclick/);
  assert.match(js, /const RESTORE_ICON =/);
  assert.match(js, /maximizeButton\.dataset\.windowMode = mode/);
  assert.match(js, /restored \? '还原' : '最大化'/);
  assert.match(js, /window\.dsapi\.onWindowState\(applyWindowState\)/);
  assert.match(main, /Menu\.setApplicationMenu\(null\)/);
  assert.match(main, /ipcMain\.handle\('menu:command'/);
  assert.match(main, /function wireWindowStateEvents\(win\)[\s\S]*?\['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'\]/);
  assert.match(main, /ipcMain\.handle\('window:state'/);
  assert.match(preload, /getWindowState:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('window:state'\)/);
  assert.match(preload, /onWindowState:/);
  assert.match(developerPreload, /getWindowState:/);
  assert.match(developerPreload, /onWindowState:/);
  assert.match(settings, /src="\.\/app-menubar\.js"/);
  assert.match(permissions, /src="\.\/app-menubar\.js"/);
});

test('Windows frame is forced dark and packaging includes all preload scripts', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const packageWin = read('scripts/package_win.ps1');
  const js = read('src/app-menubar.js');
  assert.match(main, /const \{ app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage, shell, nativeTheme(?:, Notification)? \} = require\('electron'\)/);
  assert.match(main, /app\.commandLine\.appendSwitch\('force-dark-mode'\)/);
  assert.match(main, /nativeTheme\.themeSource = 'dark'/);
  assert.match(main, /function appWindowChromeOptions\(\)[\s\S]*?titleBarStyle:\s*'hidden',[\s\S]*?titleBarOverlay:\s*false,[\s\S]*?thickFrame:\s*true,[\s\S]*?roundedCorners:\s*true,[\s\S]*?hasShadow:\s*true/);
  const chromeCss = read('src/app-menubar.css');
  assert.match(chromeCss, /html\.dsd-has-menubar body\s*\{\s*padding-top:\s*var\(--dsd-menubar-h\)\s*!important/);
  assert.match(main, /ipcMain\.on\('window:drag'/);
  const dragFn = main.match(/ipcMain\.on\('window:drag'[\s\S]*?\n  \}\);/);
  assert.ok(dragFn);
  assert.match(dragFn[0], /const bounds = win\.getBounds\(\)/);
  assert.match(dragFn[0], /screen\.getCursorScreenPoint\(\)/);
  assert.match(dragFn[0], /width: stable\.width, height: stable\.height/);
  assert.match(dragFn[0], /applyWindowDragMove\(win, drag, cursor\)/);
  assert.doesNotMatch(dragFn[0], /win\.setPosition\(/);
  const moveFn = main.match(/function applyWindowDragMove\(win, drag, cursor\)[\s\S]*?\n\}/);
  assert.ok(moveFn);
  assert.match(moveFn[0], /cursor\.x === drag\.lastCursorX && cursor\.y === drag\.lastCursorY\) return/);
  assert.match(moveFn[0], /drag\.left \+ cursor\.x - drag\.startX/);
  assert.match(moveFn[0], /win\.setBounds\(target, false\)/);
  assert.match(moveFn[0], /target\.width -= actual\.width - drag\.width/);
  assert.match(moveFn[0], /target\.height -= actual\.height - drag\.height/);
  assert.match(js, /requestAnimationFrame\(\(\) => \{[\s\S]*?dragWindow\('move'/);
  assert.match(main, /function trackWindowSizeForDrag\(win\)[\s\S]*?win\.on\('will-resize'[\s\S]*?windowStableSizes\.set/);
  assert.doesNotMatch(main, /DSD_DEBUG_DRAG/);
  assert.equal((main.match(/\.\.\.appWindowChromeOptions\(\)/g) || []).length, 3);
  assert.match(packageWin, /"preload\.js", "tray-preload\.js", "developer-preload\.js"/);
});

test('manual permission inspection stays open after all checks pass while startup onboarding may auto-close', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const permissions = read('src/permissions.html');
  assert.match(main, /loadFile\(path\.join\(__dirname, 'src', 'permissions\.html'\), \{ query: \{ inspect: force \? '1' : '0' \} \}\)/);
  assert.match(permissions, /const MANUAL_INSPECT = new URLSearchParams\(location\.search\)\.get\('inspect'\) === '1'/);
  assert.match(permissions, /if \(MANUAL_INSPECT\)[\s\S]*?全部权限已就绪，可关闭此窗口。[\s\S]*?else \{[\s\S]*?setTimeout\(\(\) => window\.dsapi\.closePermissions\(\), 1200\)/);
});

test('scroll containers stay below the integrated title bar and windows keep native transitions', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const developer = read('src/developer.html');
  const permissions = read('src/permissions.html');
  const settings = read('src/settings.html');
  assert.match(main, /参照 ChatGPT \/ EchoMusic：保留原生非透明窗口/);
  assert.match(developer, /html\.dsd-has-menubar \.dev-shell\s*\{\s*height:\s*calc\(100vh - var\(--dsd-menubar-h\)\)/);
  assert.match(developer, /\.dev-scroll\s*\{[\s\S]*overflow-y:\s*auto[\s\S]*scrollbar-gutter:\s*stable/);
  assert.match(developer, /\.savebar\s*\{[\s\S]*flex:\s*none;[\s\S]*position:\s*relative/);
  assert.match(permissions, /html\.dsd-has-menubar \.wrap\s*\{\s*height:\s*calc\(100vh - var\(--dsd-menubar-h\)\)/);
  assert.match(permissions, /\.wrap\s*\{[\s\S]*overflow-y:\s*auto[\s\S]*scrollbar-gutter:\s*stable/);
  assert.match(settings, /\.pane-body\s*\{[\s\S]*overscroll-behavior:\s*contain;\s*scrollbar-gutter:\s*stable/);
  const indicator = read('src/indicator.html');
  assert.match(indicator, /html, body\s*\{[\s\S]*?overflow:\s*hidden;[\s\S]*?scrollbar-width:\s*none/);
  assert.match(indicator, /::-webkit-scrollbar\s*\{[^}]*width:\s*0;[^}]*height:\s*0;[^}]*display:\s*none/);
});

test('Windows desktop semantic tools map to native shell actions', { skip: process.platform !== 'win32' }, async () => {
  const calls = [];
  const helper = { async desktop(action) { calls.push(action); return { ok: true, action }; } };
  const agent = new Agent({ cfg: {}, helper });
  const geo = { deskW: 1920, deskH: 1080 };
  for (const action of ['show', 'taskview', 'next', 'prev', 'new', 'close']) {
    const parsed = agent.parseToolLine(`desktop ${action}`, geo);
    assert.equal(parsed && parsed.kind, 'tool');
    assert.equal(parsed.tool.type, 'desktop');
    assert.equal(parsed.tool.action, action);
    const result = await agent.runTool(parsed.tool, { skipWait: true });
    assert.equal(result.ok, true);
  }
  assert.deepEqual(calls, ['show', 'taskview', 'next', 'prev', 'new', 'close']);
});

test('all runtime, detection and packaging paths use Documents/DSDiveXModel', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const main = read('main.js');
  const voice = read('lib/voice.js');
  const settings = read('src/settings.html');
  const getModels = read('scripts/get_models_win.ps1');
  const packageModels = read('scripts/package_models_win.ps1');
  const packageWin = read('scripts/package_win.ps1');
  assert.match(main, /MODEL_ROOT_NAME = 'DSDiveXModel'/);
  assert.match(main, /app\.getPath\('documents'\)/);
  assert.match(main, /path\.join\(documentsDirectory\(\), MODEL_ROOT_NAME\)/);
  assert.match(main, /function bundledModelsDir/);
  assert.match(main, /process\.resourcesPath/);
  assert.match(voice, /bundledModelsDir/);
  assert.match(settings, /DSDiveXModel/);
  assert.match(getModels, /GetFolderPath\("MyDocuments"\)/);
  assert.match(packageModels, /\$Top = "DSDiveXModel"/);
  assert.doesNotMatch(packageModels, /Copy-Item.*silero_vad/i);
  const packageMac = read('scripts/package_mac.sh');
  assert.match(packageMac, /Resources\/DSDiveXModel/);
  assert.match(packageMac, /silero_vad\.onnx speaker-embedding\.onnx/);
  assert.match(packageWin, /resources\\DSDiveXModel/);
});

test('speaker separation dependency and packaging verification are present', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  const requirements = read('requirements-win.txt');
  const packageWin = read('scripts/package_win.ps1');
  const worker = read('voice/voice_worker.py');
  assert.match(requirements, /sherpa-onnx>=1\.12,<2/);
  assert.match(packageWin, /sounddevice,\s*sherpa_onnx/);
  assert.match(worker, /class SpeakerGate/);
  assert.match(worker, /SpeakerEmbeddingExtractor/);
});
