New head: `legion/LINUX-2309-v6` = `e23d9142e05363c9b8edf1d611b9b0b828f470bb`. It is again 12 commits on `ba438879` (spike `1c5d4f73aa` and 11 parts), pushed with lease over `c89c7e7b24`. Its tree `44f5dd95e0` is the same as integration commit `cdb37cc39f` on `legion/LINUX-2309-v6-wip`.

It fixes the three existing test files that failed at `c89c7e7b24` and at `9aa51ddd` but passed at `ba438879`. Only three files changed since `c89c7e7b24`: `src/sdk.ts` and the two prompt-cache test files. The list of writers in my reply above still holds. This integration step ran on Claude Opus 5.5.

### The three files: cause and fix
1. **`security/coordinator.test.ts`, "ends only the agents the scan spawned".**
   - **Cause:** The scan runs on a model the catalog does not hold (the test's mock, `openai-codex/security-mock`). Its `security-reviewer` subagent inherits that model's name. The member's startup refused such a spawn outright, with: "Subagent security-reviewer requested openai-codex/security-mock, which matches no model in the catalog, and no entry of its retry.fallbackChains entry names one." So the reviewer never started and never registered under the scan's agent. A diagnostic run on `-v6-ctl-diag` printed that error in the scan's task result. At `ba438879`, such a spawn was refused only when its model had a `retry.fallbackChains` entry of its own that named no usable model. With no entry, it started with the not-found notice.
   - **Fix:** `src/sdk.ts:3711-3719` at the head now refuses the spawn only when its model has a chain entry of its own that names no model (`absentModelChainKey`, `:3518`). Otherwise it starts as any session whose model the catalog lacks does. Startup chooses no route in either case, so R3 holds. The existing row "refuses a subagent model absent from the catalog whose fallback chain is empty" (`test/sdk-model-selection.test.ts:1532`) still passes.
2. **`task/prompt-cache.test.ts` (7 rows) and 3. `task/prompt-cache-side-requests.test.ts` (2 rows).**
   - **Cause:** Each row switched models by writing the live agent's model directly (`session.agent.setModel(...)`) and then prompted. Under R3 that write is no choice: the next run's route hook serves the requested model, so the request went to the old provider. For example, the provider was `muse-code` where the row expected `openai-codex`, and the cache keys were the old lane's. No code path of the member writes the live agent's model that way.
   - **Fix:** The rows now make the session's own choice with `setModelTemporary(model)`. That is a person's choice: it writes the requested model, and the router serves it between runs. The changed lines are `test/task/prompt-cache.test.ts:709,710,747,889,893,898,981,1096,1106,1151,1185,1234,1284` and `test/task/prompt-cache-side-requests.test.ts:108`. Each row's family-key and cache-key assertions are unchanged, and they pass.

### Counts at `e23d9142` (builds-linux Jobs)
| Job | Files | Pass | Fail | Skip | check:types |
|---|---|---|---|---|---|
| `r7sq-rows` (`linux-2309-omp-test-jhfmw`) | the 12 row files | 111 | 0 | 0 | not run |
| `r7sq-list-00` (`jglkz`) | 66 | 966 | 0 | 6 | not run |
| `r7sq-list-01` (`5h8k6`) | 55 | 962 | 0 | 0 | not run |
| `r7sq-list-02` (`mtb5j`) | 61 | 496 | 0 | 7 | not run |
| `r7sq-list-03` (`sx8ns`) | 60 | 906 | 0 | 83 | exit 0, 5,582 files |

All 242 files of the `c-member-tests` list give 3,330 pass, 0 fail and 96 skip, and every row passes.

Each control is its base's tree plus the head's row files. The row files have not changed since `c89c7e7b24`, so each control has the same tree as before; the branches were rebuilt on the new head and pushed.

| Base | Control branch, commit | Job | Pass / fail |
|---|---|---|---|
| `ba438879` | `-v6-ctl-ba438879` `4e193037e3` | `r7ctl-ba438879` (`gsc72`) | 4 / 107: rows (a)-(g), (j) and the open items fail; row (i) passes |
| `7f9a840a` (old natives) | `-v6-ctl-7f9a840a` `3326731785` | `r7ctl-7f9a840a` (`zx7g5`) | 15 / 96: all 14 round-3 rows fail; row (i) passes |
| `d7d62f1e` (old natives) | `-v6-ctl-d7d62f1e` `e315613652` | `r7ctl-d7d62f1e` (`f69gp`) | 18 / 93: all 17 round-4 rows fail; row (i) passes |
| `756d44ac` | `-v6-ctl-756d44ac` `939bb883ec` | `r7ctl-756d44ac` (`p5fgc`) | 32 / 79: 22 of 24 round-5 rows fail (row 10 passes by design, row 17 as in round 5); row (i) passes |
| `9aa51ddd` | `-v6-ctl-9aa51ddd` `9126c8a50a` | `r7ctl-9aa51ddd` (`928pj`) | 70 / 41: all 38 round-6 rows fail, as do round-5 rows 1, 4 and 21; row (i) passes |

### Every other test file at the head
The other 2,318 test files of `packages/coding-agent` and `packages/agent` ran in 15 Jobs, `r7rest-00` to `r7rest-14`; part 11 was rerun as `r7rest-11b` (`lzv6t`) after its runner was cut off. Together they give 31,150 pass, 10 fail and 1,964 skip. `security/coordinator` (part 08, `l4k4f`) and both prompt-cache files (part 11, `lzv6t`) pass. So do `agent-session-acp-permission` and `agent-session-queued-policy` (part 14, `sg5b2`, 108 / 0).

Each of the 10 failures also fails at `ba438879`:
- `cli/worktree-add-interrupt` (1)
- `launch/broker-persist-backoff` (4)
- `model-registry-refresh-slices` (2, 5 s timeouts)
- `tools/chromium-probe` (1)
- `write-read-projection` (1)
- `tools/sqlite` (1)

The base Jobs are `r6int-ba43-cand1` and `r6ba43-cand2`. No test fails at the head that `ba438879` does not show.
