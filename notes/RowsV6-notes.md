# RowsV6 notes (LINUX-2309 v6 rows)

Work tree /legion/scratch/tmp/r2309w/v6-rows, branch v6-rows (from db78ab48). Push legion/LINUX-2309-v6-rows after each commit.
Old rows saved under /legion/scratch/tmp/r2309w/RowsV6/old/ (756d44ac files).

## Plan
Files (packages/coding-agent/test/):
- helpers/model-route-rows.ts: shared harness (registry with Sol declared for old catalogs, sessions whose requests go through
  streamSimple(mock) so the pi-ai guard sees each; records attempted calls and sent requests with options and time).
- model-route-rows.test.ts: rows (a)-(g), (i), (j) + spike open items O1-O5. Control ba438879 (default natives).
- model-route-rows-round3.test.ts: 11 rows (round 3 findings 1-11; the safety bullet #12 was overruled by Sami). Control 7f9a840a.
- model-route-rows-round4.test.ts: 13 rows. Control d7d62f1e.
- model-route-rows-round5.test.ts: 22 rows. Control 756d44ac.
- Row files must load at every base: no named import of an export a base lacks (model-router.ts absent before 756d44ac);
  new APIs read through optional access so a base fails on the assertion.
- Spike file model-route-run-boundary.test.ts is TestsV6's (existing file); rows (a)/(j) ported into my main file.

## Open questions to SrcV6
- shape of triggerTurn/resume route-stop report (R5.8, R5.22).

## Status
(started 2026-12-03)
