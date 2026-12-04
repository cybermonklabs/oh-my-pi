# LINUX-2309: merge sami's tip into the approved member

## What this is
The Oh My Pi member (cybermonklabs/oh-my-pi, `legion/LINUX-2309-v6` = `ba27aa1de353f8fac04e01d8dc681fe1c5103713`, 12 commits on
`ba4388795919`, which is sami `3c770bea` plus one test fix) is approved. Before the release cut, sami's tip
`0a63f7b903a863a6d2bbdeeddb71c04026e3e8a7` (72 commits past `3c770bea`) is merged into it: a merge commit, no rebase, no squash.
The 72 commits change 29 of the member's 175 files (`S/overlap29.txt`; the member's files `S/member175.txt`, sami's `S/sami-files.txt`).
`S` = `/legion/scratch/tmp/tmp.2Ek8acaNT9`. The merge is in progress in `S/wt-merge` on local branch `r13-merge` (HEAD `ba27aa1d`,
MERGE_HEAD `0a63f7b9`), with 31 conflict blocks in 7 files: agent-loop.ts (2), agent.ts (1), agent-session.ts (16),
model-controls.ts (4), session-provider-boundary.ts (1), session-tools.ts (2), turn-recovery.ts (5).

## Keep both sides, and keep R3 on every path
Read R3 in `S/spec16.md` (line 42, `:raw`) and the Design paragraphs it names. In short: a session keeps the model it REQUESTS
(`AgentSession.#requestedModel`) apart from the ROUTE that serves it (`agent.state.model`); a person, an extension, prewalk, a plan
handoff, startup and resume write only the requested model; only the router writes the route, once per run in the run's route hook
(`Agent.#chooseRunRoute`) and between runs in `#serveRequestedModel`; the route stays fixed for the run; a choice that must take effect
inside a run ends the run at its turn boundary (`Agent.endRunAfterTurn`, `#continueInNewRun`); the error handler is the one record site;
the call guard refuses a cooling route (except the walk-only usage record). sami's 72 commits add "tagged" queued input (tagged model
aliases, tagged thinking effort, tagged prompt context, withdrawable input, attachments, prewalk state restored on withdrawal). Where
sami's code writes a session's or agent's model or effort, it must write the REQUESTED model (and the route only through the router);
where it reads the model to decide what to send, it reads the run's route. Keep every behaviour of both sides otherwise. Also check the
auto-merged hunks of the 29 files for such writes (the paths sami ADDS included): `git diff ba27aa1d..0a63f7b9`-side changes that call
`agent.setModel`, `setModelTemporary`, `state.model =`, effort setters, or read `this.model` to choose a provider request.

## Then
1. Resolve, run no build in the pod, commit the merge (message: `merge: sami 0a63f7b903 (v18.18.6-sami.20261204-094212) into the
   LINUX-2309 member` plus a body listing each conflict and its resolution in one line each, and `Dispatch: LINUX-2309`).
2. Push to `legion/LINUX-2309-v11-merge` (it exists at `ba27aa1d`; fast-forward). Never push to `legion/LINUX-2309-v6`.
3. Jobs (never bun in the pod): `bash S/jobrunner/run-omp-tests.sh [--check] <pushed-sha> <label> <files...>`, labels `r16merge-<n>`.
   Run the c-member-tests list at the merge: `bash S/jobrunner/make-list.sh S/wt-merge` gives it (split it in 4 parts of about 70
   files; the last with `--check`), and the 30 row files (`packages/coding-agent/test/model-route-rows*.test.ts`).
4. A failure: run that file at sami's tip `0a63f7b903` and at the member `ba27aa1d` in Jobs. One that fails at the merge only is yours:
   fix it in a commit after the merge (the merge commit stays), push, rerun. A 5 s timeout that fails at the merge: run the file alone
   4 times at the merge and 4 times at the commit it last passed at, and report each result.
5. Rules: one git command at a time; scratch only under /legion/scratch/tmp; print no credential; a 429 from the model gateway: wait a
   minute. A new branch push that fails with "Unable to determine if workflow can be created" needs the branch created at an existing
   commit first.

## Report (final message, at most 40 lines)
Merge commit SHA and any later fix commits; each conflict block (file, what each side did, how you resolved it, R3 note); each
auto-merged R3-relevant hunk you changed or checked; the Jobs (label, name, pass/fail/skip, check:types); failures and their
comparison at 0a63f7b903 and ba27aa1d; and the model you ran as.
