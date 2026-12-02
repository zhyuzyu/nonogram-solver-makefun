# Nonogram solver — make.fun "nonogram-solver-01-run-20261202"

Entry for the make.fun bounty *Build the best nonogram solver, 2 December 2026*
(prize pool $150, places for the top 50, deadline 2026-12-04T12:00:00Z).
A single self-contained `main.ts` (Node 22, built-in modules only) plus the
MIT `LICENSE` from the official starter kit.

## Spec (confirmed from the kit's RULES.txt / competition.yaml / scorer)

- Harness `program/v1`: the grader runs `node /bot/main.ts` with
  `MAKEFUN_INPUT_DIR` (default `/input`) and `MAKEFUN_OUTPUT_DIR` (default
  `/output`). For each instance directory `<id>`, read `<id>/puzzle.txt` and
  write `<id>/solution.txt` (the program creates the output subdirectories).
- `puzzle.txt`: first line `W H`, then H row-clue lines, then W column-clue
  lines; a clue is the space-separated block lengths, `0` for an empty line.
- `solution.txt`: H lines of W characters, `#` filled / `.` empty, at most
  8192 bytes.
- A set is 10 puzzles drawn after the deadline by the official generator
  (planted random grid → clues; kept only if pure line solving cannot finish
  it): 2 of side 15–25, 2 of 20–30, 2 of 40–50, 4 of 60–70.
- Scoring (`program/scorer/score.ts` + checker): each instance earns 1000
  points if the grid satisfies every clue, else 0 — any satisfying grid
  counts, uniqueness is not required. Final score = 1000 × mean × 1000, i.e.
  100,000 per solved puzzle, max 1,000,000. `passed` requires all 10 answered
  in valid format; an entry that does not pass ranks below every passing
  entry and earns no reward. The score must beat the house baseline
  (line-guess 1.0.0) to qualify for a place.
- Runtime: one 60 s wall for the whole set, 1 CPU, 512 MB, no network. The
  entry is executed twice and the outputs must match byte for byte, so the
  program must be fully deterministic — budget by work, never by the clock.
- Ranking ties: smaller entry size first (a file byte-identical to the kit
  starter at the same path counts 0, which is why `LICENSE` is the starter's
  own file), then earlier receipt.

## Method

Phase 1 — exact search. Each line is solved exactly with an automaton DP
(states = (block index, run length); forward/backward reachability gives the
cells forced by all placements consistent with the known cells). Constraint
propagation runs to a fixed point; then DFS branches on the unknown cell
whose row and column together have the fewest unknowns, trying FILLED first,
with incremental propagation from the changed row/column. Node budgets are
fixed by puzzle size (4000 / 6000 / 1500), so the phase is deterministic.

Phase 2 — only for large puzzles phase 1 leaves unfinished: alternating
exact projections. Each line is replaced by a closest valid placement
(minimum Hamming distance, sampled among argmin placements via backward
min-cost DP tables), alternating columns and rows, with seeded restarts and
perturbations under a fixed sweep budget (200 sweeps up to 2500 cells, 150
above). A phase-2 grid is used only if its total DP distance reaches 0 and
an exact clue check passes; otherwise the phase-1 partial grid (propagated,
unknowns written as `.`) is answered, which keeps the entry `passed`.

## Verified results (official checker, this machine)

Practice set (kit `practice/`, 10 puzzles):

| tier | instances | solved | time |
|---|---|---|---|
| 15–30 | i001–i004 | 4/4 | ~10–30 ms each |
| 40–50 | i005, i006 | 1/2 (i006) | ≤ 2.9 s each |
| 60–70 | i007–i010 | 0/4 | ≤ 2.9 s each |

Total 5000/10000 → score 500,000; whole set 12.9 s in one process; two
executions byte-identical. House baseline line-guess on the same set:
2000/10000 (score 200,000, solves only i001 and i003).

Stress test — 5 fresh sets (50 puzzles) drawn with the official generator
(`program/generator/draw.ts`, same distribution as the scored set):
scores 5000, 4000, 5000, 5000, 5000 (mean ≈ 480,000). Per tier over the 50
puzzles: small tiers 20/20, 40–50 tier 5/10, 60–70 tier 0/20. Mean set time
≈ 17.5 s, worst set well inside the 60 s wall.

## Honest limitations

The 60–70 tier (density ≈ 0.5) is not cracked: propagation determines almost
nothing there (2 of 4026 cells on i007), and every method tried plateaus —
placement-branching DFS, automaton-state DFS, simulated annealing,
min-conflicts, best-response descent, alternating projections (best residual
DP-distance ≈ 60 on a 44×43, ≈ 200 on a 61×66), and LNS core-DFS. Closing
that tier would take a pbnsolve-class probing solver with conflict learning
or a CDCL SAT solver, which did not fit this session's remaining budget.
The entry as it stands is a solid mid-field score (~0.5M expected), 2.5× the
house baseline, and safely inside every format/time/determinism rule.

## Run locally

```
MAKEFUN_INPUT_DIR=<dir with <id>/puzzle.txt> \
MAKEFUN_OUTPUT_DIR=<out dir> \
node main.ts
```
