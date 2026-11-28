// Fast drop-in for makefun-diff 1.0.0: run(input) returns exactly the patch
// makefun-diff 1.0.0 returns for { old, new }, but several times faster.
// Written from the RULES.txt behaviour spec, not from the vendor code.
//
// Shape: split both texts on '\n' and intern each line's text to a small id
// (equality of ids is equality of lines; a last line with no '\n' gets a
// fresh id, since it differs from the same text with one), trim the common
// prefix/suffix, run Myers's greedy search with the reference's
// deletion-preferred tie-break, backtrack the search into runs, and format
// the patch exactly as the rules state. The search itself runs in a small
// SIMD128 WASM core (embedded below, built by
// ../diff-speed-01-tools/wasm/build-wasm.mjs); a pure-JS typed-array Myers
// with the same semantics is kept as the fallback when WASM is unavailable
// or the search reports it cannot grow memory.
//
// Coordinates: x = old lines consumed, y = new lines consumed, k = x - y.
// V[d][k] = x after the snake; a diagonal no path reaches holds -1.
// The WASM trace stores compacted rows: row d holds [pad][d+1 entries]
// [pad], row d starting at trace + off(d)*4, off(d) = (d*d + 5*d)/2, so
// V[d][k] is entry (k+d)/2 of row d.

const KEEP = 0, DEL = 1, INS = 2;
const CONTEXT = 3;

// The SIMD128 WASM search module (build-wasm.mjs). Instantiated once, at
// import time, so run() stays synchronous; null when it cannot be built.
const WASM_B64 = 'AGFzbQEAAAABCgFgBX9/f39/AX8DAgEABQUBAUCAQAcTAgZtZW1vcnkCAAZzZWFyY2gAAAr6CQH3CQINfwx7QX/9ESEaQQH9ESEbIAL9ESEcIANBAWr9ESEdQQAhBUEAIQYgBCEHIAdBfzYCACAHQX82AghBACEMAkADQCAMIAJODQEgDCADTg0BIAAgDEECdGooAgAgASAMQQJ0aigCAEcNASAMQQFqIQwMAAsLIAcgDDYCBCAMIAJGIAwgA0ZxBEBBAA8LA0AgBUEBaiEFIAYgBUECamohBiAEIAYgBWpBA2pBAnRqIQogCj8AQYCABGxLBEAgCj8AQYCABGxrQf//A2pBEHZBgAJqIQsgC0AAQX9GBEBBfw8LCyAEIAZBAnRqIQcgByAFQQJqQQJ0a0EEaiEIIAdBfzYCACAHIAVBAmpBAnRqQX82AgBBACAFa/0R/QwAAAAAAgAAAAQAAAAGAAAA/a4BIRRBACEJAkADQCAJQQNqIAVKDQEgCCAJQQFrQQJ0av0AAgAhEiAIIAlBAnRq/QACACETIBIgG/2uASEWIBIgGv04IRcgFyASIBz9Of1OIRcgFiAaIBf9UiEYIBMgFP2xASEXIBMgGv04IRYgFiAXIB39Of1OIRcgEyAaIBf9UiEZIBggGf24ASEVQQAgBWsgCUECbGohDiAHQQRqIAlBAnRqIQ8gFf0bACEMIAxBf0YEQCAPQX82AgAFIAwgDmshDQJAA0AgDCACTg0BIA0gA04NASAAIAxBAnRqKAIAIAEgDUECdGooAgBHDQEgDEEBaiEMIA1BAWohDQwACwsgDyAMNgIAIAwgAkYEQCANIANGBEAgBQ8LCwsgDkECaiEOIA9BBGohDyAV/RsBIQwgDEF/RgRAIA9BfzYCAAUgDCAOayENAkADQCAMIAJODQEgDSADTg0BIAAgDEECdGooAgAgASANQQJ0aigCAEcNASAMQQFqIQwgDUEBaiENDAALCyAPIAw2AgAgDCACRgRAIA0gA0YEQCAFDwsLCyAOQQJqIQ4gD0EEaiEPIBX9GwIhDCAMQX9GBEAgD0F/NgIABSAMIA5rIQ0CQANAIAwgAk4NASANIANODQEgACAMQQJ0aigCACABIA1BAnRqKAIARw0BIAxBAWohDCANQQFqIQ0MAAsLIA8gDDYCACAMIAJGBEAgDSADRgRAIAUPCwsLIA5BAmohDiAPQQRqIQ8gFf0bAyEMIAxBf0YEQCAPQX82AgAFIAwgDmshDQJAA0AgDCACTg0BIA0gA04NASAAIAxBAnRqKAIAIAEgDUECdGooAgBHDQEgDEEBaiEMIA1BAWohDQwACwsgDyAMNgIAIAwgAkYEQCANIANGBEAgBQ8LCwsgDkECaiEOIA9BBGohDyAU/QwIAAAACAAAAAgAAAAIAAAA/a4BIRQgCUEEaiEJDAALCwJAA0AgCSAFSg0BIAggCUEBa0ECdGooAgAhECAIIAlBAnRqKAIAIRFBACAFayAJQQJsaiEOQX8hDCAQQX9HIBAgAkhxBEAgEEEBaiEMCyARQX9HIBEgDmsgA0xxIBEgDEpxBEAgESEMCyAHQQRqIAlBAnRqIQ8gDEF/RgRAIA9BfzYCAAUgDCAOayENAkADQCAMIAJODQEgDSADTg0BIAAgDEECdGooAgAgASANQQJ0aigCAEcNASAMQQFqIQwgDUEBaiENDAALCyAPIAw2AgAgDCACRgRAIA0gA0YEQCAFDwsLCyAJQQFqIQkMAAsLDAALQX8L';
let wasm = null;
try {
  const bytes = Uint8Array.from(atob(WASM_B64), (c) => c.charCodeAt(0));
  wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
} catch {
  wasm = null;
}

/**
 * Myers's greedy search on the id arrays A (n) and B (m), pure JS.
 * Returns { D, rows }: rows[d] is an Int32Array(2d+1), V[d][k] at index k+d.
 */
function myersJS(A, B, n, m) {
  const rows = [];
  let row = new Int32Array(1);
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  row[0] = x;
  rows.push(row);
  if (x === n && x === m) return { D: 0, rows };
  for (let d = 1; ; d++) {
    const prev = rows[d - 1];
    row = new Int32Array(2 * d + 1);
    {
      const k = -d;
      const b = prev[0];
      let xv = -1;
      if (b !== -1 && b - k <= m) xv = b;
      if (xv !== -1) {
        let y = xv - k;
        while (xv < n && y < m && A[xv] === B[y]) { xv++; y++; }
        row[0] = xv;
        if (xv === n && y === m) { rows.push(row); return { D: d, rows }; }
      } else row[0] = -1;
    }
    for (let j = 1; j < d; j++) {
      const k = -d + 2 * j;
      const a = prev[2 * j - 2];
      const b = prev[2 * j];
      const canR = a !== -1 && a < n;
      const canA = b !== -1 && b - k <= m;
      if (!canR && !canA) { row[k + d] = -1; continue; }
      const byDel = canR ? a + 1 : -1;
      const byIns = canA ? b : -1;
      let xv = byDel >= byIns ? byDel : byIns;
      let y = xv - k;
      while (xv < n && y < m && A[xv] === B[y]) { xv++; y++; }
      row[k + d] = xv;
      if (xv === n && y === m) { rows.push(row); return { D: d, rows }; }
    }
    {
      const k = d;
      const a = prev[2 * d - 2];
      let xv = -1;
      if (a !== -1 && a < n) xv = a + 1;
      if (xv !== -1) {
        let y = xv - k;
        while (xv < n && y < m && A[xv] === B[y]) { xv++; y++; }
        row[2 * d] = xv;
        if (xv === n && y === m) { rows.push(row); return { D: d, rows }; }
      } else row[2 * d] = -1;
    }
    rows.push(row);
  }
}

/**
 * The WASM search on the id arrays A (n) and B (m). Returns
 * { D, getV } with getV(d, k) = V[d][k], or null when it cannot run.
 */
function myersWasm(A, B, n, m) {
  if (wasm === null) return null;
  try {
    const mem = wasm.memory;
    const aPtr = 0;
    const bPtr = (n * 4 + 15) & ~15;
    const tracePtr = (bPtr + m * 4 + 15) & ~15;
    const needBytes = tracePtr + 65536;
    if (mem.buffer.byteLength < needBytes) {
      const pages = Math.ceil((needBytes - mem.buffer.byteLength) / 65536);
      if (mem.grow(pages) === -1) return null;
    }
    new Uint32Array(mem.buffer, aPtr, n).set(A);
    new Uint32Array(mem.buffer, bPtr, m).set(B);
    const D = wasm.search(aPtr, bPtr, n, m, tracePtr);
    if (D < 0) return null;
    const trace = new Int32Array(mem.buffer);
    const base = tracePtr >> 2;
    return { D, getV: (d, k) => trace[base + ((d * d + 5 * d) >> 1) + 1 + ((k + d) >> 1)] };
  } catch {
    return null;
  }
}

/**
 * Backtrack a search into runs [{kind, count}] in forward order, over the
 * trimmed middle (n/m lines). getV(d, k) = V[d][k]; kind: 0 keep, 1 delete,
 * 2 insert. The choice at each step is recomputed from the stored V values
 * with the same validity checks and tie-break as the forward search, so the
 * path it rebuilds is the forward search's own path.
 */
function backtrack(getV, n, m, D) {
  const ops = [];
  let x = n, y = m;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const a = getV(d - 1, k - 1);
    const b = getV(d - 1, k + 1);
    const canR = a !== -1 && a < n;
    const canA = b !== -1 && b - k <= m;
    const byDel = canR ? a + 1 : -1;
    const byIns = canA ? b : -1;
    if (byDel >= byIns) {
      // Deletion of old line a; the snake ran from (a+1, a+1-k) to (x, y).
      if (x > a + 1) ops.push([KEEP, x - (a + 1)]);
      ops.push([DEL, 1]);
      x = a; y = a - (k - 1);
    } else {
      // Insertion of new line b-k-1; the snake ran from (b, b-k) to (x, y).
      if (x > b) ops.push([KEEP, x - b]);
      ops.push([INS, 1]);
      x = b; y = b - (k + 1);
    }
  }
  if (x > 0) ops.push([KEEP, x]); // the d = 0 snake
  ops.reverse();
  // Merge consecutive runs of one kind.
  const runs = [];
  for (const [kind, count] of ops) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** The middle's runs, by the WASM search when it runs, else the JS search. */
function diffMiddle(A, B, n, m) {
  const w = myersWasm(A, B, n, m);
  if (w !== null) return backtrack(w.getV, n, m, w.D);
  const { D, rows } = myersJS(A, B, n, m);
  return backtrack((d, k) => {
    const row = rows[d];
    const i = k + d;
    return i >= 0 && i < row.length ? row[i] : -1;
  }, n, m, D);
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  // A text's lines are its split parts; the empty text has no lines, "\n"
  // has one empty line, and a last part of "" after a trailing "\n" is no line.
  const pA = input.old.split('\n');
  const pB = input.new.split('\n');
  const n = pA.length - (pA[pA.length - 1] === '' ? 1 : 0);
  const m = pB.length - (pB[pB.length - 1] === '' ? 1 : 0);
  const oldEndsNL = input.old.endsWith('\n');
  const newEndsNL = input.new.endsWith('\n');

  // Intern every line's text to a small id: equality of ids is equality of
  // lines. Only a last line can lack its "\n", so a bare last line gets a
  // fresh id (shared by both texts' last lines when they are the same bare
  // text), which keeps it distinct from the same text with a newline.
  const ids = new Map();
  let nextId = 0;
  const A = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let id = ids.get(pA[i]);
    if (id === undefined) { id = nextId++; ids.set(pA[i], id); }
    A[i] = id;
  }
  const B = new Uint32Array(m);
  for (let i = 0; i < m; i++) {
    let id = ids.get(pB[i]);
    if (id === undefined) { id = nextId++; ids.set(pB[i], id); }
    B[i] = id;
  }
  if ((!oldEndsNL && n > 0) || (!newEndsNL && m > 0)) {
    if (!oldEndsNL && !newEndsNL && A[n - 1] === B[m - 1]) {
      const id = nextId++;
      A[n - 1] = id;
      B[m - 1] = id;
    } else {
      if (!oldEndsNL) A[n - 1] = nextId++;
      if (!newEndsNL) B[m - 1] = nextId++;
    }
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const nMid = n - prefix - suffix, mMid = m - prefix - suffix;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  if (nMid > 0 || mMid > 0) {
    runs.push(...diffMiddle(A.subarray(prefix, prefix + nMid), B.subarray(prefix, prefix + mMid), nMid, mMid));
  }
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0, p = 0, deleted = 0, inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) { o += count; p += count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) { c.dels += count; o += count; deleted += count; }
    else { c.ins += count; p += count; inserted += count; }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  // The patch, written piece by piece so no line string is built twice: a
  // line is its split part plus its "\n", and a line with no newline is
  // written with one and followed by a line "%".
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const nl = (i, count, endsNL) => (i < count - 1 || endsNL ? '\n' : '\n%\n');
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
      for (; at < c.o; at++) out.push('=', pA[at], nl(at, n, oldEndsNL));
      for (let i = 0; i < c.dels; i++) { const li = c.o + i; out.push('-', pA[li], nl(li, n, oldEndsNL)); }
      for (let i = 0; i < c.ins; i++) { const li = c.p + i; out.push('+', pB[li], nl(li, m, newEndsNL)); }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push('=', pA[at], nl(at, n, oldEndsNL));
  }
  return out.join('');
}
