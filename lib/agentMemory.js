'use strict';
// Long-term agent memory. The built-in DSDiveX self-identity facts are always
// injected first; user notes are persisted under userData and survive restarts.
const fs = require('fs');
const path = require('path');

const MEMORY_VERSION = 1;
const BUILTIN_FACTS = [
  'DSDiveX 是当前正在运行的桌面控制 Agent 软件本身，不是浏览器、地址栏或用户要操作的目标应用。',
  '窗口标题含 DSDiveX 的主窗口、顶部指示窗、彩虹光边和标注层都属于控制软件自身界面。',
  'DSDiveX 主窗口中的“输入指令…”文本框仅用于给 DSDiveX 下指令，绝不是浏览器地址栏、搜索框或目标应用输入框。',
  '任务运行期间绝不可点击、聚焦或向 DSDiveX 自己的窗口输入任何内容；需要浏览器时必须先打开或切换到 Edge、Chrome、Safari 等独立浏览器窗口，再操作该浏览器自己的地址栏。',
  '若截图里只看到 DSDiveX 主窗口而没有目标应用，应先切换或打开目标应用，不要在 DSDiveX 输入框里继续输入网址或任务文字。',
];

function memoryPath(userDataDir) {
  return path.join(userDataDir || '.', 'agent-memory.json');
}

function sanitizeNotes(notes) {
  if (!Array.isArray(notes)) return [];
  return notes
    .map((s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((s) => s.slice(0, 500))
    .slice(0, 80);
}

function loadAgentMemory(userDataDir, opts = {}) {
  const file = memoryPath(userDataDir);
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}
  let changed = false;
  if (!doc || typeof doc !== 'object') {
    doc = {
      version: MEMORY_VERSION, builtinVersion: MEMORY_VERSION,
      facts: BUILTIN_FACTS.slice(), notes: [],
    };
    changed = true;
  }
  if (Number(doc.builtinVersion) !== MEMORY_VERSION) {
    doc.builtinVersion = MEMORY_VERSION;
    doc.version = MEMORY_VERSION;
    changed = true;
  }
  if (!Array.isArray(doc.facts) || doc.facts.length !== BUILTIN_FACTS.length) {
    doc.facts = BUILTIN_FACTS.slice();
    changed = true;
  }
  const notes = sanitizeNotes(doc.notes);
  if (!Array.isArray(doc.notes) || notes.length !== doc.notes.length) {
    doc.notes = notes;
    changed = true;
  }
  if (changed && !opts.noWrite) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (_) {}
  }
  return { file, builtinVersion: MEMORY_VERSION, facts: BUILTIN_FACTS.slice(), notes };
}

function formatAgentMemory(memory) {
  const facts = Array.isArray(memory && memory.facts) ? memory.facts : BUILTIN_FACTS;
  const notes = Array.isArray(memory && memory.notes) ? memory.notes : [];
  const all = [...facts, ...notes];
  return all.map((s, i) => `${i + 1}. ${s}`).join('\n');
}

module.exports = { MEMORY_VERSION, BUILTIN_FACTS, memoryPath, loadAgentMemory, formatAgentMemory };
