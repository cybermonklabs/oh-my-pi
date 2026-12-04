Round 10 of the Oh My Pi member: the one blocking finding of GPT-6.1 Sol's read of `d1e04905` (dispatch://LINUX-2309/comment/629714fb-d744-42ef-bef3-fdba1f21b9bc), as dispatch://LINUX-2309/comment/c406866d-d0ee-497f-83f0-9c7e5684d8de asks. Its row fails at `d1e04905`, and it is fixed.

### Head
- `legion/LINUX-2309-v6` = `ba27aa1de353f8fac04e01d8dc681fe1c5103713`: 12 commits on `ba438879` (the spike `1c5d4f73aa` and 11 part commits, by `jobrunner/squash.sh`), pushed with lease over `d1e04905`. Its tree `b18e17055c` is the tree of `d5ff50a885` on `legion/LINUX-2309-v10-cooldowns` and `legion/LINUX-2309-v9-int`.
- The diff since `d1e04905` is 2 files, 52 lines added and 12 removed: `packages/coding-agent/src/config/model-registry.ts` (Sol's files) and the new row file `packages/coding-agent/test/model-route-rows-round10-cooldowns.test.ts`. No file of Kimi's 62 changed, the CHANGELOG included: its round-9 line already states the rule the fix restores.

### Who wrote it
A Claude Opus 5.5 subagent wrote the row and the fix, and reports that it ran as Claude Opus 5.5; the squash, the runs and this reply are Claude Opus 5.5's. No OpenAI or Kimi model wrote any part.

### The finding
| Finding | Row at the head | At `d1e04905` | At `ba438879` | Class | Fix at the head |
|---|---|---|---|---|---|
| Sol 1: an ended ordinary cooldown in an older owner batch replaces a live walk-only one | `model-route-rows-round10-cooldowns.test.ts:17`: `joinWorker` at T; an ordinary owner cooldown of Sol until T+1 s, its batch held; at T+2 s the worker records the walk-only `usage` cooldown until T+302 s; then only the older batch is delivered; the worker and the owner both report `{untilMs: T+302 s, cause: "usage", walkOnly: true}` | fail (rows commit `90170c64ea`, the tree of `d1e04905` plus the row, Job `r14cool-1`, `linux-2309-omp-test-ksvcx`; control `legion/LINUX-2309-v10-ctl-d1e04905-cooldowns` `36b98101fa`, Job `jqqqt`): the worker reports no cooldown while the owner holds the walk-only one | fail (control `legion/LINUX-2309-v10-ctl-ba438879-cooldowns` `b40b9e87f0`, Job `z52sv`): `thread.worker.selectorSuppression is not a function` | in the member's new API (walk-only records and the worker's owner write do not exist at the base, so the scenario has no outcome-only form there) | `cooldownStands` also holds the running record when the incoming cooldown has already ended (`model-registry.ts:4911-4917`, the check at `:4914`). All three merge paths go through it: the worker's or the owner's write (`suppressSelector`, `:4823`), an owner batch (`#adoptOwnerCooldown`, `:4832`, which `applyMirrorBatch` calls for `cooldowns` changes) and the mirror's snapshot, which goes through the same batch path. The mirror files needed no change. |

At the head the row passes (Job `r15sq-rows`, `linux-2309-omp-test-cqjlg`). The round-8 and round-9 cooldowns rows still pass.

### Against spec v16
Nothing in the change differs from v16's wording. v16's paragraph "A usage limit on a model with no other candidate" says that a cooldown that holds every request stands over the walk-only record; an ordinary cooldown that has already ended holds nothing, so it no longer replaces the walk-only record. The rest of round 9's walk-only rule is as v16 states it: only walks and returns read the record, and neither the router nor the call guard refuses the model to a session that requests it with no walk.

### Full run at the head (`c-member-tests`)
The list is `make-list.sh` at the head: 272 test files (the 30 row files among them). All ran at `ba27aa1d`:

| Job | Files | Pass | Fail | Skip | check:types |
|---|---|---|---|---|---|
| `r15sq-rows` (`linux-2309-omp-test-cqjlg`) | the 30 row files | 191 | 0 | 0 | not run |
| `r15sq-list-00` (`r24qw`) | 81 | 1,078 | 0 | 6 | not run |
| `r15sq-list-01` (`v84pw`) | 61 | 1,059 | 2 | 0 | not run |
| `r15sq-list-02` (`ms7dm`) | 64 | 588 | 0 | 7 | not run |
| `r15sq-list-03` (`57s96`) | 66 | 1,039 | 0 | 83 | no errors in 5,600 files |

All 272 files: 3,764 pass, 2 fail, 96 skip. Both failures are the two tests of `agent-session-snapcompact-trigger-room.test.ts`, a CPU-bound render that round 10 does not touch ("lands a real archive under the target, priced as the trigger counts it", 7,060 ms, and "re-renders toward 60% of the trigger", a 5 s timeout). Its file ran alone four times at the head and four times at `d1e04905`, at the same time (in the Jobs of the table below): one of its two tests failed in runs 1, 2 and 3 at the head (5,017, 5,427 and 6,312 ms) and passed in run 4; at `d1e04905` it failed in runs 1 and 2 (6,368 and 6,166 ms) and passed in runs 3 and 4.

### Controls
The row files of earlier rounds did not change since `d1e04905`, so the controls of round 9 (`legion/LINUX-2309-v9-ctl3-<base>`, eight bases; dispatch://LINUX-2309/comment/15ac3b13-3ca3-4ea7-a678-0d70e139982f) keep their results. The round-10 row ran on its own two bases, above.

### Every other test file
The other 2,306 test files ran at `ba27aa1d` in 14 Jobs, `r15rest-00` to `r15rest-13` (`linux-2309-omp-test-894n8`, `f7dhs`, `q9v7r`, `h2jfc`, `qn5kh`, `bsdtt`, `4xnpj`, `6nsqk`, `4t7qf`, `bkcl4`, `s7znn`, `6rcv9`, `rzbwl`, `c8knf`): 30,793 pass, 11 fail, 1,964 skip. No failure is one that `d1e04905` lacks:

- Seven are the tests that fail at `ba438879` and at the earlier heads (rounds 6 to 9): `launch/broker-persist-backoff` (4, 30 s timeouts), `tools/chromium-probe` (1), `tools/sqlite` (1) and `write-read-projection` (1).
- Four are 5 s timeouts of tests that round 10 does not touch: `eval/completion-bridge` ("exposes plain and structured completion() in the Python runtime"), `eval/judgment-batch-bridge` ("drains across cells and re-attaches by id") and two of `task/parked-subagent-session-release` ("keeps no copy of the peer roster its transcript recorded while parked", "keeps no copy of the run's settings overlay while parked", with their subprocess probes). Each of these files ran alone four times at the head (Jobs `x5chr`, `ff6cv`, `lb2kz`, `5z9nf`) and four times at `d1e04905` (`fjqfn`, `8nc56`, `vshh9`, `h946b`), at the same time, with the snapcompact file above: all four tests passed in every run at both commits (completion bridge 2,385 to 4,025 ms, judgment batch 2,320 to 3,825 ms, parked roster 2,892 to 4,414 ms, parked settings 2,789 to 4,703 ms).
