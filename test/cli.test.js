'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../lib/cli');

test('CLI risk analysis allows read-only queries and gates installs, network and destructive operations', () => {
  for (const command of ['npm --version', 'npm ls', 'git status', 'git log --oneline -5', 'node --version', 'Get-ChildItem C:\\Windows']) {
    const risk = cli.analyzeCommand(command);
    assert.equal(risk.readOnly, true, command);
    assert.equal(risk.mutating, false, command);
  }
  for (const command of ['npm test', 'npm install lodash', 'pip install requests', 'git commit -m test', 'curl https://example.com', 'node script.js']) {
    const risk = cli.analyzeCommand(command);
    assert.equal(risk.readOnly, false, command);
    assert.equal(risk.mutating, true, command);
  }
  for (const command of ['Remove-Item C:\\temp\\a.txt', 'git push --force', 'npm publish', 'Get-ChildItem; Remove-Item a.txt', 'Invoke-Expression $x']) {
    const risk = cli.analyzeCommand(command);
    assert.equal(risk.destructive, true, command);
  }
});

test('PowerShell runner captures UTF-8 stdout, stderr and exit code without a terminal window', async () => {
  const ok = await cli.runPowerShell('Write-Output "你好 CLI"');
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /你好 CLI/);

  const failed = await cli.runPowerShell('Write-Error "expected failure"; exit 7');
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 7);
  assert.match(failed.stderr, /expected failure/);
});

test('CLI runner respects cwd and terminates timed-out commands', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-cli-cwd-'));
  try {
    const cwd = await cli.runPowerShell('Get-Location', { cwd: dir });
    assert.equal(cwd.ok, true);
    assert.match(cwd.stdout.toLowerCase(), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').toLowerCase()));
    const slow = await cli.runPowerShell('Start-Sleep -Seconds 3', { cwd: dir, timeoutMs: 1000 });
    assert.equal(slow.ok, false);
    assert.equal(slow.timedOut, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
