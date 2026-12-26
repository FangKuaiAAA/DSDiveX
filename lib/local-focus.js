'use strict';

// Only route a complete request for an existing app. No model output, paths,
// coordinates, partial name matching, keyboard input or launches here.
function focusName(text) {
  const m = /^(?:(?:请|帮我|请帮我)?(?:切换到|切到|打开)\s*|(?:switch to|open) +)([\p{L}\p{N}][\p{L}\p{N} +._-]{0,28}?)[。！!]?$/iu.exec(text);
  return m && m[1].trim().toLowerCase();
}

function uniqueTarget(state, name) {
  const { running, windows } = state || {};
  // quickAppState caps its lists at 60/40 and truncates names at 30 characters.
  if (!Array.isArray(running) || !Array.isArray(windows) ||
      running.length >= 60 || windows.length >= 40) return null;
  const apps = running.filter(a => a.name?.toLowerCase() === name);
  if (apps.length !== 1) return null;
  const { pid, bundle, hidden, hasWin } = apps[0];
  if (!Number.isSafeInteger(pid) || pid <= 0 || !bundle || hidden || !hasWin) return null;
  const wins = windows.filter(w => w.pid === pid);
  if (wins.length !== 1 || !Number.isSafeInteger(wins[0].id) || wins[0].id <= 0) return null;
  return { pid, bundle, wid: wins[0].id };
}

async function tryLocalFocus(agent, goal) {
  const name = focusName(goal);
  const { helper, userMessages } = agent;
  const last = userMessages.at(-1);
  if (!name || last?.kind !== 'goal' || last.text !== goal ||
      !helper?.quickState || !helper.win) return null;
  const changed = () => agent.stopFlag || userMessages.at(-1) !== last;
  if (changed()) return null;
  let before;
  try { before = await helper.quickState(); } catch { return null; }
  const target = uniqueTarget(before, name);
  if (!target || changed()) return null;

  const { pid, bundle, wid } = target;
  const matches = s => s?.front?.pid === pid && s.front.bundle === bundle;
  if (matches(before)) return { verified: true, action: 'already-front', wid };

  // Use only the observed window ID: never let the helper fall back to
  // searching for a substring of an application name or document title.
  const result = { verified: false, action: 'focus', wid };
  try {
    const reply = await helper.win({ action: 'focus', wid });
    if (changed() || !reply?.ok || !reply.active || reply.wid !== wid) return result;
    const after = await helper.quickState();
    const current = uniqueTarget(after, name);
    result.verified = !changed() && matches(after) && current?.pid === pid &&
      current.bundle === bundle && current.wid === wid;
  } catch { /* The request may already have reached macOS. Reobserve first. */ }
  return result;
}

module.exports = { tryLocalFocus, uniqueTarget };
