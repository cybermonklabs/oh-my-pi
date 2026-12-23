# manifest-next21.tsv and manifest-budget.tsv at e9c76eae (r63)

`/legion/scratch/tmp/controls/manifest-next21.tsv` holds 588 product rows: manifest-next20's 587 and one new row, r63-command-written-in-place. `manifest-budget.tsv` (12 WSTART rows) is unchanged. No test ran: only `git apply`, the checker's symbol check, and reads of git objects.

- **Head:** **e9c76eae062ef19fbe9a0b1273400a8571f7c3cc** (r63, one commit on dcc2cc4cd1). Over r62 (87777de227bc) it changes four replay-harness files under `packages/coding-agent/test/session/resume-replay/` and nothing else:
  - `contracts.ts`: adds the type `ReplayCommand`.
  - `process-preload.ts`: reads `control.json` as a `ReplayCommand` (a type-only change).
  - `process-runner.ts`: adds `writeReplayCommand`, which writes a temporary file and renames it over `control.json`. The two command writes in `runReplayProcess` now use it.
  - `process-runner.test.ts`: adds the test "gives a reader in another process each command whole while it writes them" (`:158`).
- **Where:** a fresh detached worktree at e9c76eae made from the r54 repository (`git -C /legion/scratch/tmp/fork/oh-my-pi-r54 worktree add --detach /legion/scratch/tmp/mn21-scratch.vtl3u3/wt e9c76eae…`). I removed it at the end. I did not use fix2, ctlrun, pathspec, the ctl worktrees or the r54 working tree.

## The new row

| Column | Value |
|---|---|
| Row | `r63-command-written-in-place` |
| Patch | `/legion/scratch/tmp/r28-tests/controls/r63-command-written-in-place.patch` |
| Test file | `test/session/resume-replay/process-runner.test.ts` |
| Pattern | `each command whole` |
| Flags (column 5) | empty, as on every other resume-replay row (r47 to r53) |

- It sits under a new group comment: `# group AK: r63 fork control (r28-tests/controls, in e9c76eae); test-side by design: it changes the replay harness test/session/resume-replay/process-runner.ts`.
- The patch changes only `process-runner.ts`. It puts back the in-place `Bun.write(file, …)` in `writeReplayCommand`. Its index line `267970fd8d` is that file's blob at e9c76eae.
- The pattern matches one test title in the file, `process-runner.test.ts:158`.
- The patch changes a file outside `src/`, so the row is test-side. `r63-.*` in the regex covers it.

## Checks

The regex is the last report's with `|r63-.*` added:

`python3 /legion/scratch/tmp/controls/check-manifest.py <worktree> <manifest> 'FLAKE-mirror-settle|r30-40-isolation-wait|r47-host-imports-.*|r49-work-copy-split-lines|r50-work-copy-.*|r51-receipt-.*|r52-receipt-.*|r53-.*|r54-.*|r55-.*|r63-.*'`

| Manifest | Regex | Result at e9c76eae |
|---|---|---|
| manifest-next20.tsv | the one above | `rows=587 dups=[] ok=587 bad=0` |
| manifest-budget.tsv | `'WSTART-.*'` | `rows=12 dups=[] ok=12 bad=0` |
| manifest-next21.tsv | the one above | `rows=588 dups=[] ok=588 bad=0` |

Every row passed on its first complete run, so I regenerated no patch and did not create `patches-next21/`. No row other than the new one patches one of the four files r63 changes.

The checker cleans up after each row and flags a dirty tree as `DIRTY`; none did. The worktree was also clean (`git status --porcelain --untracked-files=all` printed nothing) after the stopped run (see Caveats) and after the manifest-next21 run.

**Patch sums.** The three manifests name 578 distinct patch files: manifest-next20's and manifest-budget's 577, plus the new row's. I took their SHA-256 sums before the first run and checked them after the last one: `sha256sum -c` passed for all 578, so every sum matched. The new patch's sum is `50f51c9d90d7de4303c19418c5185efafa3efd754c8f75db6f41f05204bce2fe`. Lists: `/legion/scratch/tmp/mn21-scratch.vtl3u3/patches-all.list` and `sums-before.txt`.

**Test-name patterns.** The only test file r63 changes is `process-runner.test.ts`, and only the new row uses it. `git diff --name-only 87777de227bc e9c76eae` lists only the four harness files, so every other row's test file is the same as at r62 and r62's pattern results carry over: the same 41 misses, all of them the templated names listed before.

## Rows whose test files load the four changed files

I followed the import chains from each row's test file, with r62's rule (`reach62.py`) read from git objects at e9c76eae: `/legion/scratch/tmp/mn21-scratch.vtl3u3/reach63.py`, output `reach63.json`. The rule follows runtime imports (static `import` and `export … from` that are not type-only, side-effect imports, and `import()` or `require()` with a literal specifier) through any number of files. It also follows path strings that name a `.ts` or `.sh` file (a script a test may start). I also recorded type-only imports. A `git grep` for every importer and path mention of the four files gave the same answer.

**One row loads changed files at runtime: r63-command-written-in-place.**

| Row | Test file | What it loads |
|---|---|---|
| r63-command-written-in-place | `test/session/resume-replay/process-runner.test.ts` | It is one of the changed files. It imports `process-runner.ts` (`:13-23`, including `writeReplayCommand`). |

- **`process-preload.ts`:** no row's test loads it. `process-runner.ts` names it only as the child's `--preload` path, inside `runReplayProcess` (`:837`, `:863`), and no test in `process-runner.test.ts` calls `runReplayProcess`. The tests that do start it, `process-preload.test.ts:167` and `resume.test.ts:48`, are not row tests.
- **`process-runner.ts`:** besides `process-runner.test.ts`, only `resume.test.ts` and `rpc-smoke.test.ts` import it. Neither is a row test.
- **`contracts.ts`:** no row's test loads it at runtime. It declares only types: no `const`, `let`, `var`, `function`, `class` or `enum`. All 28 files that import it use `import type`, and with `"verbatimModuleSyntax": true` (`tsconfig.base.json:13`) those imports are erased. These 13 rows reach it only through such type-only imports:

  | Rows | Test file |
  |---|---|
  | r53-accounting-maintenance-query-unchecked | `resume-replay/accounting.test.ts` |
  | r51-receipt-reads-checked | `resume-replay/build.test.ts` |
  | r49-work-copy-split-lines, r50-work-copy-lines-unchecked, r50-work-copy-last-line-unchecked, r51-receipt-read-refuses-cut-tail, r52-receipt-read-parses-cut-tail | `resume-replay/control-evidence.test.ts` |
  | r53-observer-maintenance-reader-untagged | `resume-replay/process-observer.test.ts` |
  | r63-command-written-in-place | `resume-replay/process-runner.test.ts` |
  | r54-read-table-unclassified, r54-ledger-hand-list, r55-ledger-record-throw-holds-depth, r55-ledger-release-after-record | `session-read-methods.test.ts`, through `resume-same-harness.ts` and `resume-replay/position-oracle.ts` |

- The bun test preload (`scripts/test-preload.ts`) reaches none of the four files.
- r47's test, `build-preload.test.ts`, reaches none of them.
- No budget row reaches any of them.

**Rerun set for r63:** the one row r63-command-written-in-place. r63 changes no `src/` file, and no other row's test loads a changed file at runtime. [INFERENCE] The 12 type-only rows above load nothing new: their files type-check against `contracts.ts`, but Bun runs none of its code.

## Caveats

- No row has run at e9c76eae, the new row included. It is still unproven that the new test fails with the patch applied.
- [INFERENCE] The import read follows module imports and literal script paths. A test that starts a script by a path built some other way would not show up. r63 changes no file such a child could load except through `process-runner.ts` and `process-preload.ts`, and the grep above found every mention of both.
- The first run of the three checks, in one job, was stopped during the manifest-next21 run, after the manifest-next20 and manifest-budget lines had printed. Its time limit was too short. The worktree was clean when it stopped (no process left, `git status` empty), and manifest-next21 was then run again, alone, from the start.

## Files

- `/legion/scratch/tmp/controls/manifest-next21.tsv` (588 product rows)
- `/legion/scratch/tmp/controls/manifest-budget.tsv` (12 WSTART rows, unchanged)
- Reach: `/legion/scratch/tmp/mn21-scratch.vtl3u3/reach63.py`, `reach63.json`
