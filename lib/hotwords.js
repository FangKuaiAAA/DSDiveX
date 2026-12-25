'use strict';
// 本地 ASR（Qwen3-ASR / MLX）热词上下文组装：
//   优先级：本机已安装 App 名称（自动） → 开发者/网站/品牌词 → 系统操作专有名词 → 用户附加热词
//   上限 180 条；超出时从最低优先级（用户附加 → 系统操作 → 开发者/网站）截断，本机 App 名称始终保留。
//   去重：大小写不敏感，保留首次出现的规范写法（如 GitHub、VS Code、Next.js）。
//   清洗：去掉空白、逗号（, ，）、顿号、分号、换行等分隔符（这些字符会破坏热词串/上下文）。

const HOTWORD_LIMIT = 180;

// 开发者常用词 / 网站 / 品牌（与本机 App 名称重复的会被自动去重）
const DEV_TERMS = [
  'GitHub', 'GitLab', 'VS Code', 'Cursor', 'Claude Code', 'Codex', 'ChatGPT', 'DeepSeek', 'OpenAI',
  'Electron', 'Node.js', 'npm', 'pnpm', 'Python', 'TypeScript', 'JavaScript', 'React', 'Next.js',
  'Vite', 'Tailwind CSS', 'Docker', 'Kubernetes', 'PostgreSQL', 'Redis', 'SQLite', 'GraphQL',
  'REST API', 'JSON', 'YAML', 'Markdown', 'SSH', 'curl', 'bash', 'zsh', 'Git', 'CI/CD', 'localhost',
  'API Key', 'prompt', 'agent', 'LLM', 'MCP', 'RAG', 'Figma', 'Notion', 'Slack', 'Discord',
  'Stack Overflow', 'Hugging Face', '哔哩哔哩', '知乎', '飞书',
];

// macOS 系统内操作 / 专有名词
const SYS_TERMS = [
  '聚焦搜索', 'Spotlight', '控制中心', '程序坞', 'Dock', '访达', 'Finder', '启动台', '辅助功能', '屏幕录制',
];

// 内置系统 App（Finder 不在 /Applications、/System/Applications，而在
// /System/Library/CoreServices/Finder.app，常规 App 扫描扫不到；这里强制放在 App 组最前，
// 保证「访达 / Finder」永远出现在热词里、不会被 180 上限截断）
const BUILTIN_APP_TERMS = ['访达', 'Finder'];

function cleanTerm(raw) {
  let s = String(raw == null ? '' : raw);
  // 分隔符统一替换为空格，再压缩空白
  s = s.replace(/[,，、;；\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  // 太长的条目不适合做热词
  if (Array.from(s).length > 40) s = Array.from(s).slice(0, 40).join('').trim();
  return s;
}

function parseExtra(extra) {
  if (Array.isArray(extra)) return extra;
  return String(extra == null ? '' : extra).split(/[,，、;；\r\n]+/);
}

/**
 * @param {object} opts
 * @param {string[]} [opts.installedNames] 本机已安装 App 名称（helper sysinfo.installed[].name）
 * @param {string|string[]} [opts.extra] 用户附加热词
 * @param {boolean} [opts.enabled=true] 是否启用热词
 * @param {boolean} [opts.includeApps=true] 是否自动加入本机 App 名称
 * @param {number} [opts.limit=180]
 */
function buildHotwords(opts = {}) {
  const enabled = opts.enabled !== false;
  const includeApps = opts.includeApps !== false;
  const limit = Math.max(10, Math.min(400, Number(opts.limit) || HOTWORD_LIMIT));
  if (!enabled) {
    return { enabled: false, limit, terms: [], context: '', counts: { apps: 0, dev: 0, sys: 0, extra: 0 }, truncated: 0 };
  }
  const groups = { apps: [], dev: [], sys: [], extra: [] };
  const seen = new Set();
  const add = (bucket, raw) => {
    const t = cleanTerm(raw);
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    groups[bucket].push(t);
  };

  if (includeApps) {
    for (const n of BUILTIN_APP_TERMS) add('apps', n);
    for (const n of (opts.installedNames || [])) add('apps', n);
  }
  for (const t of DEV_TERMS) add('dev', t);
  for (const t of SYS_TERMS) add('sys', t);
  for (const t of parseExtra(opts.extra)) add('extra', t);

  // 按优先级组装；截断顺序：额外 → 系统 → 开发者（App 名称始终保留）
  let terms = [...groups.apps, ...groups.dev, ...groups.sys, ...groups.extra];
  let truncated = 0;
  if (terms.length > limit) {
    truncated = terms.length - limit;
    const keepApps = groups.apps.slice(0, limit);
    const remain = Math.max(0, limit - keepApps.length);
    const rest = [...groups.dev, ...groups.sys, ...groups.extra].slice(0, remain);
    terms = [...keepApps, ...rest];
  }

  // 实际保留数量（用于设置页统计）
  const counts = { apps: 0, dev: 0, sys: 0, extra: 0 };
  const set = new Set(terms.map((t) => t.toLowerCase()));
  for (const b of ['apps', 'dev', 'sys', 'extra']) {
    counts[b] = groups[b].filter((t) => set.has(t.toLowerCase())).length;
  }
  const context = terms.length
    ? '热词（语音中可能出现的专有名词，请按以下规范写法输出）：' + terms.join('、')
    : '';
  return { enabled: true, limit, terms, context, counts, truncated };
}

module.exports = { buildHotwords, HOTWORD_LIMIT, DEV_TERMS, SYS_TERMS, BUILTIN_APP_TERMS, cleanTerm };
