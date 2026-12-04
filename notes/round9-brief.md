# LINUX-2309 round 9: what changes from the round-8 brief

Follow /legion/scratch/tmp/tmp.2Ek8acaNT9/BRIEF8.md (R3's rule, the classes, the method, Jobs, git rules, report format), with these changes:
- The head the reviews read is `53d7e365142fa8e89826d12d2d508f96fd327759` (legion/LINUX-2309-v6). Your worktree is
  `S/wt9-<slice>` on local branch `r11-<slice>`, at the integration commit `aca7921435`, whose tree is the tree of `53d7e365`.
  Your GitHub branch `legion/LINUX-2309-v9-<slice>` already exists at `aca7921435`: push fast-forward only.
- Reviews: `S/sol9.md` (Sol, "Blocking findings" 1) and `S/kimi9.md` (Kimi, "Blocking findings" 1-3); round summary `S/r9.md`.
- Row file: `packages/coding-agent/test/model-route-rows-round9-<slice>.test.ts`, describe
  `c-member-tests rows: review round 9 of the member (53d7e365), <slice>`, test names `round 9, <Sol|Kimi> finding <n> (<title>): ...`.
- Labels `r12<slice>-<n>`. Controls, built with `S/jobrunner/make-ctl.sh <base> HEAD S/wt9-<slice>` from your rows commit, on two
  bases: `53d7e365142fa8e89826d12d2d508f96fd327759` -> branch `legion/LINUX-2309-v9-ctl-53d7e365-<slice>`, and
  `ba4388795919dfbe815082c012484df7b64584c5` -> branch `legion/LINUX-2309-v9-ctl-ba438879-<slice>`. A new branch push can fail with
  "Unable to determine if workflow can be created": push the base commit to the new branch name first, then the control commit.
  A row must fail at 53d7e365 for its finding's reason, else it is NOT REPRODUCED.
- Final `--check` Job at your head: all row files in your tree (26 with yours), the existing tests of the code you change, and
  every test file that the round-8 fix of your area touched.
