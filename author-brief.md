# Census controls: one run control per row, at the head

## Goal

INFRA-7923's Oh My Pi fork member (cybermonklabs/oh-my-pi) has a census that maps each class-audit row to the test that guards it: `/legion/scratch/tmp/audit-rows-e355fb52.md` (read its header for the file keys M, S, I, A, H, T, R, G, AS, SS). The architect's rule for the next census: every row closed by a test names a negative control **actually run at that head**, with the named test failing under it, plus its command or record. An inferred control closes nothing.

Your job: for each row of your group, write the control as a patch to the production code (never to a test), and prove with the shared runner that the row's named test fails under it. The final run of every patch happens later at the final head, in one clean checkout, with the same runner.

## How

- Your worktree is given in your task (detached at `e355fb5258996bfa465502bba51791fa5cee9226`, deps and native addon installed). Work from `packages/coding-agent`. Keep it clean between rows: make the edit, `git -C <worktree> diff > /legion/scratch/tmp/controls/patches/<ROW>.patch`, then `git -C <worktree> checkout -- packages`.
- A control removes the rule or property the row's fix added (the guard, the check, the lock, the report), or feeds the input the rule must refuse. Merely breaking the code (a throw, a syntax error, an unrelated deletion) is no control. Keep the patch the smallest edit that removes that one rule.
- Manifest: append one tab-separated line per control to `/legion/scratch/tmp/controls/manifest-<GROUP>.tsv`: `ROW<TAB>/legion/scratch/tmp/controls/patches/<ROW>.patch<TAB><test file relative to packages/coding-agent><TAB><bun -t pattern, exactly one test or a few named ones><TAB>pg-or-empty`. A row guarded at two lines gets two controls: `P15a`, `P15b`. Use a -t pattern that selects the row's named test(s) only.
- Verify each row: `sh /legion/scratch/tmp/controls/run-controls.sh <worktree> /legion/scratch/tmp/controls/manifest-<GROUP>.tsv /legion/scratch/tmp/controls/out-<GROUP> <ROW>`. It applies the patch, runs the test under the shared build lock and memory cap, takes the patch off, and appends a line to `out-<GROUP>/results.txt`. Only `result=fails` counts. Read the row's log (`out-<GROUP>/<ROW>.log`) to check that the failure is the assertion the row means, not something incidental.
- If no control that removes the row's rule fails its named test, do not change the test: report the row as a gap with the assertion or case that would fail (file:line and a sketch), and why the named test cannot see it.
- If the row's claim is wrong at this head (the line moved, the rule is gone, the test is gone), say so with file:line.

## Rules

- The pod is shared and has a memory guard. Every test run goes through the runner (it takes the lock); never run a test outside it; never run two at once. The lock may be held for a long time by other runs; queue behind it.
- Never run omp, a CLI or a script that opens sessions with the pod env (it points at the shared sessions database of every pod). bun test's preload strips those variables. PostgreSQL tests use `OMP_TEST_SQL_POSTGRES_URL=$LEGION_TEST_PG_DSN`, which the runner sets for `pg` lines.
- Edit only your worktree, your patch files, your manifest and your out directory. Commit and push nothing.

## Report

A table, one line per control: row, production file:line the patch removes, test file and name, the runner's results line (result, pass/fail), and whether the failure is the row's assertion. Then the gaps and wrong claims, each with file:line.
