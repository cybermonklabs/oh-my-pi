# manifest-next8.tsv: negative-control rows at 9690b846

`/legion/scratch/tmp/controls/manifest-next8.tsv` has 575 rows: manifest-next7's 574 and one r46 control. At 9690b846 every row applies and comes back off cleanly; 574 pass the symbol check, and r46-build-preload-host-imports fails it on a checker false positive (below). No test ran: only `git apply` and the symbol check.

- **Head:** fix2 at **9690b846b3e0e904505b90d5777139792ed97f44** (r46; one commit on dcc2cc4cd1 that squashes r28 to r46). Over 32f9557888 it moves one import line in `src/session/agent-session.ts` (`RecoveryWaiter` after `QueuedMessageTarget`), changes the resume-replay harness `test/session/resume-replay/build-preload.ts` and adds `build-preload.test.ts`.
- **Where:** one detached worktree made from fix2 at 9690b846, removed at the end. fix2's working tree was not touched.
- manifest-next6 and manifest-next7 and their reports describe every earlier row.

## Counts

| | Rows |
|---|---|
| Carried as-is from manifest-next7 (574 rows) | 574 |
| Regenerated | 0 (no `patches-next8/` directory) |
| New (r46) | 1 |
| Dropped | 0 |
| Total | 575 |

**Test-side rows:** the 12 WSTART rows, FLAKE-mirror-settle, r30-40-isolation-wait, r30-40-cold-record-same-inputs-plugins, and now r46-build-preload-host-imports: its patch changes only the harness `test/session/resume-replay/build-preload.ts`, so the regex names it.

## Checks

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> manifest-next8.tsv 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r46-build-preload-host-imports'`

Result at 9690b846b3: `rows=575 dups=[] ok=574 bad=1`.

The one BAD line: `BAD r46-build-preload-host-imports: call nsetLegionCapabilityHostForTests() defined nowhere else in build-preload.ts`. **It is a false positive of the checker's call rule.** The patch's only change is inside a template string that the harness hands to Bun as generated code: `` `${…}\nsetLegionCapabilityHostForTests(() => …);\n` ``. The rule's regex starts a name at the `n` of the `\n` escape and reads `nsetLegionCapabilityHostForTests(` as a call in `build-preload.ts`; the line it replaces is the only other place that text appears. The patch applies, reverse-applies and leaves the tree clean.

**The checker changed (Main approved).** `check-manifest.py:169` now has `\\` in the call rule's lookbehind (`(?<![\w$.#\\])([A-Za-z_$][\w$]*)\s*\(`), so a name no longer starts at an escape's letter. Before the change, a copy of the checker with it (`/legion/scratch/tmp/mn6-scratch.z66o5h/check-escape.py`, identical to the shared checker now) gave `rows=1 dups=[] ok=1 bad=0` on this row at 9690b846, where the unchanged checker gave `ok=0 bad=1`. The full manifest was not checked again at 9690b846 with the fixed checker: Main said to skip that run, since r47 replaces this head. [INFERENCE: with the fix the full line would be `ok=575 bad=0`; every other row passed the unchanged checker, and the fix only drops names that follow a backslash.]

**Test-name patterns:** each part of each row's pattern was searched for in its test file at 9690b846; no new miss (the misses are the templated names manifest-next6 lists). The new row's pattern, `hands the Legion plugin the host's own package`, matches its test.

## New row: r46 (`/legion/scratch/tmp/r28-tests/controls/`)

| Row | Test | Pattern | Fails (log) |
|---|---|---|---|
| r46-build-preload-host-imports | `test/session/resume-replay/build-preload.test.ts` | `hands the Legion plugin the host's own package` | "hands the Legion plugin the host's own package for each of its host imports", at `:68` (0 pass, 1 fail). The patch drops `hostPackageImports(…)` around the Legion plugin's rewritten source. |

The patch applies as saved.

## Caveats

- No row has run at 9690b846. The manifest-next6 caveats hold (r30-40-cold-record-same-inputs-plugins needs `OMP_TEST_RESUME_EXTENSIONS`; CATCHC11's test is outside `packages/coding-agent`).
- Main said the head moves to r47; this manifest is held at 9690b846.

## Files

- Manifest: `/legion/scratch/tmp/controls/manifest-next8.tsv`
- Patches: none new; rows keep their manifest-next7 paths (`patches-next7/`, `patches-next6/`, older, or the control's own directory)
- Check script: `/legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'WSTART-.*|FLAKE-mirror-settle|r30-40-isolation-wait|r30-40-cold-record-same-inputs-plugins|r46-build-preload-host-imports'`
- To run: `/legion/scratch/tmp/controls/run-controls.sh <worktree at 9690b846> /legion/scratch/tmp/controls/manifest-next8.tsv <out dir> [row ...]`. FLAKE-mirror-settle needs `LEGION_TEST_PG_DSN`.
