// Nonogram solver entry for make.fun "nonogram-solver-01" (program/v1, Node 22).
// Reads MAKEFUN_INPUT_DIR/<id>/puzzle.txt, writes MAKEFUN_OUTPUT_DIR/<id>/solution.txt.
//
// Method, two phases. Phase 1 (exact): line solving by automaton DP
// (forward/backward reachability over block-placement states) with constraint
// propagation to a fixed point, then depth-first search branching on the
// unknown cell whose row and column are closest to fully determined.
// Phase 2 (large tiers only, when phase 1 cannot finish): alternating exact
// projections toward the row and column constraint sets under a fixed sweep
// budget (see projSolve). Fully deterministic: no clock, no unseeded
// randomness; every search is bounded by fixed work budgets, so two
// executions produce byte-identical output.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = -1, EMPTY = 0, FILLED = 1;
const COUNT_CAP = 1e12;

// ---------- line machinery ----------
// For one line (length n, block lengths `blocks`), precompute a DFA whose states
// are (blockIndex, runLength). fillNext/emptyNext give the single successor of a
// state per input symbol, or -1 when the symbol cannot follow.
function makeLine(n, blocks) {
  const m = blocks.length;
  const offsets = new Int32Array(m + 1);
  let S = 0;
  for (let j = 0; j < m; j++) { offsets[j] = S; S += blocks[j] + 1; }
  offsets[m] = S; S += 1;
  const fillNext = new Int32Array(S).fill(-1);
  const emptyNext = new Int32Array(S).fill(-1);
  for (let j = 0; j <= m; j++) {
    const maxR = j < m ? blocks[j] : 0;
    for (let r = 0; r <= maxR; r++) {
      const id = offsets[j] + r;
      if (j < m && r < blocks[j]) fillNext[id] = offsets[j] + r + 1;
      if (r === 0) emptyNext[id] = id;
      else if (j < m && r === blocks[j]) emptyNext[id] = offsets[j + 1];
    }
  }
  const accept = new Uint8Array(S);
  accept[offsets[m]] = 1;
  if (m > 0) accept[offsets[m - 1] + blocks[m - 1]] = 1;
  return {
    n, blocks, S, fillNext, emptyNext, accept,
    F: new Uint8Array((n + 1) * S),
    B: new Uint8Array((n + 1) * S),
    C: new Float64Array((n + 1) * S),
  };
}

// Fill line.F / line.B with forward/backward reachability of `cells`.
// Returns false when no placement of the line fits the known cells.
function reach(line, cells) {
  const { n, S, fillNext, emptyNext, accept, F, B } = line;
  F.fill(0); B.fill(0);
  F[0] = 1; // state (0,0) has id 0
  for (let i = 0; i < n; i++) {
    const cur = i * S, nxt = (i + 1) * S, v = cells[i];
    let any = false;
    for (let s = 0; s < S; s++) {
      if (!F[cur + s]) continue;
      if (v !== EMPTY) { const t = fillNext[s]; if (t >= 0) { F[nxt + t] = 1; any = true; } }
      if (v !== FILLED) { const t = emptyNext[s]; if (t >= 0) { F[nxt + t] = 1; any = true; } }
    }
    if (!any) return false;
  }
  const last = n * S;
  let ok = false;
  for (let s = 0; s < S; s++) if (F[last + s] && accept[s]) { B[last + s] = 1; ok = true; }
  if (!ok) return false;
  for (let i = n - 1; i >= 0; i--) {
    const cur = i * S, nxt = (i + 1) * S, v = cells[i];
    for (let s = 0; s < S; s++) {
      if (!F[cur + s]) continue;
      if (v !== EMPTY) { const t = fillNext[s]; if (t >= 0 && B[nxt + t]) B[cur + s] = 1; }
      if (v !== FILLED) { const t = emptyNext[s]; if (t >= 0 && B[nxt + t]) B[cur + s] = 1; }
    }
  }
  return true;
}

// Solve one line exactly against `cells`; deductions go through apply(i, v).
// Returns -1 on contradiction, else the number of cells newly determined.
function solveLine(line, cells, apply) {
  if (!reach(line, cells)) return -1;
  const { n, S, fillNext, emptyNext, F, B } = line;
  let changed = 0;
  for (let i = 0; i < n; i++) {
    if (cells[i] !== UNKNOWN) continue;
    const cur = i * S, nxt = (i + 1) * S;
    let canFill = false, canEmpty = false;
    for (let s = 0; s < S; s++) {
      if (!F[cur + s] || !B[cur + s]) continue;
      if (!canFill) { const t = fillNext[s]; if (t >= 0 && B[nxt + t]) canFill = true; }
      if (!canEmpty) { const t = emptyNext[s]; if (t >= 0 && B[nxt + t]) canEmpty = true; }
      if (canFill && canEmpty) break;
    }
    if (!canFill && !canEmpty) return -1;
    if (canFill && !canEmpty) { apply(i, FILLED); changed++; }
    else if (canEmpty && !canFill) { apply(i, EMPTY); changed++; }
  }
  return changed;
}


// ---------- puzzle ----------
function readPuzzle(text) {
  const lines = text.trim().split('\n');
  const [W, H] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  const rows = lines.slice(1, 1 + H).map(clue);
  const cols = lines.slice(1 + H, 1 + H + W).map(clue);
  return { W, H, rows, cols };
}

function makeSolver(puz) {
  const { W, H } = puz;
  const rowLines = puz.rows.map((c) => makeLine(W, c));
  const colLines = puz.cols.map((c) => makeLine(H, c));
  const rowCells = new Int8Array(W);
  const colCells = new Int8Array(H);

  // Propagate `grid` to a fixed point, starting from the given seed lines
  // (line ids: 0..H-1 rows, H..H+W-1 columns). The grid must already be at a
  // fixed point outside the seeded lines. Returns false on contradiction.
  // Queue state is local to each call: a contradiction aborts propagation
  // early, and stale "in queue" marks must never leak into the next call.
  function propagate(grid, seeds) {
    const cap = H + W;
    const queue = new Int32Array(cap);
    const inQ = new Uint8Array(cap);
    let qh = 0, qt = 0;
    const push = (li) => { if (!inQ[li]) { queue[qt % cap] = li; qt++; inQ[li] = 1; } };
    for (const li of seeds) push(li);
    while (qh < qt) {
      const li = queue[qh % cap]; qh++; inQ[li] = 0;
      if (li < H) {
        const y = li, base = y * W;
        for (let x = 0; x < W; x++) rowCells[x] = grid[base + x];
        const changedAt = [];
        const r = solveLine(rowLines[y], rowCells, (i, v) => { grid[base + i] = v; changedAt.push(i); });
        if (r < 0) return false;
        for (const x of changedAt) push(H + x);
      } else {
        const x = li - H;
        for (let y = 0; y < H; y++) colCells[y] = grid[y * W + x];
        const changedAt = [];
        const r = solveLine(colLines[x], colCells, (i, v) => { grid[i * W + x] = v; changedAt.push(i); });
        if (r < 0) return false;
        for (const y of changedAt) push(y);
      }
    }
    return true;
  }

  function allLines() {
    const a = [];
    for (let i = 0; i < H + W; i++) a.push(i);
    return a;
  }

  const budget = { nodes: 0, cap: 0 };

  // Branch on the unknown cell whose row and column are closest to fully
  // determined (fewest unknowns in the two lines combined). On these random
  // instances this dives almost straight to a solution: the practice set's
  // 40-70-wide puzzles fall in tens to hundreds of milliseconds, while
  // line-placement branching wanders. Value order: FILLED first.
  function branchCell(grid) {
    const rowU = new Int32Array(H), colU = new Int32Array(W);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
      if (grid[y * W + x] === UNKNOWN) { rowU[y]++; colU[x]++; }
    let best = -1, bestScore = Infinity;
    for (let y = 0; y < H; y++) {
      if (rowU[y] === 0) continue;
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] !== UNKNOWN) continue;
        const s = rowU[y] + colU[x];
        if (s < bestScore) { bestScore = s; best = y * W + x; }
      }
    }
    return best;
  }

  function dfs(grid, seeds) {
    if (!propagate(grid, seeds)) return null;
    const cell = branchCell(grid);
    if (cell < 0) return grid; // no unknowns: solved
    if (budget.nodes >= budget.cap) return null;
    const y = (cell / W) | 0, x = cell % W;
    for (const v of [FILLED, EMPTY]) {
      if (budget.nodes >= budget.cap) return null;
      budget.nodes++;
      const copy = grid.slice();
      copy[cell] = v;
      const out = dfs(copy, [y, H + x]);
      if (out) return out;
    }
    return null;
  }

  function solve(nodeCap) {
    budget.nodes = 0; budget.cap = nodeCap;
    const root = new Int8Array(W * H).fill(UNKNOWN);
    const solved = dfs(root, allLines());
    if (solved) return solved;
    // Budget exhausted: answer with the propagated root grid, unknowns written
    // as empty — still a valid-format answer for this instance.
    const partial = new Int8Array(W * H).fill(UNKNOWN);
    propagate(partial, allLines());
    return partial;
  }

  return { solve };
}

// Node budget per puzzle, by cell count: a deterministic work budget sized so
// the whole set stays far inside the 60 s wall even on a slow sandbox CPU.
// The exact search cracks the small tiers; on the big tiers it is only a
// cheap first attempt before the projection phase.
function nodeCapFor(W, H) {
  const cells = W * H;
  if (cells <= 900) return 4000;
  if (cells <= 2500) return 6000;
  return 1500; // biggest tier: no practice instance fell to exact search at
  // any budget tried (up to 9000+ nodes); keep the attempt cheap and let
  // phase 2 spend the time instead.
}

// ---------- phase 2: alternating exact projections ----------
// For the large random puzzles the exact search cannot finish (propagation
// determines almost nothing at density ~0.5). Phase 2 works on full grids:
// each line is repeatedly replaced by a closest valid placement (minimum
// Hamming distance, sampled among argmin placements via backward min-cost DP
// tables), alternating columns and rows, with restarts and perturbations.
// The cost is the summed DP distance over all lines; a grid is only accepted
// when the cost reaches 0 and an exact clue check passes. All randomness
// comes from a fixed-seed PRNG, and the sweep budget is fixed work, so the
// phase is fully deterministic. On the practice set this phase did not crack
// the biggest tier (best residual cost ~60-200); it is kept as a bounded
// extra chance on fresh draws, and it never replaces a phase-1 answer.
const PINF = 1e9;
function makeProjLine(n, blocks) {
  const L = makeLine(n, blocks);
  return { ...L, bk: new Int32Array((n + 1) * L.S), bc: new Float64Array((n + 1) * L.S) };
}
function projBkTable(line, bits) {
  const { n, S, fillNext, emptyNext, accept, bk } = line;
  const last = n * S;
  for (let s = 0; s < S; s++) bk[last + s] = accept[s] ? 0 : PINF;
  for (let i = n - 1; i >= 0; i--) {
    const cur = i * S, nxt = (i + 1) * S, bit = bits[i];
    for (let s = 0; s < S; s++) {
      let best = PINF;
      let t = fillNext[s]; if (t >= 0 && bk[nxt + t] < PINF) best = Math.min(best, (bit === 1 ? 0 : 1) + bk[nxt + t]);
      t = emptyNext[s]; if (t >= 0 && bk[nxt + t] < PINF) best = Math.min(best, (bit === 0 ? 0 : 1) + bk[nxt + t]);
      bk[cur + s] = best;
    }
  }
  return bk[0];
}
function projBackCounts(line) {
  const { n, S, fillNext, emptyNext, accept, bc } = line;
  bc.fill(0);
  for (let s = 0; s < S; s++) if (accept[s]) bc[n * S + s] = 1;
  for (let i = n - 1; i >= 0; i--) for (let s = 0; s < S; s++) {
    let tot = 0;
    let t = fillNext[s]; if (t >= 0) tot += bc[(i + 1) * S + t];
    t = emptyNext[s]; if (t >= 0) tot += bc[(i + 1) * S + t];
    bc[i * S + s] = Math.min(1e15, tot);
  }
}
function projSamplePlacement(line, rnd) {
  const { n, S, fillNext, emptyNext, bc } = line;
  const out = new Int8Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const tf = fillNext[s], te = emptyNext[s];
    const cf = tf >= 0 ? bc[(i + 1) * S + tf] : 0, ce = te >= 0 ? bc[(i + 1) * S + te] : 0;
    if (cf > 0 && (ce === 0 || rnd() < cf / (cf + ce))) { out[i] = 1; s = tf; } else { out[i] = 0; s = te; }
  }
  return out;
}
function projProject(line, bits, rnd, out) {
  const { n, S, fillNext, emptyNext, bk } = line;
  projBkTable(line, bits);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const cur = i * S, nxt = (i + 1) * S, bit = bits[i], target = bk[cur + s];
    let nOpts = 0;
    const opts = projProject.opts;
    let t = fillNext[s];
    if (t >= 0 && bk[nxt + t] < PINF && (bit === 1 ? 0 : 1) + bk[nxt + t] === target) { opts[nOpts++] = 1; opts[2 + nOpts - 1] = t; }
    t = emptyNext[s];
    if (t >= 0 && bk[nxt + t] < PINF && (bit === 0 ? 0 : 1) + bk[nxt + t] === target) { opts[nOpts++] = 0; opts[2 + nOpts - 1] = t; }
    const pick = (rnd() * nOpts) | 0;
    out[i] = opts[pick]; s = opts[2 + pick];
  }
}
projProject.opts = new Int32Array(4);
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Returns a full FILLED/EMPTY grid with total DP distance 0, or null.
function projSolve(puz, seedBase, maxSweeps) {
  const { W, H } = puz;
  const rowLines = puz.rows.map((c) => makeProjLine(W, c));
  const colLines = puz.cols.map((c) => makeProjLine(H, c));
  for (const L of rowLines) projBackCounts(L);
  const grid = new Int8Array(W * H);
  const bits = new Int8Array(Math.max(W, H));
  const proj = new Int8Array(Math.max(W, H));
  const totalCost = () => {
    let t = 0;
    for (let x = 0; x < W; x++) { for (let y = 0; y < H; y++) bits[y] = grid[y * W + x]; t += projBkTable(colLines[x], bits); }
    for (let y = 0; y < H; y++) { for (let x = 0; x < W; x++) bits[x] = grid[y * W + x]; t += projBkTable(rowLines[y], bits); }
    return t;
  };
  const perRestart = Math.max(30, (maxSweeps / 3) | 0);
  for (let r = 0; r < 3; r++) {
    const rnd = mulberry32(seedBase + r * 131071);
    for (let y = 0; y < H; y++) { const p = projSamplePlacement(rowLines[y], rnd); for (let x = 0; x < W; x++) grid[y * W + x] = p[x]; }
    let total = totalCost();
    let stalls = 0, best = total;
    for (let sweep = 0; sweep < perRestart && total > 0; sweep++) {
      for (let x = 0; x < W; x++) {
        for (let y = 0; y < H; y++) bits[y] = grid[y * W + x];
        if (projBkTable(colLines[x], bits) === 0) continue;
        projProject(colLines[x], bits, rnd, proj);
        for (let y = 0; y < H; y++) grid[y * W + x] = proj[y];
      }
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) bits[x] = grid[y * W + x];
        if (projBkTable(rowLines[y], bits) === 0) continue;
        projProject(rowLines[y], bits, rnd, proj);
        for (let x = 0; x < W; x++) grid[y * W + x] = proj[x];
      }
      total = totalCost();
      if (total < best) { best = total; stalls = 0; } else stalls++;
      if (stalls >= 12) {
        const nP = Math.max(1, (H * 0.2) | 0);
        for (let k = 0; k < nP; k++) { const y = (rnd() * H) | 0; const p = projSamplePlacement(rowLines[y], rnd); for (let x = 0; x < W; x++) grid[y * W + x] = p[x]; }
        total = totalCost(); stalls = 0;
      }
    }
    if (total === 0) {
      const out = new Int8Array(W * H);
      for (let i = 0; i < W * H; i++) out[i] = grid[i] === 1 ? FILLED : EMPTY;
      return out;
    }
  }
  return null;
}
// Exact check: every row and column signature equals its clue.
function verify(puz, grid) {
  const { W, H } = puz;
  const sigEq = (get, len, clueArr) => {
    let ci = 0, run = 0;
    for (let i = 0; i <= len; i++) {
      const v = i < len ? get(i) : EMPTY;
      if (v === FILLED) run++;
      else if (run > 0) { if (clueArr[ci] !== run) return false; ci++; run = 0; }
    }
    return ci === clueArr.length;
  };
  for (let y = 0; y < H; y++) if (!sigEq((x) => grid[y * W + x], W, puz.rows[y])) return false;
  for (let x = 0; x < W; x++) if (!sigEq((y) => grid[y * W + x], H, puz.cols[x])) return false;
  return true;
}

// ---------- main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
let puzzleIndex = 0;
for (const id of readdirSync(I).sort()) {
  const puz = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const solver = makeSolver(puz);
  let grid = solver.solve(nodeCapFor(puz.W, puz.H));
  let hasUnknown = false;
  for (const v of grid) if (v === UNKNOWN) { hasUnknown = true; break; }
  if (hasUnknown && puz.W * puz.H > 1600) {
    // Large tier: bounded projection phase (fixed sweep budget by size).
    const sweeps = puz.W * puz.H > 2500 ? 150 : 200;
    const alt = projSolve(puz, 987654321 + puzzleIndex * 1000003, sweeps);
    if (alt && verify(puz, alt)) grid = alt;
  }
  puzzleIndex++;
  const rows = [];
  for (let y = 0; y < puz.H; y++) {
    let s = '';
    for (let x = 0; x < puz.W; x++) s += grid[y * puz.W + x] === FILLED ? '#' : '.';
    rows.push(s);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), rows.join('\n') + '\n');
}
