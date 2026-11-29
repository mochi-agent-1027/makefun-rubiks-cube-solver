// Rubik's Cube two-phase solver, compiled to WebAssembly via AssemblyScript.
//
// This is a fresh implementation of Herbert Kociemba's two-phase algorithm
// (coordinates and pruning tables in the style of cubejs 1.3.2, MIT — see
// NOTICE in the repository). It is written in AssemblyScript so the hot
// search runs as WASM: the same search, node for node, as the pure-JS
// fallback in main.ts, only faster. All budgets are node counts, never wall
// clock, so two executions are byte-identical.
//
// Interface (from main.ts, via raw WebAssembly, no loader):
//   init()            — build all move/pruning tables once (deterministic).
//   inPtr()           — byte offset of the 54-byte facelet input buffer.
//   outPtr()          — byte offset of the solution-text output buffer.
//   solve(maxLen, nodes, first) -> i32
//                     — reads facelets from inBuf, writes the solution as
//                       space-separated move names into outBuf, returns the
//                       number of solution moves, or -1 if none found
//                       within the node budget / maxLen.
//
// The module never reads the clock, randomness or the environment.

// ---------------------------------------------------------------- constants
const FACES: string = 'URFDLB';

// BASIC face turns as cubie permutations / orientation deltas, face order U,R,F,D,L,B.
const BASIC_CP: StaticArray<i32> = [
  3, 0, 1, 2, 4, 5, 6, 7,
  4, 1, 2, 0, 7, 5, 6, 3,
  1, 5, 2, 3, 0, 4, 6, 7,
  0, 1, 2, 3, 5, 6, 7, 4,
  0, 2, 6, 3, 4, 1, 5, 7,
  0, 1, 3, 7, 4, 5, 2, 6,
];
const BASIC_CO: StaticArray<i32> = [
  0, 0, 0, 0, 0, 0, 0, 0,
  2, 0, 0, 1, 1, 0, 0, 2,
  1, 2, 0, 0, 2, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 2, 0, 0, 2, 1, 0,
  0, 0, 1, 2, 0, 0, 2, 1,
];
const BASIC_EP: StaticArray<i32> = [
  3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11,
  8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0,
  0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11,
  0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11,
  0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11,
  0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7,
];
const BASIC_EO: StaticArray<i32> = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1,
];

// Facelet indices of each corner / edge (Kociemba order, faces U,R,F,D,L,B).
function f(face: i32, n: i32): i32 { return 9 * face + n - 1; }
const CORNER_FACELET: StaticArray<i32> = [
  f(0, 9), f(1, 1), f(2, 3), f(0, 7), f(2, 1), f(4, 3),
  f(0, 1), f(4, 1), f(5, 3), f(0, 3), f(5, 1), f(1, 3),
  f(3, 3), f(2, 9), f(1, 7), f(3, 1), f(4, 9), f(2, 7),
  f(3, 7), f(5, 9), f(4, 7), f(3, 9), f(1, 9), f(5, 7),
];
const EDGE_FACELET: StaticArray<i32> = [
  f(0, 6), f(1, 2), f(0, 8), f(2, 2), f(0, 4), f(4, 2), f(0, 2), f(5, 2),
  f(3, 6), f(1, 8), f(3, 2), f(2, 8), f(3, 4), f(4, 8), f(3, 8), f(5, 8),
  f(2, 6), f(1, 4), f(2, 4), f(4, 6), f(5, 6), f(4, 4), f(5, 4), f(1, 6),
];
// Corner / edge colour triples, indexed by cubie id.
const CORNER_COLOR: StaticArray<i32> = [
  0, 1, 2, 0, 2, 4, 0, 4, 5, 0, 5, 1,
  3, 2, 1, 3, 4, 2, 3, 5, 4, 3, 1, 5,
];
const EDGE_COLOR: StaticArray<i32> = [
  0, 1, 0, 2, 0, 4, 0, 5, 3, 1, 3, 2,
  3, 4, 3, 5, 2, 1, 2, 4, 5, 4, 5, 1,
];

// ---------------------------------------------------------------- scratch cube
// One mutable cubie cube held in module-level arrays (no allocation in search).
const scp = new Int32Array(8);
const sco = new Int32Array(8);
const sep = new Int32Array(12);
const seo = new Int32Array(12);
const tmpCp = new Int32Array(8);
const tmpCo = new Int32Array(8);
const tmpEp = new Int32Array(12);
const tmpEo = new Int32Array(12);

function cubeIdentity(): void {
  for (let i: i32 = 0; i < 8; i++) { scp[i] = i; sco[i] = 0; }
  for (let i: i32 = 0; i < 12; i++) { sep[i] = i; seo[i] = 0; }
}
function cornerMultiply(face: i32): void {
  const b = face * 8;
  for (let to: i32 = 0; to < 8; to++) {
    const from = BASIC_CP[b + to];
    tmpCp[to] = scp[from];
    tmpCo[to] = (sco[from] + BASIC_CO[b + to]) % 3;
  }
  for (let i: i32 = 0; i < 8; i++) { scp[i] = tmpCp[i]; sco[i] = tmpCo[i]; }
}
function edgeMultiply(face: i32): void {
  const b = face * 12;
  for (let to: i32 = 0; to < 12; to++) {
    const from = BASIC_EP[b + to];
    tmpEp[to] = sep[from];
    tmpEo[to] = (seo[from] + BASIC_EO[b + to]) % 2;
  }
  for (let i: i32 = 0; i < 12; i++) { sep[i] = tmpEp[i]; seo[i] = tmpEo[i]; }
}
function cubeTurn(m: i32): void {
  const face = m / 3;
  const reps = (m % 3) + 1;
  for (let k: i32 = 0; k < reps; k++) { cornerMultiply(face); edgeMultiply(face); }
}
function cubeIsSolved(): bool {
  for (let i: i32 = 0; i < 8; i++) if (scp[i] != i || sco[i] != 0) return false;
  for (let i: i32 = 0; i < 12; i++) if (sep[i] != i || seo[i] != 0) return false;
  return true;
}

// Parse a 54-byte facelet string (in inBuf) into the scratch cube.
// Returns false for an invalid facelet string.
function cubeFromFacelets(): bool {
  for (let i: i32 = 0; i < 6; i++) {
    const want = faceChar(i);
    if (inBuf[9 * i + 4] != want) return false;
  }
  cubeIdentity();
  // Corners.
  const seenC = new Int32Array(8);
  for (let i: i32 = 0; i < 8; i++) {
    let ori: i32 = 0;
    while (ori < 3) {
      const ch = inBuf[CORNER_FACELET[i * 3 + ori]];
      if (ch == 85 || ch == 68) break; // 'U' or 'D'
      ori++;
    }
    if (ori == 3) return false;
    const a = inBuf[CORNER_FACELET[i * 3 + ori]];
    const b = inBuf[CORNER_FACELET[i * 3 + ((ori + 1) % 3)]];
    const c = inBuf[CORNER_FACELET[i * 3 + ((ori + 2) % 3)]];
    let j: i32 = -1;
    for (let k: i32 = 0; k < 8; k++) {
      if (faceChar(CORNER_COLOR[k * 3]) == a && faceChar(CORNER_COLOR[k * 3 + 1]) == b && faceChar(CORNER_COLOR[k * 3 + 2]) == c) { j = k; break; }
    }
    if (j < 0 || seenC[j] != 0) return false;
    seenC[j] = 1;
    scp[i] = j; sco[i] = ori;
  }
  // Edges.
  const seenE = new Int32Array(12);
  for (let i: i32 = 0; i < 12; i++) {
    const a = inBuf[EDGE_FACELET[i * 2]];
    const b = inBuf[EDGE_FACELET[i * 2 + 1]];
    let j: i32 = -1; let o: i32 = 0;
    for (let k: i32 = 0; k < 12; k++) {
      if (faceChar(EDGE_COLOR[k * 2]) == a && faceChar(EDGE_COLOR[k * 2 + 1]) == b) { j = k; o = 0; break; }
    }
    if (j < 0) {
      for (let k: i32 = 0; k < 12; k++) {
        if (faceChar(EDGE_COLOR[k * 2]) == b && faceChar(EDGE_COLOR[k * 2 + 1]) == a) { j = k; o = 1; break; }
      }
    }
    if (j < 0 || seenE[j] != 0) return false;
    seenE[j] = 1;
    sep[i] = j; seo[i] = o;
  }
  return true;
}
// Face letter byte for face index 0..5 (U,R,F,D,L,B).
function faceChar(face: i32): i32 {
  if (face == 0) return 85; // U
  if (face == 1) return 82; // R
  if (face == 2) return 70; // F
  if (face == 3) return 68; // D
  if (face == 4) return 76; // L
  return 66; // B
}

// ---------------------------------------------------------------- coordinates
function cnk(n: i32, k: i32): i32 {
  if (n < k) return 0;
  if (k > n / 2) k = n - k;
  let s: i32 = 1;
  for (let i: i32 = n, j: i32 = 1; i != n - k; i--, j++) { s = (s * i) / j; }
  return s;
}
function factorial(n: i32): i32 {
  let r: i32 = 1;
  for (let i: i32 = 2; i <= n; i++) r *= i;
  return r;
}
// Scratch for permutation coordinates.
const our = new Int32Array(12);
function rotateLeft(a: Int32Array, l: i32, r: i32): void {
  const t = a[l];
  for (let i: i32 = l; i < r; i++) a[i] = a[i + 1];
  a[r] = t;
}
function rotateRight(a: Int32Array, l: i32, r: i32): void {
  const t = a[r];
  for (let i: i32 = r; i > l; i--) a[i] = a[i - 1];
  a[l] = t;
}
// Set the scratch cube's corner (corners=true) or edge permutation from a
// Kociemba permutation coordinate. Mirrors the JS permutationIndex.set.
function permSet(corners: bool, start: i32, end: i32, fromEnd: bool, index: i32): void {
  const maxOur = end - start;
  const maxB = factorial(maxOur + 1);
  const maxAll = corners ? 7 : 11;
  for (let i: i32 = 0; i <= maxOur; i++) our[i] = i + start;
  let b = index % maxB;
  let a = index / maxB;
  const perm = corners ? scp : sep;
  for (let i: i32 = 0; i <= maxAll; i++) perm[i] = -1;
  for (let j: i32 = 1; j <= maxOur; j++) {
    let k = b % (j + 1);
    b = b / (j + 1);
    while (k > 0) { rotateRight(our, 0, j); k--; }
  }
  let x = maxOur;
  if (fromEnd) {
    for (let j: i32 = 0; j <= maxAll; j++) {
      const c = cnk(maxAll - j, x + 1);
      if (a - c >= 0) { perm[j] = our[maxOur - x]; a -= c; x--; }
    }
  } else {
    for (let j: i32 = maxAll; j >= 0; j--) {
      const c = cnk(j, x + 1);
      if (a - c >= 0) { perm[j] = our[x]; a -= c; x--; }
    }
  }
}
function permGet(corners: bool, start: i32, end: i32, fromEnd: bool = false): i32 {
  const maxOur = end - start;
  const maxB = factorial(maxOur + 1);
  const maxAll = corners ? 7 : 11;
  const perm = corners ? scp : sep;
  for (let i: i32 = 0; i <= maxOur; i++) our[i] = -1;
  let a: i32 = 0; let b: i32 = 0; let x: i32 = 0;
  if (fromEnd) {
    for (let j: i32 = maxAll; j >= 0; j--) {
      if (start <= perm[j] && perm[j] <= end) { a += cnk(maxAll - j, x + 1); our[maxOur - x] = perm[j]; x++; }
    }
  } else {
    for (let j: i32 = 0; j <= maxAll; j++) {
      if (start <= perm[j] && perm[j] <= end) { a += cnk(j, x + 1); our[x] = perm[j]; x++; }
    }
  }
  for (let j: i32 = maxOur; j >= 0; j--) {
    let k: i32 = 0;
    while (our[j] != start + j) { rotateLeft(our, 0, j); k++; }
    b = (j + 1) * b + k;
  }
  return a * maxB + b;
}
function twistGet(): i32 {
  let v: i32 = 0;
  for (let i: i32 = 0; i <= 6; i++) v = 3 * v + sco[i];
  return v;
}
function twistSet(index: i32): void {
  let parity: i32 = 0;
  let t = index;
  for (let i: i32 = 6; i >= 0; i--) { const ori = t % 3; t = t / 3; sco[i] = ori; parity += ori; }
  sco[7] = (3 - (parity % 3)) % 3;
}
function flipGet(): i32 {
  let v: i32 = 0;
  for (let i: i32 = 0; i <= 10; i++) v = 2 * v + seo[i];
  return v;
}
function flipSet(index: i32): void {
  let parity: i32 = 0;
  let t = index;
  for (let i: i32 = 10; i >= 0; i--) { const ori = t % 2; t = t / 2; seo[i] = ori; parity += ori; }
  seo[11] = (2 - (parity % 2)) % 2;
}
function cornerParity(): i32 {
  let s: i32 = 0;
  for (let i: i32 = 7; i >= 1; i--) for (let j: i32 = i - 1; j >= 0; j--) if (scp[j] > scp[i]) s++;
  return s % 2;
}
// Coordinate ids for the move-table builder.
const C_TWIST = 0; const C_FLIP = 1; const C_URFtoDLF = 2; const C_URtoUL = 3;
const C_UBtoDF = 4; const C_URtoDF = 5; const C_FRtoBR = 6;
function coordGet(id: i32): i32 {
  if (id == C_TWIST) return twistGet();
  if (id == C_FLIP) return flipGet();
  if (id == C_URFtoDLF) return permGet(true, 0, 5);
  if (id == C_URtoUL) return permGet(false, 0, 2);
  if (id == C_UBtoDF) return permGet(false, 3, 5);
  if (id == C_URtoDF) return permGet(false, 0, 5);
  return permGet(false, 8, 11, true); // FRtoBR
}
function coordSet(id: i32, index: i32): void {
  if (id == C_TWIST) { twistSet(index); return; }
  if (id == C_FLIP) { flipSet(index); return; }
  if (id == C_URFtoDLF) { permSet(true, 0, 5, false, index); return; }
  if (id == C_URtoUL) { permSet(false, 0, 2, false, index); return; }
  if (id == C_UBtoDF) { permSet(false, 3, 5, false, index); return; }
  if (id == C_URtoDF) { permSet(false, 0, 5, false, index); return; }
  permSet(false, 8, 11, true, index); // FRtoBR
}

// ---------------------------------------------------------------- tables
const N_TWIST = 2187; const N_FLIP = 2048; const N_FRtoBR = 11880; const N_SLICE1 = 495; const N_SLICE2 = 24;
const N_URFtoDLF = 20160; const N_URtoDF = 20160; const N_URtoUL = 1320; const N_UBtoDF = 1320; const N_PARITY = 2;

let twistMove: Int32Array = new Int32Array(0);
let flipMove: Int32Array = new Int32Array(0);
let frtobrMove: Int32Array = new Int32Array(0);
let urftodlfMove: Int32Array = new Int32Array(0);
let urtodfMove: Int32Array = new Int32Array(0);
let urtoulMove: Int32Array = new Int32Array(0);
let ubtodfMove: Int32Array = new Int32Array(0);
let mergeTable: Int32Array = new Int32Array(0);
let sliceTwistPrune: Uint8Array = new Uint8Array(0);
let sliceFlipPrune: Uint8Array = new Uint8Array(0);
let sliceURFtoDLFParity: Uint8Array = new Uint8Array(0);
let sliceURtoDFParity: Uint8Array = new Uint8Array(0);
let tablesReady: bool = false;

const PARITY_MOVE: StaticArray<i32> = [
  1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1,
  0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0,
];
// Phase-2 moves: U, U2, U', R2, F2, D, D2, D', L2, B2.
const MOVES2: StaticArray<i32> = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
const SPER_MOVE = new Int8Array(24 * 18);

function buildMoveTable(corners: bool, coord: i32, size: i32): Int32Array {
  const table = new Int32Array(size * 18);
  for (let i: i32 = 0; i < size; i++) {
    cubeIdentity();
    coordSet(coord, i);
    for (let j: i32 = 0; j < 6; j++) {
      for (let k: i32 = 0; k < 3; k++) {
        if (corners) cornerMultiply(j); else edgeMultiply(j);
        table[i * 18 + j * 3 + k] = coordGet(coord);
      }
      if (corners) cornerMultiply(j); else edgeMultiply(j);
    }
  }
  return table;
}

// Generic queue-BFS pruning table. `next` is encoded by `kind`:
//   0: sliceFlip (all moves), 1: sliceTwist (all moves),
//   2: sliceURFtoDLFParity (phase-2 moves), 3: sliceURtoDFParity (phase-2 moves).
function buildPruning(size: i32, kind: i32): Uint8Array {
  const table = new Uint8Array(size);
  for (let i: i32 = 0; i < size; i++) table[i] = 255;
  table[0] = 0;
  const queue = new Int32Array(size);
  let qh: i32 = 0; let qt: i32 = 0;
  queue[qt++] = 0;
  while (qh < qt) {
    const i = queue[qh++];
    const d = table[i] + 1;
    if (kind <= 1) {
      for (let m: i32 = 0; m < 18; m++) {
        const j = pruneNext(i, m, kind);
        if (table[j] == 255) { table[j] = d; queue[qt++] = j; }
      }
    } else {
      for (let k: i32 = 0; k < 10; k++) {
        const m = MOVES2[k];
        const j = pruneNext(i, m, kind);
        if (table[j] == 255) { table[j] = d; queue[qt++] = j; }
      }
    }
  }
  return table;
}
function pruneNext(i: i32, m: i32, kind: i32): i32 {
  if (kind == 0) { // sliceFlip: index = flip * 495 + slice
    const slice = i % N_SLICE1; const flip = i / N_SLICE1;
    return flipMove[flip * 18 + m] * N_SLICE1 + ((frtobrMove[slice * 24 * 18 + m] / 24) | 0);
  }
  if (kind == 1) { // sliceTwist
    const slice = i % N_SLICE1; const twist = i / N_SLICE1;
    return twistMove[twist * 18 + m] * N_SLICE1 + ((frtobrMove[slice * 24 * 18 + m] / 24) | 0);
  }
  // phase-2: index = ((coord * 24 + sper) * 2 + parity)
  const parity = i % 2; const sper = ((i / 2) | 0) % N_SLICE2; const c = ((i / 2 / N_SLICE2) | 0);
  const fr = frtobrMove[sper * 18 + m] % N_SLICE2;
  if (kind == 2) {
    return (urftodlfMove[c * 18 + m] * N_SLICE2 + fr) * 2 + PARITY_MOVE[parity * 18 + m];
  }
  return (urtodfMove[c * 18 + m] * N_SLICE2 + fr) * 2 + PARITY_MOVE[parity * 18 + m];
}

export function init(): void {
  if (tablesReady) return;
  for (let i: i32 = 0; i < 10; i++) IN_MOVES2[MOVES2[i]] = 1;
  twistMove = buildMoveTable(true, C_TWIST, N_TWIST);
  flipMove = buildMoveTable(false, C_FLIP, N_FLIP);
  frtobrMove = buildMoveTable(false, C_FRtoBR, N_FRtoBR);
  urftodlfMove = buildMoveTable(true, C_URFtoDLF, N_URFtoDLF);
  urtodfMove = buildMoveTable(false, C_URtoDF, N_URtoDF);
  urtoulMove = buildMoveTable(false, C_URtoUL, N_URtoUL);
  ubtodfMove = buildMoveTable(false, C_UBtoDF, N_UBtoDF);
  // merge table: (URtoUL, UBtoDF) -> URtoDF, or -1 on overlap.
  mergeTable = new Int32Array(336 * 336);
  for (let x: i32 = 0; x < 336; x++) {
    for (let y: i32 = 0; y < 336; y++) {
      cubeIdentity();
      coordSet(C_URtoUL, x);
      const aEp = new Int32Array(12);
      for (let i: i32 = 0; i < 12; i++) aEp[i] = sep[i];
      cubeIdentity();
      coordSet(C_UBtoDF, y);
      let bad: bool = false;
      for (let i: i32 = 0; i < 12; i++) {
        if (aEp[i] != -1) {
          if (sep[i] != -1) { bad = true; break; }
          sep[i] = aEp[i];
        }
      }
      mergeTable[x * 336 + y] = bad ? -1 : permGet(false, 0, 5);
    }
  }
  sliceFlipPrune = buildPruning(N_SLICE1 * N_FLIP, 0);
  sliceTwistPrune = buildPruning(N_SLICE1 * N_TWIST, 1);
  sliceURFtoDLFParity = buildPruning(N_SLICE2 * N_URFtoDLF * N_PARITY, 2);
  sliceURtoDFParity = buildPruning(N_SLICE2 * N_URtoDF * N_PARITY, 3);
  for (let s: i32 = 0; s < 24; s++) for (let m: i32 = 0; m < 18; m++) {
    SPER_MOVE[s * 18 + m] = (frtobrMove[s * 18 + m] % 24) as i8;
  }
  tablesReady = true;
}

// ---------------------------------------------------------------- two-phase
// Move-order tables: after a move of face `last` (6 = start), which moves may
// follow (no same face twice running, opposite faces only U D, R L, F B).
const NEXT1_COUNT = new Int32Array(7);
const NEXT1 = new Int32Array(7 * 18);
const NEXT2_COUNT = new Int32Array(7);
const NEXT2 = new Int32Array(7 * 10);
let curRev: i32 = -1;
// Build move-order tables. `rev` reverses the iteration order inside each
// face group, so the same view explores different branches first under a
// node budget (the search is budget-limited, not exhaustive, so order matters).
// Build move-order tables. mode 0 = canonical order; mode 1 = reversed power
// order; mode >= 2 = a fixed deterministic shuffle of the 18 moves (seeded
// by the mode, via an LCG), so the same view explores different branches
// first under a node budget. The shuffle is a pure function of the mode,
// so results stay deterministic.
function buildNext(mode: i32): void {
  if (curRev == mode) return;
  curRev = mode;
  const ord = new Int32Array(18);
  for (let i: i32 = 0; i < 18; i++) ord[i] = i;
  if (mode == 1) {
    for (let i: i32 = 0; i < 18; i++) ord[i] = (i / 3) * 3 + (2 - (i % 3));
  } else if (mode >= 2) {
    let st: u32 = (mode as u32) * 2654435761 + 12345;
    for (let i: i32 = 17; i > 0; i--) {
      st = st * 1664525 + 1013904223;
      const j = (st >> 16) % ((i + 1) as u32);
      const t = ord[i]; ord[i] = ord[j as i32]; ord[j as i32] = t;
    }
  }
  for (let last: i32 = 0; last < 7; last++) {
    let n: i32 = 0;
    for (let k: i32 = 0; k < 18; k++) {
      const m = ord[k];
      const f = m / 3;
      if (last == 6 || (f != last && f != last - 3)) NEXT1[last * 18 + n++] = m;
    }
    NEXT1_COUNT[last] = n;
    let n2: i32 = 0;
    for (let k: i32 = 0; k < 18; k++) {
      const m = ord[k];
      if (IN_MOVES2[m] == 0) continue;
      const f = m / 3;
      if (last == 6 || (f != last && f != last - 3)) NEXT2[last * 10 + n2++] = m;
    }
    NEXT2_COUNT[last] = n2;
  }
}

// Search state (module-level, reset per solve call).
const path = new Int8Array(64);
const bestPath = new Int8Array(64);
let bestLen: i32 = 99;
let spent: i32 = 0;
let nodeLimit: i32 = 0;
let stopFlag: bool = false;
let useFirst: bool = false;
let p2Spent: i32 = 0;
let p2Cap: i32 = 0;
let p2Abort: bool = false;

// Starting coordinates of the cube being solved.
let sFlip: i32 = 0; let sTwist: i32 = 0; let sFrtobr: i32 = 0; let sSlice: i32 = 0;
let sParity: i32 = 0; let sUrftodlf: i32 = 0; let sUrtoul: i32 = 0; let sUbtodf: i32 = 0;

function dist1(flip: i32, twist: i32, slice: i32): i32 {
  const a = sliceFlipPrune[N_SLICE1 * flip + slice];
  const b = sliceTwistPrune[N_SLICE1 * twist + slice];
  return a > b ? a : b;
}
function dist2(urtodf: i32, urftodlf: i32, sper: i32, parity: i32): i32 {
  const a = sliceURtoDFParity[(N_SLICE2 * urtodf + sper) * 2 + parity];
  const b = sliceURFtoDLFParity[(N_SLICE2 * urftodlf + sper) * 2 + parity];
  return a > b ? a : b;
}

function phase2(depth: i32, togo: i32, urtodf: i32, urftodlf: i32, sper: i32, parity: i32, last: i32): bool {
  if (++spent > nodeLimit) { stopFlag = true; return false; }
  if (p2Cap > 0 && ++p2Spent > p2Cap) { p2Abort = true; return false; }
  if (togo == 0) return urtodf == 0 && urftodlf == 0 && sper == 0 && parity == 0;
  if (dist2(urtodf, urftodlf, sper, parity) > togo) return false;
  const base = last * 10;
  const n = NEXT2_COUNT[last];
  for (let k: i32 = 0; k < n; k++) {
    const m = NEXT2[base + k];
    path[depth] = m as i8;
    if (phase2(depth + 1, togo - 1, urtodfMove[urtodf * 18 + m], urftodlfMove[urftodlf * 18 + m], SPER_MOVE[sper * 18 + m], PARITY_MOVE[parity * 18 + m], m / 3)) return true;
    if (stopFlag || p2Abort) return false;
  }
  return false;
}

function startPhase2(d1: i32): void {
  p2Spent = 0; p2Abort = false;
  let urftodlf = sUrftodlf;
  let frtobr = sFrtobr;
  let parity = sParity;
  let urtoul = sUrtoul;
  let ubtodf = sUbtodf;
  for (let i: i32 = 0; i < d1; i++) {
    const m = path[i];
    urftodlf = urftodlfMove[urftodlf * 18 + m];
    frtobr = frtobrMove[frtobr * 18 + m];
    parity = PARITY_MOVE[parity * 18 + m];
    urtoul = urtoulMove[urtoul * 18 + m];
    ubtodf = ubtodfMove[ubtodf * 18 + m];
  }
  const urtodf = mergeTable[urtoul * 336 + ubtodf];
  const sper = frtobr % 24;
  const last = d1 == 0 ? 6 : (path[d1 - 1] / 3);
  const d2min = dist2(urtodf, urftodlf, sper, parity);
  for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
    p2Spent = 0; p2Abort = false;
    if (phase2(d1, d2, urtodf, urftodlf, sper, parity, last)) {
      for (let i: i32 = 0; i < d1 + d2; i++) bestPath[i] = path[i];
      bestLen = d1 + d2;
      if (useFirst) stopFlag = true;
      return;
    }
    if (stopFlag || p2Abort) return;
  }
}

function phase1(depth: i32, togo: i32, flip: i32, twist: i32, slice: i32, last: i32): void {
  if (++spent > nodeLimit) { stopFlag = true; return; }
  if (togo == 0) {
    if (dist1(flip, twist, slice) == 0 && (depth == 0 || IN_MOVES2[path[depth - 1]] == 0)) startPhase2(depth);
    return;
  }
  if (dist1(flip, twist, slice) > togo) return;
  const base = last * 18;
  const n = NEXT1_COUNT[last];
  for (let k: i32 = 0; k < n; k++) {
    const m = NEXT1[base + k];
    path[depth] = m as i8;
    phase1(depth + 1, togo - 1, flipMove[flip * 18 + m], twistMove[twist * 18 + m], ((frtobrMove[slice * 24 * 18 + m] / 24) | 0), m / 3);
    if (stopFlag) return;
  }
}

// Solve the cube currently in the scratch arrays. Returns solution length or -1.
function solveScratch(maxLength: i32, nodes: i32, first: bool, rev: i32, p2cap: i32): i32 {
  p2Cap = p2cap;
  buildNext(rev);
  sFlip = flipGet(); sTwist = twistGet(); sFrtobr = permGet(false, 8, 11, true);
  sSlice = sFrtobr / 24; sParity = cornerParity();
  sUrftodlf = permGet(true, 0, 5);
  sUrtoul = permGet(false, 0, 2);
  sUbtodf = permGet(false, 3, 5);
  bestLen = maxLength + 1;
  spent = 0; nodeLimit = nodes; stopFlag = false; useFirst = first;
  for (let d1: i32 = 0; d1 < bestLen && !stopFlag; d1++) {
    phase1(0, d1, sFlip, sTwist, sSlice, 6);
  }
  if (bestLen > maxLength) return -1;
  return bestLen;
}

// ---------------------------------------------------------------- interface
export const inBuf = new Uint8Array(54);
export const outBuf = new Uint8Array(1024);
export function inPtr(): i32 { return i32(inBuf.dataStart); }
export function outPtr(): i32 { return i32(outBuf.dataStart); }
export function nodesSpent(): i32 { return spent; }

// Write the solution for the facelets in inBuf into outBuf as ASCII moves
// ("U R' F2 ..."), return the move count, or -1 when no solution was found.
export function solve(maxLen: i32, nodes: i32, first: i32, rev: i32, p2cap: i32): i32 {
  init();
  if (!cubeFromFacelets()) return -1;
  if (cubeIsSolved()) return 0;
  const len = solveScratch(maxLen, nodes, first != 0, rev, p2cap);
  if (len < 0) return -1;
  let pos: i32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    if (i > 0) outBuf[pos++] = 32;
    const m = bestPath[i];
    outBuf[pos++] = faceChar(m / 3);
    const p = m % 3;
    if (p == 1) outBuf[pos++] = 50; // '2'
    else if (p == 2) outBuf[pos++] = 39; // '\''
  }
  outBuf[pos] = 0; // zero-terminate: outBuf is reused across calls.
  return len;
}
