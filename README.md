LINUX-2309 v6 build notes and Job runners (scratch branch, not for review).
Rebuild a work dir: clone cybermonklabs/oh-my-pi (full, no blob filter) to $TMPDIR/r2309w/omp-full;
copy jobrunner/ to $TMPDIR/r2309w/jobrunner; there run `gcloud container clusters get-credentials`
for theorem-multikueue and theorem-us-central1 into multikueue-kubeconfig and central-kubeconfig
(agent-infra legion/references/reads.md, "The MultiKueue manager"), and save the bash block of the
running-heavy-jobs skill's references/job-where.md as job_where.sh. Branches: legion/LINUX-2309-v6
(member), -v6-wip, -v6-tests, -v6-rows, -v6-ctl-<base>.
## State at 2026-12-03 15:10Z (pod replaced 15:34Z)

### Branch heads
cybermonklabs/oh-my-pi:
- legion/LINUX-2309-v6 = 2067fc24 (member work in progress, NOT squashed; fast-forwards from spike 1c5d4f73 on ba438879). Includes v6-tests 09a3c7c9 and v6-rows (a2045e0f/fa33e5bd).
- legion/LINUX-2309-v6-tests = 09a3c7c9 (TestsV6 green: h20-a 801/0 with types clean; h19-b 1013/1/7, the 1 = bug 41; h19-c 3610/0/14 types clean). Changed/removed table: notes/TestsV6-changed-tests.md (62 rows).
- legion/LINUX-2309-v6-rows = fa33e5bd (72 row tests pass at a2045e0f). Controls: -v6-ctl-ba438879 080749c1, -v6-ctl-7f9a840a eab14c27, -v6-ctl-d7d62f1e 28576585, -v6-ctl-756d44ac f01a47d6 (rebuild with notes/RowsV6 make-ctl.sh <base> HEAD at the final head).
- legion/LINUX-2309 = 756d44ac (old member, unchanged); legion/LINUX-2309-bench-timeout = ba438879.
cybermonklabs/legion:
- #6849 linux-2309/fallback = 109ca792 (pi-legion R4: recordFailure only, no setModel/walk; fallback-chain.ts deleted). Body not yet updated (draft pr6849-body.md in Legion6849v6 notes dir).
- #6878 linux-2309/hold-cleanup = d6fea304 (merged #6849 forward). Body not yet updated.
- controls: linux-2309/legion6849-control-6849 e961c454, linux-2309/legion6849-control-6878 81575f1d.

### Done
- Spike (step 1) pass: 1c5d4f73; Jobs spike2309-v6-1 3/0, spike2309-ctl-5 0/3.
- Step 2 source: two fields, per-run route hook (session, advisor, side requests), model_cooldown/context_overflow stops, one record site, pi-ai guard (incl. remote compaction), cooldowns in transcript, chain-wide compaction, modes/ readers, docs, changelog; recordFallback, startup chain walk, advisor fallback/pre-batch check, fallbackRevertPolicy deleted.
- Extension API: ctx.models.recordFailure(model,{reason,untilMs?}) / cooldownUntil(model) / current().
- c-legion-tests bun at #6849 head and #6878 head: pi-shared 21/0, pi-legion 257/0/4 skip, pi-envoy 1060/1/8 (AskGate, also at main), tsc 0, lint 0; controls fail as required (see Legion6849v6 notes).

### Left
1. IntegratorV6: bug 41 (infra-6974 gateway snapshot, racy prompt refresh; root cause and plan in notes/IntegratorV6-notes.md), the automatic compaction loop's summary request takes no route choice (session-maintenance.ts ~6244; TestsV6 found it), then full run (SrcV6/make-list.sh, ~228 files, three Jobs, --check) at the head, the four controls with the final rows, squash (IntegratorV6/squash.sh <green-sha>, tree equality), force-push legion/LINUX-2309-v6 with lease.
2. Legion6849v6: collect Go results (Jobs below), compare head vs control names, fill both PR bodies, record c-legion-tests at both heads (Dispatch refuses "pass" with skipped cases: record as Dispatch requires and say so).
3. Router2309: reply to dispatch://LINUX-2309/comment/5efa4128-2ed8-463e-b73a-ed1879ac6f80 with heads and counts; round-5 rows not failing at 756d44ac: finding 10 (a test assertion; its row is row (i), passes everywhere by design), finding 17 (not reproduced: the advisor came back at high effort in three setups); hook place = runLoopBody at config.chooseRoute before the first getSteeringMessages, not agent-loop.ts:1507 (by then the run has emitted its input and holds its one context copy; it also runs per request); report to Main.

### Jobs still in builds-linux at the release (followers die with the pod)
Read a Job's log from Cloud Logging by job name (agent-infra legion/references/heavy-work.md, "Read the log from Cloud Logging"), or rerun.
- #6849 head 109ca792: legion6849v6-h3-gosup job/linux-2309-legion-test-x6pfm; legion6849v6-h3-godaemon job/linux-2309-legion-test-xllvp
- #6849 control e961c454: legion6849v6-c1-gosup xvlfb; c1-godaemon fpwsh; c1-member tnbbx
- #6878 head d6fea304: legion6849v6-h6878-gosup twt8n; -godaemon cxvv8; -goextra nmsqv
- #6878 control 81575f1d: legion6849v6-c6878-gosup sq78l; -godaemon t8d5w; -goextra gpphx
- integratorv6-headdiag-1 job/linux-2309-omp-test-9b8x6, integratorv6-headdiag-2 job/linux-2309-omp-test-7lch8 (bug 41 diagnosis only)
