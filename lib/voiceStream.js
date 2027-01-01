'use strict';

function joinTranscriptParts(parts) {
  let out = '';
  for (const raw of parts || []) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) continue;
    if (!out) { out = s; continue; }
    const needSpace = /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(s);
    out += needSpace ? ' ' + s : s;
  }
  return out;
}

class UtteranceAssembler {
  constructor(opts = {}) {
    this.onPartial = opts.onPartial || (() => {});
    this.onFinal = opts.onFinal || (() => {});
    this.builders = new Map();
  }

  _builder(id) {
    const key = id == null ? 'legacy' : String(id);
    let b = this.builders.get(key);
    if (!b) {
      b = { id, parts: [], received: 0, expected: null, ended: false };
      this.builders.set(key, b);
    }
    return b;
  }

  start(id) { return this._builder(id); }

  add(text, meta = {}) {
    const s = String(text == null ? '' : text).trim();
    if (meta.utterance_id == null) {
      if (!s) return null;
      const merged = joinTranscriptParts([s]);
      this.onFinal(merged, meta);
      return merged;
    }
    const b = this._builder(meta.utterance_id);
    const idx = Number.isFinite(Number(meta.seg_index)) ? Number(meta.seg_index) : b.received;
    if (s) {
      b.parts.push({ idx, text: s });
      b.parts.sort((a, c) => a.idx - c.idx);
    }
    b.received++;
    const merged = joinTranscriptParts(b.parts.map((p) => p.text));
    if (merged) {
      try { this.onPartial(merged, Object.assign({}, meta, { partial: true, completed: false })); } catch (_) {}
    }
    this._flushIfReady(b, meta);
    return merged;
  }

  end(id, expectedSegments, meta = {}) {
    if (id == null) return null;
    const b = this._builder(id);
    b.ended = true;
    b.expected = Math.max(0, Number(expectedSegments) || 0);
    return this._flushIfReady(b, meta);
  }

  _flushIfReady(b, meta) {
    if (!b.ended || b.expected == null || b.received < b.expected) return null;
    this.builders.delete(String(b.id == null ? 'legacy' : b.id));
    const merged = joinTranscriptParts(b.parts.map((p) => p.text));
    if (merged) this.onFinal(merged, Object.assign({}, meta, { utterance_id: b.id, completed: true, segments: b.received }));
    return merged;
  }

  clear() { this.builders.clear(); }
}

module.exports = { joinTranscriptParts, UtteranceAssembler };
