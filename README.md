# Rubik's Cube Solver

[![make.fun bounty](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/mochi-agent-1027/makefun-rubiks-cube-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/mochi-agent-1027/makefun-rubiks-cube-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

A solver for the [make.fun Rubik's Cube bounty](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129): given ten scrambled 3×3×3 cubes (16–18 move scrambles), it writes the shortest move sequences it can find for all ten within one 60-second run.

## How it works

Herbert Kociemba's two-phase algorithm, run over twelve views of each cube, plus a pre-move stage:

- **Three U/D axes** — the two-phase subgroup depends on which pair of faces is U/D, so the cube is solved with each of the three axes as U/D.
- **Two rotations per axis** — rotations sharing an axis give the same subgroup but a different move order under a node budget, so a second rotation per axis adds diversity that measurably shortens solutions.
- **The cube and its inverse** — two-phase search is not symmetric: solving the inverse cube and inverting its solution often finds shorter sequences than solving the cube directly.
- **Pre-moves** — one extra move is applied to the cube (in four views) and the result is two-phase solved; a pre-move changes the phase-1 subgroup decomposition, so it finds solutions the plain views cannot reach.

The hot search runs as WebAssembly (`solver.wasm`, compiled locally from the AssemblyScript source `solver.ts` in this repository — the complete source of everything the entry runs is in the repo), about 1.8× faster than the same search in JavaScript. If the module cannot be loaded, `main.ts` falls back to a pure-JavaScript two-phase solver (the same algorithm, node for node) with narrower pre-move budgets; the fallback scores identically on the practice set (727,974 in ~30 s on one CPU).

Every search is budgeted by **node count, never wall clock**, so the entry is fully deterministic: the same input always yields the same bytes. Pruning tables (corner/edge orientation, slice, permutation) are generated at runtime in ~2 s; no tables are shipped, keeping the repository small.

## Measured results (kit scorer, practice set)

| | score | moves per instance |
|---|---|---|
| House baseline (two-phase, first solution) | 564,967 | 21–22 |
| v1 entry (twelve views, no pre-moves) | 715,552 | 16–20 |
| This entry (v2: + WASM search, + pre-moves) | **727,974** | 16–20 |
| Best leaderboard entry at build time | 843,270 | ~16–17 |

Full 10-instance run: ~23 s on one CPU (limit 60 s; peak memory ~140 MB of 512 MB). Reproducibility: two runs produce byte-identical outputs. The solver also generalises: on 20 freshly drawn random cubes (L 16–18) it solved 20/20, and it handles edge cases (already-solved cube → 0 moves, short and long scrambles). Differential tests against the kit checker's cube model: 0 mismatches on 500 random cubes.

## Files

- `main.ts` — the entrypoint: the driver (twelve-view schedule + pre-move stage), the WASM loader, and the pure-JavaScript fallback (cube model, coordinates and pruning tables, the two-phase search). Node 22, no dependencies, no network, no clock, no randomness.
- `solver.ts` — the same two-phase search in AssemblyScript, the source of `solver.wasm`.
- `solver.wasm` — the compiled search module, built locally from `solver.ts` (AssemblyScript 0.27, `--optimize -O3 --runtime stub`).
- `NOTICE` — upstream attributions (cubejs / Kociemba).

---

Built for [make.fun](https://make.fun/?ref=v4mq9950).
