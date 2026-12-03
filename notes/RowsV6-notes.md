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

## Progress log
- e99c8434: helper + main file (rows a-j, open items). Job rowsv6-head-1: 11 pass 6 fail; ctl ba438879 (1e6bf8ad, branch
  legion/LINUX-2309-v6-ctl-ba438879) rowsv6-ctl-ba43-1: 0 pass 17 fail (row (i) failed on lastAssistant: no assistant msg in
  live.messages for an overflow -> now reads message_end replies).
- SrcV6 contract: lastRouteStop = AgentRouteStop; resume()/sendCustomMessage(triggerTurn) reject ModelCooldownError(.stop);
  prompt resolves; model_unavailable gone (keyless none serves requested). Row (g) budget gap fixed in 19711097.
- 3fa28fab: + round3 file; ctl 7f9a840a = c952d9ca (legion/LINUX-2309-v6-ctl-7f9a840a). Jobs rowsv6-head-2, rowsv6-ctl-7f9a-1.
- make-ctl.sh <base> <head> builds a control (base tree + row files + helper).
