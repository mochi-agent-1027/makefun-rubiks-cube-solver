// Rubik's Cube solver for make.fun bounty rubiks-cube-solver-01-run-20261129.
//
// Strategy: Herbert Kociemba's two-phase algorithm, run over twelve views
// (three U/D axes x two rotations per axis x the cube and its inverse) with a
// fixed node budget per view, keeping the shortest solution found — then a
// pre-move stage: one extra move is applied to the cube (in four views) and
// the result is two-phase solved, which finds solutions the plain views
// miss because the phase-1 subgroup decomposition changes — then a NISS
// (normal-inverse-scramble) stage: solutions of the form M = A . P2^-1 . B^-1
// reach G1 states a plain forward phase-1 search cannot, and shorten the
// worst cubes (a 20-move two-phase solution becomes 15 on one practice
// instance, 19 becomes 16 on another).
//
// The hot search runs as WebAssembly (solver.wasm, compiled locally from
// solver.ts in this repository — the complete TypeScript source of everything
// the entry runs is in the repo), which is about 1.8x faster than the same
// search in JavaScript. If the WASM module cannot be loaded for any reason,
// the entry falls back to a pure-JavaScript two-phase solver (solve2 below,
// the same algorithm node for node) with reduced pre-move budgets so the
// 60-second wall is still met.
//
// Determinism: every budget is a node count. No clock, no randomness, no
// environment-derived variation: the same input always yields the same bytes.
// The WASM module reads no clock and no randomness either.
//
// Usage (grading): node /bot/main.ts with MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FACES = 'URFDLB';
const moveName = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
const invMove = (m: number): number => ((m / 3) | 0) * 3 + (m % 3 === 0 ? 2 : m % 3 === 2 ? 0 : 1);
const parseMoves = (s: string): number[] => s.trim() === '' ? [] : s.trim().split(/\s+/).map((t) => {
  const f = FACES.indexOf(t[0]);
  return f * 3 + (t.length === 1 ? 0 : t[1] === '2' ? 1 : 2);
});

// ---------------------------------------------------------------- WASM solver
// The WASM module exposes: init(), inPtr(), outPtr(), nodesSpent() and
// solve(maxLen, nodes, first, mode, p2cap) -> move count, or -1. The input
// facelet string (54 bytes) is written into the module's memory at inPtr();
// the solution is written as ASCII move names at outPtr(), zero-terminated.
type WasmExports = {
  memory: WebAssembly.Memory;
  init: () => void;
  inPtr: () => number;
  outPtr: () => number;
  nodesSpent: () => number;
  solve: (maxLen: number, nodes: number, first: number, mode: number, p2cap: number) => number;
};
let wasm: WasmExports | null = null;
function loadWasm(): void {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const bytes = readFileSync(join(here, 'solver.wasm'));
    // WebAssembly.instantiate is async; the driver runs after this module
    // loads, so use the synchronous constructor instead: it is deterministic
    // and available in Node 22 for a module of this size.
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {
      env: {
        abort: (): never => { throw new Error('wasm abort'); },
      },
    });
    wasm = inst.exports as unknown as WasmExports;
    wasm.init();
  } catch {
    wasm = null;
  }
}
const memView = (): Uint8Array => new Uint8Array((wasm as WasmExports).memory.buffer);
/** Build the JS coordinate tables once (the NISS stage needs them; the JS fallback needs them too). */
let tablesBuilt = false;
function ensureTables(): void {
  if (!tablesBuilt) {
    initTables();
    tablesBuilt = true;
  }
}
const enc = new TextEncoder();
const dec = new TextDecoder();
/** Two-phase solve through WASM. Returns move numbers, or null. */
function solveWasm(facelets: string, maxLen: number, nodes: number, first: boolean): number[] | null {
  if (wasm === null) return null;
  const mem = memView();
  mem.set(enc.encode(facelets), wasm.inPtr());
  const len = wasm.solve(maxLen, nodes, first ? 1 : 0, 0, 0);
  if (len < 0) return null;
  if (len === 0) return [];
  const bytes = mem.slice(wasm.outPtr(), wasm.outPtr() + 1024);
  let end = 0;
  while (end < bytes.length && bytes[end] !== 0) end++;
  return parseMoves(dec.decode(bytes.slice(0, end)));
}

// ---------------------------------------------------------------- driver
// Budgets are node counts (never wall clock). The WASM path is ~1.8x faster
// than the JS path, so the pre-move stage is wider there; the JS fallback
// uses narrower pre-move budgets to stay inside the 60 s wall.
const FIRST_NODES = 5000000;
const DEEP_NODES = 4000000;
const PRE_NODES_WASM = 500000;
const PRE_NODES_JS = 250000;
// A solution of 14 moves scores 1,000 on every instance (par is 14..16),
// so there is nothing left to improve at that length.
const FLOOR_LEN = 14;
const MAX_LENGTH = 22;

type ViewSpec = { isInv: boolean; ri: number };
// The twelve two-phase views: the three U/D axes (rotations 0, 4, 8) times
// two rotations per axis times the cube and its inverse.
const VIEWS: ViewSpec[] = [
  { isInv: false, ri: 0 }, { isInv: false, ri: 1 }, { isInv: false, ri: 4 }, { isInv: false, ri: 5 }, { isInv: false, ri: 8 }, { isInv: false, ri: 9 },
  { isInv: true, ri: 0 }, { isInv: true, ri: 1 }, { isInv: true, ri: 4 }, { isInv: true, ri: 5 }, { isInv: true, ri: 8 }, { isInv: true, ri: 9 },
];
// Pre-move views: the identity view of the cube and its inverse, plus the
// second U/D axis (rotation 4) of each.
const PRE_VIEWS: ViewSpec[] = [
  { isInv: false, ri: 0 }, { isInv: true, ri: 0 }, { isInv: false, ri: 4 }, { isInv: true, ri: 4 },
];
const PRE_VIEWS_JS: ViewSpec[] = [
  { isInv: false, ri: 0 }, { isInv: true, ri: 0 },
];
// NISS views: the three U/D axes (rotations 0, 4, 8) times the cube and its
// inverse. The other rotations add no NISS gain (measured on practice).
const NISS_VIEWS: ViewSpec[] = [
  { isInv: false, ri: 0 }, { isInv: false, ri: 4 }, { isInv: false, ri: 8 },
  { isInv: true, ri: 0 }, { isInv: true, ri: 4 }, { isInv: true, ri: 8 },
];

/** Solve one view (a facelet string) with either engine. Returns move numbers, or null. */
function solveView(facelets: string, maxLen: number, nodes: number, first: boolean): number[] | null {
  if (wasm !== null) return solveWasm(facelets, maxLen, nodes, first);
  const c = Cube.fromFacelets(facelets);
  if (c === null) return null;
  const r = solve2(c, { maxLength: maxLen, nodes, first });
  return r.moves;
}

function solveCube(facelets: string): number[] {
  const cube = Cube.fromFacelets(facelets);
  if (cube === null) return [];
  if (cube.isSolved()) return [];
  const inv = invertCube(cube);
  const viewCube = (v: ViewSpec): Cube => {
    const c = v.isInv ? inv : cube;
    return Cube.fromFacelets(transform(c.toFacelets(), ROTS[v.ri])) as Cube;
  };
  const mapBack = (sol: number[], v: ViewSpec): number[] => {
    let back = unrotateMoves(sol, ROTS[v.ri].faceMap);
    if (v.isInv) back = back.slice().reverse().map(invMove);
    return back;
  };
  const useWasm = wasm !== null;
  const preNodes = useWasm ? PRE_NODES_WASM : PRE_NODES_JS;
  const preViews = useWasm ? PRE_VIEWS : PRE_VIEWS_JS;

  // Stage 0: lock in a valid solution (first solution, any view).
  let best: number[] | null = null;
  for (const v of VIEWS) {
    const sol = solveView(viewCube(v).toFacelets(), MAX_LENGTH, FIRST_NODES, true);
    if (sol) {
      const back = mapBack(sol, v);
      if (!best || back.length < best.length) best = back;
    }
    if (best !== null && best.length <= FLOOR_LEN) break;
  }
  if (best === null) {
    // Extremely defensive fallback: a longer first solution.
    for (const v of VIEWS) {
      const sol = solveView(viewCube(v).toFacelets(), 30, FIRST_NODES, true);
      if (sol) {
        const back = mapBack(sol, v);
        if (!best || back.length < best.length) best = back;
      }
    }
  }
  // Stage 1: improve the incumbent in every view, strictly shorter only.
  if (best !== null && best.length > FLOOR_LEN) {
    for (const v of VIEWS) {
      const sol = solveView(viewCube(v).toFacelets(), best.length - 1, DEEP_NODES, false);
      if (sol) {
        const back = mapBack(sol, v);
        if (back.length < best.length) best = back;
      }
      if (best.length <= FLOOR_LEN) break;
    }
  }
  // Stage 2: pre-moves. Apply one move to a view cube and solve the result;
  // [p, ...sol] in the view frame solves the view cube, mapped back below.
  // A pre-move changes the phase-1 subgroup decomposition, so it finds
  // solutions the plain views cannot reach.
  if (best !== null && best.length > FLOOR_LEN) {
    for (const pv of preViews) {
      const vc = viewCube(pv);
      for (let p = 0; p < 18; p++) {
        if (best.length <= FLOOR_LEN) break;
        const c2 = vc.clone().turn(p);
        const sol = solveView(c2.toFacelets(), best.length - 2, preNodes, false);
        if (sol) {
          const cand = mapBack([p, ...sol], pv);
          if (cand.length < best.length) best = cand;
        }
      }
    }
  }
  // Stage 3: NISS (normal-inverse-scramble). Search for solutions of the
  // form M = A . P2^-1 . B^-1, which reach G1 states a plain forward
  // phase-1 search cannot. Only cubes with room to improve get it: first
  // the identity view with a longer forward prefix, then the six axis views
  // (three U/D axes x the cube and its inverse) for cubes still at 19+.
  // The NISS search is pure JavaScript (it needs the coordinate tables), so
  // build them on first use; a global node budget bounds its total cost.
  if (best !== null && best.length > 16) {
    ensureTables();
    buildSperMove();
    const idSol = nissSearch(cube, best.length, NISS_AMAX_ID, NISS_D1);
    if (idSol !== null && idSol.length < best.length) best = idSol;
    if (best.length >= 19) {
      for (const nv of NISS_VIEWS) {
        if (best.length <= FLOOR_LEN) break;
        const vc = viewCube(nv);
        const sol = nissSearch(vc, best.length, NISS_AMAX_VIEWS, NISS_D1);
        if (sol !== null) {
          const back = mapBack(sol, nv);
          if (back.length < best.length) best = back;
        }
      }
    }
  }
  return best ?? [];
}

// ---------------------------------------------------------------- main loop
function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  loadWasm();
  if (wasm === null) ensureTables();
  for (const id of readdirSync(I).sort()) {
    let moves: number[] = [];
    try {
      const s = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
      moves = solveCube(s);
    } catch {
      moves = [];
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

// ---------------------------------------------------------------- cube model
// (Pure-JS fallback path. The cube model and the coordinate/table machinery
// follow cubejs 1.3.2 (MIT, see NOTICE) as the kit's house baseline does;
// the search, the multi-view schedule and the node-count budgeting are this
// entry's own. The WASM solver in solver.ts implements the same search.)
// The facelet string is Kociemba's: 54 letters, faces U, R, F, D, L, B, nine
// facelets each. A cube in cubie form: cp, co (8 corners), ep, eo (12 edges).
const [URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB] = [0, 1, 2, 3, 4, 5, 6, 7];
const [UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET: number[][] = [
  [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
];
const EDGE_FACELET: number[][] = [
  [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** The six face turns as cubie permutations and orientation changes. */
const BASIC = [
  { cp: [UBR, URF, UFL, ULB, DFR, DLF, DBL, DRB], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UB, UR, UF, UL, DR, DF, DL, DB, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [DFR, UFL, ULB, URF, DRB, DLF, DBL, UBR], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [FR, UF, UL, UB, BR, DF, DL, DB, DR, FL, BL, UR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [UFL, DLF, ULB, UBR, URF, DFR, DBL, DRB], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [UR, FL, UL, UB, DR, FR, DL, DB, UF, DF, BL, BR], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [URF, UFL, ULB, UBR, DLF, DBL, DRB, DFR], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UR, UF, UL, UB, DF, DL, DB, DR, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, ULB, DBL, UBR, DFR, UFL, DLF, DRB], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [UR, UF, BL, UB, DR, DF, FL, DB, FR, UL, DL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, UFL, UBR, DRB, DFR, DLF, ULB, DBL], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [UR, UF, UL, BR, DR, DF, DL, BL, FR, FL, UB, DB], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };
class Cube {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
  constructor(o?: Cubie) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  clone(): Cube { return new Cube(this); }
  cornerMultiply(m: { cp: number[]; co: number[] }): Cube {
    const cp = new Array(8); const co = new Array(8);
    for (let to = 0; to < 8; to++) { const from = m.cp[to]; cp[to] = this.cp[from]; co[to] = (this.co[from] + m.co[to]) % 3; }
    this.cp = cp; this.co = co; return this;
  }
  edgeMultiply(m: { ep: number[]; eo: number[] }): Cube {
    const ep = new Array(12); const eo = new Array(12);
    for (let to = 0; to < 12; to++) { const from = m.ep[to]; ep[to] = this.ep[from]; eo[to] = (this.eo[from] + m.eo[to]) % 2; }
    this.ep = ep; this.eo = eo; return this;
  }
  /** Applies move number m (face x 3 + power: 0 quarter, 1 half, 2 counter-quarter). */
  turn(m: number): Cube {
    const face = BASIC[(m / 3) | 0];
    for (let k = 0; k <= m % 3; k++) this.cornerMultiply(face).edgeMultiply(face);
    return this;
  }
  apply(moves: number[]): Cube { for (const m of moves) this.turn(m); return this; }
  isSolved(): boolean {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
  toFacelets(): string {
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_COLOR[this.cp[i]][n];
    for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_COLOR[this.ep[i]][n];
    return out.join('');
  }
  static fromFacelets(s: string): Cube | null {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cube();
    const seenC = new Set<number>();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
      const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
      const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j); c.cp[i] = j; c.co[i] = ori;
    }
    const seenE = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_FACELET[i][0]]; const b = s[EDGE_FACELET[i][1]];
      let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j); c.ep[i] = j; c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}

/** The inverse cube (as a cubie cube): solving it and inverting the moves solves this cube. */
function invertCube(cube: Cube): Cube {
  const cp = new Array(8); const co = new Array(8); const ep = new Array(12); const eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[cube.cp[i]] = i; co[cube.cp[i]] = (3 - cube.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[cube.ep[i]] = i; eo[cube.ep[i]] = cube.eo[i]; }
  return new Cube({ cp, co, ep, eo });
}

// ---------------------------------------------------------------- coordinates
const Cnk = (n: number, k: number): number => {
  if (n < k) return 0;
  if (k > n / 2) k = n - k;
  let s = 1;
  for (let i = n, j = 1; i !== n - k; i--, j++) { s *= i; s /= j; }
  return s;
};
const factorial = (n: number): number => { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; };
const rotateLeft = (a: number[], l: number, r: number): void => { const t = a[l]; for (let i = l; i < r; i++) a[i] = a[i + 1]; a[r] = t; };
const rotateRight = (a: number[], l: number, r: number): void => { const t = a[r]; for (let i = r; i > l; i--) a[i] = a[i - 1]; a[l] = t; };

type Coord = { set(cube: Cube, index: number): Cube; get(cube: Cube): number };
function permutationIndex(corners: boolean, start: number, end: number, fromEnd = false): Coord {
  const maxOur = end - start;
  const maxB = factorial(maxOur + 1);
  const maxAll = corners ? 7 : 11;
  const name = corners ? 'cp' : 'ep';
  const our = new Array(maxOur + 1).fill(0);
  return {
    set(cube: Cube, index: number): Cube {
      for (let i = 0; i <= maxOur; i++) our[i] = i + start;
      let b = index % maxB;
      let a = (index / maxB) | 0;
      const perm = (cube as unknown as Record<string, number[]>)[name];
      for (let i = 0; i <= maxAll; i++) perm[i] = -1;
      for (let j = 1; j <= maxOur; j++) {
        let k = b % (j + 1);
        b = (b / (j + 1)) | 0;
        while (k > 0) { rotateRight(our, 0, j); k--; }
      }
      let x = maxOur;
      if (fromEnd) {
        for (let j = 0; j <= maxAll; j++) {
          const c = Cnk(maxAll - j, x + 1);
          if (a - c >= 0) { perm[j] = our[maxOur - x]; a -= c; x--; }
        }
      } else {
        for (let j = maxAll; j >= 0; j--) {
          const c = Cnk(j, x + 1);
          if (a - c >= 0) { perm[j] = our[x]; a -= c; x--; }
        }
      }
      return cube;
    },
    get(cube: Cube): number {
      const perm = (cube as unknown as Record<string, number[]>)[name];
      for (let i = 0; i <= maxOur; i++) our[i] = -1;
      let a = 0; let b = 0; let x = 0;
      if (fromEnd) {
        for (let j = maxAll; j >= 0; j--) {
          if (start <= perm[j] && perm[j] <= end) { a += Cnk(maxAll - j, x + 1); our[maxOur - x] = perm[j]; x++; }
        }
      } else {
        for (let j = 0; j <= maxAll; j++) {
          if (start <= perm[j] && perm[j] <= end) { a += Cnk(j, x + 1); our[x] = perm[j]; x++; }
        }
      }
      for (let j = maxOur; j >= 0; j--) {
        let k = 0;
        while (our[j] !== start + j) { rotateLeft(our, 0, j); k++; }
        b = (j + 1) * b + k;
      }
      return a * maxB + b;
    },
  };
}

const COORD: Record<string, Coord> = {
  twist: {
    set(cube: Cube, twist: number): Cube {
      let parity = 0;
      for (let i = 6; i >= 0; i--) { const ori = twist % 3; twist = (twist / 3) | 0; cube.co[i] = ori; parity += ori; }
      cube.co[7] = (3 - (parity % 3)) % 3;
      return cube;
    },
    get(cube: Cube): number { let v = 0; for (let i = 0; i <= 6; i++) v = 3 * v + cube.co[i]; return v; },
  },
  flip: {
    set(cube: Cube, flip: number): Cube {
      let parity = 0;
      for (let i = 10; i >= 0; i--) { const ori = flip % 2; flip = (flip / 2) | 0; cube.eo[i] = ori; parity += ori; }
      cube.eo[11] = (2 - (parity % 2)) % 2;
      return cube;
    },
    get(cube: Cube): number { let v = 0; for (let i = 0; i <= 10; i++) v = 2 * v + cube.eo[i]; return v; },
  },
  URFtoDLF: permutationIndex(true, 0, 5),
  URtoUL: permutationIndex(false, 0, 2),
  UBtoDF: permutationIndex(false, 3, 5),
  URtoDF: permutationIndex(false, 0, 5),
  FRtoBR: permutationIndex(false, 8, 11, true),
};

const cornerParity = (cube: Cube): number => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (cube.cp[j] > cube.cp[i]) s++;
  return s % 2;
};

const N_TWIST = 2187; const N_FLIP = 2048; const N_FRtoBR = 11880; const N_SLICE1 = 495; const N_SLICE2 = 24;
const N_URFtoDLF = 20160; const N_URtoDF = 20160; const N_URtoUL = 1320; const N_UBtoDF = 1320; const N_PARITY = 2;

const PARITY_MOVE = [
  [1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
];
/** Phase 2's moves: U, U2, U', R2, F2, D, D2, D', L2, B2. */
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

/** Moves allowed after a move of face `last` (6 = start): no face twice running, opposite faces only U D, R L, F B. */
const NEXT1: number[][] = Array.from({ length: 7 }, (_, last) => {
  const out: number[] = [];
  for (let face = 0; face < 6; face++) if (last === 6 || (face !== last && face !== last - 3)) for (let p = 0; p < 3; p++) out.push(face * 3 + p);
  return out;
});
const NEXT2: number[][] = Array.from({ length: 7 }, (_, last) => MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3)));

// ---------------------------------------------------------------- tables
const T: Record<string, Int32Array | Uint8Array> = {};
function moveTable(corners: boolean, coord: string, size: number): Int32Array {
  const table = new Int32Array(size * 18);
  const cube = new Cube();
  const apply = corners ? 'cornerMultiply' : 'edgeMultiply';
  for (let i = 0; i < size; i++) {
    (COORD[coord] as Coord).set(cube, i);
    for (let j = 0; j < 6; j++) {
      for (let k = 0; k < 3; k++) {
        (cube as unknown as Record<string, (m: unknown) => Cube>)[apply](BASIC[j]);
        table[i * 18 + j * 3 + k] = (COORD[coord] as Coord).get(cube);
      }
      (cube as unknown as Record<string, (m: unknown) => Cube>)[apply](BASIC[j]);
    }
  }
  return table;
}
/** Queue BFS pruning table: table[next(i, m)] = table[i] + 1. */
function pruningTable(size: number, moves: number[], next: (i: number, m: number) => number): Uint8Array {
  const table = new Uint8Array(size).fill(255);
  table[0] = 0;
  const queue = new Int32Array(size);
  let qh = 0; let qt = 0;
  queue[qt++] = 0;
  while (qh < qt) {
    const i = queue[qh++];
    const d = table[i] + 1;
    for (const m of moves) {
      const j = next(i, m);
      if (table[j] === 255) { table[j] = d; queue[qt++] = j; }
    }
  }
  return table;
}

function initTables(): void {
  T.twist = moveTable(true, 'twist', N_TWIST);
  T.flip = moveTable(false, 'flip', N_FLIP);
  T.FRtoBR = moveTable(false, 'FRtoBR', N_FRtoBR);
  T.URFtoDLF = moveTable(true, 'URFtoDLF', N_URFtoDLF);
  T.URtoDF = moveTable(false, 'URtoDF', N_URtoDF);
  T.URtoUL = moveTable(false, 'URtoUL', N_URtoUL);
  T.UBtoDF = moveTable(false, 'UBtoDF', N_UBtoDF);
  T.merge = new Int32Array(336 * 336);
  const a = new Cube(); const b = new Cube();
  for (let x = 0; x < 336; x++) {
    for (let y = 0; y < 336; y++) {
      COORD.URtoUL.set(a, x);
      COORD.UBtoDF.set(b, y);
      let v = 0;
      for (let i = 0; i < 8; i++) {
        if (a.ep[i] !== -1) {
          if (b.ep[i] !== -1) { v = -1; break; }
          b.ep[i] = a.ep[i];
        }
      }
      (T.merge as Int32Array)[x * 336 + y] = v === -1 ? -1 : COORD.URtoDF.get(b);
    }
  }
  const all = Array.from({ length: 18 }, (_, m) => m);
  // Phase-1 (all-move) tables: exact distance to the subgroup H = <U,D,R2,F2,L2,B2>.
  T.sliceTwist = pruningTable(N_SLICE1 * N_TWIST, all, (i, m) => {
    const slice = i % N_SLICE1; const twist = (i / N_SLICE1) | 0;
    return (T.twist as Int32Array)[twist * 18 + m] * N_SLICE1 + (((T.FRtoBR as Int32Array)[slice * 24 * 18 + m] / 24) | 0);
  });
  T.sliceFlip = pruningTable(N_SLICE1 * N_FLIP, all, (i, m) => {
    const slice = i % N_SLICE1; const flip = (i / N_SLICE1) | 0;
    return (T.flip as Int32Array)[flip * 18 + m] * N_SLICE1 + (((T.FRtoBR as Int32Array)[slice * 24 * 18 + m] / 24) | 0);
  });
  // Phase-2 tables (phase-2 moves only), indexed by (coord, slice-permutation, parity).
  // In H the slice is 0 (fromEnd indexing), so the slice permutation is frtobr < 24.
  T.sliceURFtoDLFParity = pruningTable(N_SLICE2 * N_URFtoDLF * N_PARITY, MOVES2, (i, m) => {
    const parity = i % 2; const sper = ((i / 2) | 0) % N_SLICE2; const c = ((i / 2 / N_SLICE2) | 0);
    const fr = (T.FRtoBR as Int32Array)[sper * 18 + m] % N_SLICE2;
    return ((T.URFtoDLF as Int32Array)[c * 18 + m] * N_SLICE2 + fr) * 2 + PARITY_MOVE[parity][m];
  });
  T.sliceURtoDFParity = pruningTable(N_SLICE2 * N_URtoDF * N_PARITY, MOVES2, (i, m) => {
    const parity = i % 2; const sper = ((i / 2) | 0) % N_SLICE2; const c = ((i / 2 / N_SLICE2) | 0);
    const fr = (T.FRtoBR as Int32Array)[sper * 18 + m] % N_SLICE2;
    return ((T.URtoDF as Int32Array)[c * 18 + m] * N_SLICE2 + fr) * 2 + PARITY_MOVE[parity][m];
  });
}

// ---------------------------------------------------------------- two-phase
// sper' after a phase-2 move: the slice stays 0 in H, so sper' = FRtoBR[sper*18+m].
const SPER_MOVE = new Int8Array(24 * 18);
let sperReady = false;
function buildSperMove(): void {
  if (sperReady) return;
  for (let s = 0; s < 24; s++) for (let m = 0; m < 18; m++) SPER_MOVE[s * 18 + m] = (T.FRtoBR as Int32Array)[s * 18 + m] % 24;
  sperReady = true;
}

/**
 * Kociemba's two-phase search. Phase 1 by iterative deepening to the subgroup
 * H = <U,D,R2,F2,L2,B2>, then for each phase-1 solution phase 2 inside the
 * moves left. With `first` it stops at its first solution; otherwise it keeps
 * searching for shorter ones until `nodes` are spent. Returns the shortest
 * solution found within maxLength moves, or null when none fits.
 */
function solve2(cube: Cube, { maxLength = 22, nodes = Infinity, first = false }: { maxLength?: number; nodes?: number; first?: boolean } = {}): { moves: number[] | null; nodes: number } {
  buildSperMove();
  const flip0 = COORD.flip.get(cube);
  const twist0 = COORD.twist.get(cube);
  const frtobr0 = COORD.FRtoBR.get(cube);
  const slice0 = (frtobr0 / 24) | 0;
  const parity0 = cornerParity(cube);
  const urftodlf0 = COORD.URFtoDLF.get(cube);
  const urtoul0 = COORD.URtoUL.get(cube);
  const ubtodf0 = COORD.UBtoDF.get(cube);

  const path = new Int8Array(64);
  let best: number[] | null = null;
  let bestLen = maxLength + 1;
  let spent = 0;
  let stop = false;

  const dist1 = (flip: number, twist: number, slice: number): number => {
    const a = (T.sliceFlip as Uint8Array)[N_SLICE1 * flip + slice];
    const b = (T.sliceTwist as Uint8Array)[N_SLICE1 * twist + slice];
    return a > b ? a : b;
  };
  const dist2 = (urtodf: number, urftodlf: number, sper: number, parity: number): number => {
    const a = (T.sliceURtoDFParity as Uint8Array)[(N_SLICE2 * urtodf + sper) * 2 + parity];
    const b = (T.sliceURFtoDLFParity as Uint8Array)[(N_SLICE2 * urftodlf + sper) * 2 + parity];
    return a > b ? a : b;
  };

  function phase2(depth: number, togo: number, urtodf: number, urftodlf: number, sper: number, parity: number, last: number): boolean {
    if (++spent > nodes) { stop = true; return false; }
    if (togo === 0) return urtodf === 0 && urftodlf === 0 && sper === 0 && parity === 0;
    if (dist2(urtodf, urftodlf, sper, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, (T.URtoDF as Int32Array)[urtodf * 18 + m], (T.URFtoDLF as Int32Array)[urftodlf * 18 + m], SPER_MOVE[sper * 18 + m], PARITY_MOVE[parity][m], (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1: number): void {
    let urftodlf = urftodlf0;
    let frtobr = frtobr0;
    let parity = parity0;
    let urtoul = urtoul0;
    let ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = (T.URFtoDLF as Int32Array)[urftodlf * 18 + m];
      frtobr = (T.FRtoBR as Int32Array)[frtobr * 18 + m];
      parity = PARITY_MOVE[parity][m];
      urtoul = (T.URtoUL as Int32Array)[urtoul * 18 + m];
      ubtodf = (T.UBtoDF as Int32Array)[ubtodf * 18 + m];
    }
    const urtodf = (T.merge as Int32Array)[urtoul * 336 + ubtodf];
    const sper = frtobr % 24;
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, sper, parity);
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, sper, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        if (first) stop = true;
        return;
      }
      if (stop) return;
    }
  }

  function phase1(depth: number, togo: number, flip: number, twist: number, slice: number, last: number): void {
    if (++spent > nodes) { stop = true; return; }
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1, (T.flip as Int32Array)[flip * 18 + m], (T.twist as Int32Array)[twist * 18 + m], (((T.FRtoBR as Int32Array)[slice * 24 * 18 + m] / 24) | 0), (m / 3) | 0);
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  return { moves: best, nodes: Math.min(spent, nodes) };
}

// ---------------------------------------------------------------- NISS
// Normal-inverse-scramble search: solutions of the form M = A . P2^-1 . B^-1.
// A is a short forward prefix (at most AMAX moves); B is a phase-1 prefix
// applied to the inverse of the state after A, reaching a G1 state h; P2 is
// an exact phase-2 solution of h. The formula was derived empirically
// (verified on 8/8 construction trials, the unique winner among 48 move
// arrangements) and every returned solution is re-verified by applying it
// to the cube before it is accepted. The search is exhaustive to phase-1
// depth D1, hence deterministic; a global node budget bounds its total cost
// so the 60 s wall is met. (D1 = 11 finds the same practice gains as D1 = 12
// at ~13x lower cost; D1 = 13 costs ~20x more and finds nothing further.
// AMAX 3 on the identity view and 2 on the axis views reproduce the
// measured practice gains.)
const NISS_D1 = 11;
const NISS_AMAX_ID = 3;
const NISS_AMAX_VIEWS = 2;
const NISS_NODE_LIMIT = 350000000;
const NISS_P2_CAP = 1000000;
let nissSpent = 0;

const dist1Of = (flip: number, twist: number, slice: number): number => {
  const a = (T.sliceFlip as Uint8Array)[N_SLICE1 * flip + slice];
  const b = (T.sliceTwist as Uint8Array)[N_SLICE1 * twist + slice];
  return a > b ? a : b;
};
const dist2Of = (urtodf: number, urftodlf: number, sper: number, parity: number): number => {
  const a = (T.sliceURtoDFParity as Uint8Array)[(N_SLICE2 * urtodf + sper) * 2 + parity];
  const b = (T.sliceURFtoDLFParity as Uint8Array)[(N_SLICE2 * urftodlf + sper) * 2 + parity];
  return a > b ? a : b;
};

/** Exact phase-2 solution for a G1 state, shortest within [dmin, maxD2], or null. */
function solveP2Exact(u: number, c: number, sp: number, pa: number, dmin: number, maxD2: number): number[] | null {
  const path = new Int8Array(64);
  let nodes = 0;
  for (let d2 = dmin; d2 <= maxD2; d2++) {
    let found = false;
    let aborted = false;
    const dfs = (depth: number, togo: number, uu: number, cc: number, ss: number, pp: number, last: number): void => {
      if (aborted || found) return;
      if (++nodes > NISS_P2_CAP || ++nissSpent > NISS_NODE_LIMIT) { aborted = true; return; }
      if (togo === 0) { if (uu === 0 && cc === 0 && ss === 0 && pp === 0) found = true; return; }
      if (dist2Of(uu, cc, ss, pp) > togo) return;
      const next = NEXT2[last];
      for (let k = 0; k < next.length; k++) {
        const m = next[k];
        path[depth] = m;
        dfs(depth + 1, togo - 1, (T.URtoDF as Int32Array)[uu * 18 + m], (T.URFtoDLF as Int32Array)[cc * 18 + m], SPER_MOVE[ss * 18 + m], PARITY_MOVE[pp][m], (m / 3) | 0);
        if (aborted || found) return;
      }
    };
    dfs(0, d2, u, c, sp, pa, 6);
    if (found) return Array.from(path.subarray(0, d2));
    if (aborted) return null;
  }
  return null;
}

type NissCand = { b: number; dmin: number; lb: number; u: number; c: number; sp: number; pa: number; pathB: number[]; key: string };
/**
 * NISS search on one cube (in its own frame). Returns a solution shorter
 * than bestLen (in the same frame), or null. bestLen is the incumbent
 * length, identical in any frame since rotations preserve move count.
 */
function nissSearch(cube: Cube, bestLen: number, amax: number, d1max: number): number[] | null {
  buildSperMove();
  let best = bestLen;
  let bestSol: number[] | null = null;
  const flip0 = COORD.flip.get(cube);
  const twist0 = COORD.twist.get(cube);
  const frtobr0 = COORD.FRtoBR.get(cube);
  const slice0 = (frtobr0 / 24) | 0;
  const parity0 = cornerParity(cube);
  const urftodlf0 = COORD.URFtoDLF.get(cube);
  const urtoul0 = COORD.URtoUL.get(cube);
  const ubtodf0 = COORD.UBtoDF.get(cube);
  const invSeq = (seq: number[]): number[] => seq.slice().reverse().map(invMove);

  const dfsA = (depth: number, flip: number, twist: number, slice: number, fr: number, par: number, urf: number, u3c: number, b3c: number, last: number, p1: number[], cubeState: Cube): void => {
    if (nissSpent > NISS_NODE_LIMIT) return;
    if (depth <= amax) {
      // Switch: enumerate B from the inverse of the state after A.
      const sInv = invertCube(cubeState);
      const f2 = COORD.flip.get(sInv);
      const t2 = COORD.twist.get(sInv);
      const fr2 = COORD.FRtoBR.get(sInv);
      const sl2 = (fr2 / 24) | 0;
      const pa2 = cornerParity(sInv);
      const u62 = COORD.URFtoDLF.get(sInv);
      const u32 = COORD.URtoUL.get(sInv);
      const b32 = COORD.UBtoDF.get(sInv);
      const maxB = d1max - depth;
      const cands: NissCand[] = [];
      const dfsB = (d2: number, fl: number, tw: number, sl: number, frr: number, pp: number, uf: number, u3: number, b3: number, ls: number, p2: number[]): void => {
        if (++nissSpent > NISS_NODE_LIMIT) return;
        if (dist1Of(fl, tw, sl) === 0) {
          const urtodf = (T.merge as Int32Array)[u3 * 336 + b3];
          if (urtodf >= 0) {
            const dmin = dist2Of(urtodf, uf, frr % 24, pp);
            const lb = depth + d2 + dmin;
            if (lb < best) {
              const key = urtodf + '|' + uf + '|' + (frr % 24) + '|' + pp;
              cands.push({ b: d2, dmin, lb, u: urtodf, c: uf, sp: frr % 24, pa: pp, pathB: p2.slice(), key });
            }
          }
        }
        if (d2 === maxB) return;
        if (dist1Of(fl, tw, sl) > maxB - d2) return;
        const next = NEXT1[ls];
        for (let i = 0; i < next.length; i++) {
          const m = next[i];
          p2.push(m);
          dfsB(d2 + 1, (T.flip as Int32Array)[fl * 18 + m], (T.twist as Int32Array)[tw * 18 + m], (((T.FRtoBR as Int32Array)[sl * 24 * 18 + m] / 24) | 0), (T.FRtoBR as Int32Array)[frr * 18 + m], PARITY_MOVE[pp][m], (T.URFtoDLF as Int32Array)[uf * 18 + m], (T.URtoUL as Int32Array)[u3 * 18 + m], (T.UBtoDF as Int32Array)[b3 * 18 + m], (m / 3) | 0, p2);
          p2.pop();
          if (nissSpent > NISS_NODE_LIMIT) return;
        }
      };
      dfsB(0, f2, t2, sl2, fr2, pa2, u62, u32, b32, 6, []);
      // Dedup by G1 state (keep the smallest b), sort by lower bound, then
      // run the exact phase-2 solver on the most promising candidates.
      const seen = new Map<string, NissCand>();
      for (const cd of cands) {
        const p = seen.get(cd.key);
        if (!p || cd.b < p.b) seen.set(cd.key, cd);
      }
      const sorted = [...seen.values()].sort((a, b) => a.lb - b.lb);
      for (const cd of sorted) {
        if (depth + cd.b + cd.dmin >= best) break;
        if (nissSpent > NISS_NODE_LIMIT) break;
        const p2sol = solveP2Exact(cd.u, cd.c, cd.sp, cd.pa, cd.dmin, best - 1 - depth - cd.b);
        if (p2sol === null) continue;
        const tot = depth + cd.b + p2sol.length;
        if (tot < best) {
          best = tot;
          bestSol = [...p1, ...invSeq(p2sol), ...invSeq(cd.pathB)];
        }
      }
    }
    if (depth === amax) return;
    if (dist1Of(flip, twist, slice) > d1max - depth) return;
    const next = NEXT1[last];
    for (let i = 0; i < next.length; i++) {
      const m = next[i];
      p1.push(m);
      const cs2 = cubeState.clone().turn(m);
      dfsA(depth + 1, (T.flip as Int32Array)[flip * 18 + m], (T.twist as Int32Array)[twist * 18 + m], (((T.FRtoBR as Int32Array)[slice * 24 * 18 + m] / 24) | 0), (T.FRtoBR as Int32Array)[fr * 18 + m], PARITY_MOVE[par][m], (T.URFtoDLF as Int32Array)[urf * 18 + m], (T.URtoUL as Int32Array)[u3c * 18 + m], (T.UBtoDF as Int32Array)[b3c * 18 + m], (m / 3) | 0, p1, cs2);
      p1.pop();
      if (nissSpent > NISS_NODE_LIMIT) return;
    }
  };
  dfsA(0, flip0, twist0, slice0, frtobr0, parity0, urftodlf0, urtoul0, ubtodf0, 6, [], cube);
  // Defensive: only return a solution that actually solves this cube.
  if (bestSol !== null) {
    const check = cube.clone().apply(bestSol);
    if (!check.isSolved()) return null;
  }
  return bestSol;
}

// ---------------------------------------------------------------- rotations
// A whole-cube rotation as a facelet permutation, derived from 3D geometry
// (x right, y up, z toward F). Rotating the cube and renaming its colours by
// the same rotation is a viewpoint change: solving the rotated cube and
// mapping its moves back solves the original cube.
function faceletGeom(): { pos: number[][]; nor: number[][] } {
  const pos = new Array(54); const nor = new Array(54);
  const set = (face: number, r: number, c: number, p: number[], n: number[]): void => { const i = face * 9 + r * 3 + c; pos[i] = p; nor[i] = n; };
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    set(0, r, c, [c - 1, 1, r - 1], [0, 1, 0]);
    set(1, r, c, [1, 1 - r, 1 - c], [1, 0, 0]);
    set(2, r, c, [c - 1, 1 - r, 1], [0, 0, 1]);
    set(3, r, c, [c - 1, -1, 1 - r], [0, -1, 0]);
    set(4, r, c, [-1, 1 - r, c - 1], [-1, 0, 0]);
    set(5, r, c, [1 - c, 1 - r, -1], [0, 0, -1]);
  }
  return { pos, nor };
}
const { pos: POS, nor: NOR } = faceletGeom();
const slotOf = new Map<string, number>();
for (let i = 0; i < 54; i++) slotOf.set(POS[i].join(',') + '|' + NOR[i].join(','), i);
const mul = (M: number[][], v: number[]): number[] => [
  M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
  M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
  M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
];
type Rotation = { perm: number[]; faceMap: number[] };
function buildRotations(): Rotation[] {
  const rots: Rotation[] = [];
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const parity = [1, -1, -1, 1, 1, -1];
  const normals = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
  for (let pi = 0; pi < 6; pi++) {
    const [a, b, c] = perms[pi];
    for (const s1 of [1, -1]) for (const s2 of [1, -1]) for (const s3 of [1, -1]) {
      if (parity[pi] * s1 * s2 * s3 !== 1) continue;
      const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      M[0][a] = s1; M[1][b] = s2; M[2][c] = s3;
      const perm = new Array(54);
      for (let i = 0; i < 54; i++) perm[i] = slotOf.get(mul(M, POS[i]).join(',') + '|' + mul(M, NOR[i]).join(',')) as number;
      const faceMap: number[] = [];
      for (let f = 0; f < 6; f++) {
        const n2 = mul(M, normals[f]);
        faceMap.push(normals.findIndex((n) => n[0] === n2[0] && n[1] === n2[1] && n[2] === n2[2]));
      }
      rots.push({ perm, faceMap });
    }
  }
  return rots;
}
function rotateFacelets(s: string, perm: number[]): string {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[perm[i]] = s[i];
  return out.join('');
}
/** The cube as seen from a rotated viewpoint (rotate facelets, rename colours). */
function transform(s: string, r: Rotation): string {
  const rot = rotateFacelets(s, r.perm);
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[i] = FACES[r.faceMap[FACES.indexOf(rot[i])]];
  return out.join('');
}
/** Map a solution from the rotated frame back: move on face f becomes a move on the face that maps to f. */
function unrotateMoves(moves: number[], faceMap: number[]): number[] {
  const inv = new Array(6);
  for (let f = 0; f < 6; f++) inv[faceMap[f]] = f;
  return moves.map((m) => inv[(m / 3) | 0] * 3 + (m % 3));
}

const ROTS = buildRotations();

main();
