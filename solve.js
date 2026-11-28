// solve.js — a fast line diff that returns exactly makefun-diff 1.0.0's patch, byte for byte.
//
// The algorithm is the one the reference defines: longest common prefix and suffix first, then
// Myers's greedy search over the middle (for d = 0, 1, 2, ... and each diagonal k, the furthest
// point is one old line past the (d-1)-point on k-1 (a deletion) or one new line past the
// (d-1)-point on k+1 (an insertion), whichever lies further into the old text, the deletion on a
// tie), then the same hunk building with 3 lines of context. What differs is only the machinery:
// lines are hashed to integer ids once, the search keeps every step's furthest-x row in one flat
// Int32Array (no path objects, no linked lists), and the winning path is walked back at the end
// with the same choice rule, which gives the same edit script the reference's histories carry.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const NONE = -2000000000; // a diagonal no path reached

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Map each distinct line to a small integer id, so the search compares ints, not strings. */
function lineIds(lines, shared) {
  const ids = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    let id = shared.get(lines[i]);
    if (id === undefined) {
      id = shared.size;
      shared.set(lines[i], id);
    }
    ids[i] = id;
  }
  return ids;
}

/**
 * The edit runs of aIds[oldLo..oldHi) into bIds[newLo..newHi): [{kind, count}] in order,
 * by the reference's greedy search, reconstructed by walking the stored rows back.
 */
function editRuns(aIds, oldLo, oldHi, bIds, newLo, newHi) {
  const oldLen = oldHi - oldLo;
  const newLen = newHi - newLo;
  if (oldLen === 0) return newLen === 0 ? [] : [{ kind: INSERT, count: newLen }];
  if (newLen === 0) return [{ kind: DELETE, count: oldLen }];

  // Forward search. Row d holds the furthest old position (relative, 0-based count of old lines
  // consumed) for each diagonal k = -d, -d+2, ..., d, at flat index base(d) + (k + d) / 2.
  // The buffer doubles as the search deepens, so a shallow search never pays for a deep one.
  let capD = 1024;
  let rows = new Int32Array(((capD + 1) * (capD + 2)) / 2);
  const base = (d) => (d * (d + 1)) / 2;
  const at = (d, k) => rows[base(d) + ((k + d) >> 1)];
  const maxD = oldLen + newLen;

  // d = 0: the opening snake along diagonal 0.
  let x = 0;
  while (x < oldLen && x < newLen && aIds[oldLo + x] === bIds[newLo + x]) x++;
  rows[0] = x;
  let foundD = -1;
  if (x >= oldLen && x >= newLen) foundD = 0;

  for (let d = 1; foundD < 0 && d <= maxD; d++) {
    if (d > capD) {
      capD *= 2;
      const grown = new Int32Array(((capD + 1) * (capD + 2)) / 2);
      grown.set(rows);
      rows = grown;
    }
    const prevBase = base(d - 1);
    const curBase = base(d);
    for (let k = -d; k <= d; k += 2) {
      // the deletion candidate: from (d-1, k-1), one old line further;
      // it may not consume past the last old line (the reference's removePath.oldPos + 1 < oldLen)
      let delX = NONE;
      if (k > -d) {
        const prev = rows[prevBase + ((k - 1 + d - 1) >> 1)];
        if (prev !== NONE && prev < oldLen) delX = prev + 1;
      }
      // the insertion candidate: from (d-1, k+1), the same old position;
      // it may not consume past the last new line (the reference's addPath.oldPos - k < newLen)
      let insX = NONE;
      if (k < d) {
        const prev = rows[prevBase + ((k + 1 + d - 1) >> 1)];
        if (prev !== NONE && prev - k <= newLen) insX = prev;
      }
      let cur;
      if (delX === NONE && insX === NONE) cur = NONE;
      else if (delX >= insX) cur = delX;
      else cur = insX;
      if (cur !== NONE) {
        // the snake: every line equal in both texts, as far as it goes
        let y = cur - k;
        while (cur < oldLen && y < newLen && aIds[oldLo + cur] === bIds[newLo + y]) {
          cur++;
          y++;
        }
        if (cur >= oldLen && y >= newLen) foundD = d;
      }
      rows[curBase + ((k + d) >> 1)] = cur;
      if (foundD >= 0) break;
    }
  }
  if (foundD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk back from (foundD, oldLen - newLen) to (0, 0), collecting the runs in reverse.
  // At each step the predecessor is chosen by the forward rule: the deletion when the deletion
  // candidate reaches at least as far into the old text as the insertion candidate.
  const rev = [];
  const pushRev = (kind, count) => {
    if (count <= 0) return;
    const last = rev[rev.length - 1];
    if (last && last.kind === kind) last.count += count;
    else rev.push({ kind, count });
  };
  let d = foundD;
  let k = oldLen - newLen;
  let cx = at(d, k);
  while (d > 0) {
    const prevBase = base(d - 1);
    let delX = NONE;
    let delPrev = NONE;
    if (k > -d) {
      delPrev = rows[prevBase + ((k - 1 + d - 1) >> 1)];
      if (delPrev !== NONE && delPrev < oldLen) delX = delPrev + 1;
    }
    let insX = NONE;
    if (k < d) {
      const prev = rows[prevBase + ((k + 1 + d - 1) >> 1)];
      if (prev !== NONE && prev - k <= newLen) insX = prev;
    }
    const byDeletion = delX === NONE ? -2 : delX;
    const byInsertion = insX === NONE ? -2 : insX;
    let editX; // the old position just after the edit, before this step's snake
    let kind;
    if (byDeletion >= byInsertion) {
      kind = DELETE;
      editX = delX;
    } else {
      kind = INSERT;
      editX = insX;
    }
    pushRev(KEEP, cx - editX); // the snake that followed the edit
    pushRev(kind, 1);
    cx = kind === DELETE ? delPrev : insX;
    k = kind === DELETE ? k - 1 : k + 1;
    d--;
  }
  pushRev(KEEP, cx); // the opening snake on diagonal 0
  rev.reverse();
  return rev;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input: the patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  const shared = new Map();
  const aIds = lineIds(a, shared);
  const bIds = lineIds(b, shared);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(aIds, prefix, n - suffix, bIds, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}
