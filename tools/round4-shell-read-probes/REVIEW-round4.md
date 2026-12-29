# Request changes

Do not ship `ef850635ec5d27a425a31f601ae649148f576771` in `sami`. I verified its sole parent `c0944ab14dedb91f1c461e8908b7dee79cd21a3f`, tree `3b04ffab77df2aa8c476077befb2bdc20dda2529`, and diff of 20 files with 1,497 additions and 71 deletions. The candidate fixes the ordinary Bash deadline case and closes several descriptor routes. It also turns bytes the parent treats as a comment or as the value of `read` into executable shell commands.

**Worst new effect in daily agent use.** A long input can cause the candidate to run commands embedded in the same line or logical record it just refused, under the agent's own permissions, where the parent would have consumed the text as a comment or data.

## Findings

Line references are to the exact candidate. `comment_canary.py` writes one comment line containing 256 MiB plus enough bytes to cross the cap, followed on the *same line* by a command that only prints `SAME_LINE_CANARY`. In all seven arms the parent printed `REFUSE=0` with no canary. The separate `short` and `short-child` controls showed the readers execute a valid short input. The production mutants listed below check which guard closes each route.

1. **High. Native children receive refused bytes from OS pipes and sockets.** `crates/pi-shell/src/bash/vm/command.rs:6605` returns `StdioSpec::Inherit` at line 6616 even for marked input. `crates/pi-shell/src/bash/fd.rs:280` sets the mark before a best-effort seek. `crates/pi-shell/src/sys/fs.rs:1103` exposes the OS handle irrespective of whether a seek works. `comment-head.log` printed `REFUSE=1`, `SAME_LINE_CANARY`, `CHILD=0` through stdin, an inherited fd 3, and a Unix socket. `comment-block-native.log` preserved `REFUSE=1` and removed the canary in all three arms by substituting null input only at marked child descriptors. `raw-regular` showed that the existing seek protects the ordinary regular-file case. `memory-pump` blocked the canary with the guard in `poll_read_direct` and printed it when that guard was removed.
2. **High. Aliases established before shell startup receive separate marks.** `crates/pi-shell/src/bash/vm/mod.rs:1926` wraps stdin, and line 2438 wraps each inherited extra descriptor independently. `FdRef::open` starts a fresh mark. `/usr/bin/bash` prepared `exec 3<&0`, then replaced itself with the candidate. The candidate refused `. /dev/stdin` and its own `. /dev/fd/3` executed the same-line canary. The parent and the separately opened fd 3 control both behaved as expected. `extra-head.log` shows fd 3 can supply ordinary small input, and a genuinely separate fd 3 still returns `INDEPENDENT` after refusal. No second native process handles the refused bytes in the failing arm.
3. **High. zsh multiple-input redirection marks the wrapper while a source remains readable.** `crates/pi-shell/src/bash/vm/redir.rs:1452` combines input sources and line 1454 wraps them in a new `FdRef`. The wrapper reads from the current underlying source at line 2191, and its seek returns `Unsupported` at line 2207. `setopt MULTIOS; exec 3<&0; . /dev/stdin <&3 </dev/null` withdrew from the input at the limit. The following `. /dev/fd/3` ran `SAME_LINE_CANARY`. The wrapper arm printed `REFUSE=127` with a misleading `no such file or directory` diagnostic, and its short control printed `MULTIOS_WORKS` with status 0. Evidence is in `comment-head.log` and `routes-head.log`.
4. **High. The cumulative limit on backslash continuations leaves the remainder of the logical line to the script parser.** `crates/pi-shell/src/bash/vm/builtins/io.rs:595` counts prior parts and returns `TooLong` at line 597 without marking fd 0. Each physical line was below 256 MiB. The parent assigned the final `printf` to `v` with `READ=0` and printed `DONE`. The candidate reported `READ=1 V=`, then executed `CONTINUATION_CANARY` and `DONE`. Adding the missing mark at the cumulative-cap branch suppressed both commands while preserving the diagnostic and read status. See `continuations-base.log`, `continuations-head.log`, and `continuations-mark.log`.
5. **Medium. Yielding between chunks replays already completed parts of a continued read.** `crates/pi-shell/src/bash/vm/probe.rs:460` yields every 1 MiB or 4,096 reads. `crates/pi-shell/src/bash/vm/builtins/io.rs:568` recreates `LineState` on reentry and line 599 feeds the cached earlier parts into it again. Two 8 MiB parts took 0.68 s on the parent, 1.54 s on the candidate, and 0.80 s with the yield removed. Two 16 MiB parts took 1.45 s, 4.14 s, and 1.64 s respectively. The equal 128 MiB parts finished in 10.90 s on the parent and hit the candidate's 180 s probe bound. The asymmetric cross-limit fixture in finding 4 reaches the same limit branch with only a 32 KiB first part. These are development-build measurements.
6. **Medium. Two committed tests let their named regression survive.** `crates/pi-shell/tests/process_input_limit.rs:251` passes when descriptor duplicates take their own copy of the mark because the regular-file seek protects both. It goes red when the mark and seek are both removed. The separate pipe test at line 338 correctly goes red when just sharing is removed. The zpty test at line 111 still passes when the small write is dropped from production because it asserts only its reported status, and its small arm uses an argument while its large arm reads stdin. For the tested regular-file native path, line 276 goes red when the seek is removed. It has no OS pipe or socket arm, where the candidate itself is red. See `mutant-summary.log` and `comment-head.log`.
7. **Low. The provenance and coverage statements in the commit message need correction.** The cited `c4b40f06a40ff4a77b0e18e2e5d2c1b5c6e0b87f` did not resolve. The locally available upstream commit is `c4b40f0698d7d25ac7a0d9435d35c12df6f2f680`. Its `crates/pi-shell/src/bash/vm/exec.rs:2271` returns `None` on the error and contains no 126/2 handling at this branch. Its tree has no `read_runaway_kit.rs` to compare with the candidate's pruning claim. The nine-file count is true against the actual object. The statement at candidate `crates/pi-shell/src/bash/fd.rs:274` that pipes, terminals and sockets reach children through a pump is false for the tested OS-backed pipe and socket. The claim that every handle on one open file description shares the mark is too broad, as finding 2 demonstrates.
8. **High. Restoring the current frame format clears the refusal on the same input.** `crates/pi-shell/src/bash/vm/frames.rs:135` has no refusal flag in `FdObjImage`, and line 225 rebuilds standard input with `FdRef::open`. The deterministic engine fixture ran identical input with and without externalize/restore. Both runs printed `REFUSE=1`. Only the arm with six completed restores executed `SNAPSHOT_CANARY`. The failure reproduced on pristine candidate source in `scope-exact.log`; `scope-results.log` pairs a good independent read in the same process with the process-global-mark control that suppressed it.
9. **High. Embedded utilities can receive the same refused bytes without a native child.** `crates/pi-shell/src/extras.rs:221–235` duplicates a real OS handle without checking the refusal. In `scope-exact.log`, the pristine candidate's `execute_shell` ran the in-process `cat` with `PATH=/definitely-missing` after refusing fd 3. It printed `REFUSE=1`, the exact refused suffix `x ; printf 'SNAPSHOT_CANARY\n'`, and `CAT=0`. This is a separate handoff from `stdio_spec`. The observed effect in this arm is disclosure of the refused bytes to a later consumer.

## Reader routes and boundaries

| Route | Candidate observation and control |
| --- | --- |
| Virtual fd duplication and redirection | `exec 3<&0` before or after refusal stopped the shell reader on a pipe. Refusing through fd 3 also stopped fd 0. The short pipe yielded `READ=0 V=hello` and `TAIL`. Shell redirection installs an fd reference. Kernel duplication before the process starts is finding 2. |
| `sysopen` fd aliases and flags | zsh `sysopen -o cloexec` on `/dev/fd/0`, before and after refusal, and `/proc/self/fd/0` all opened successfully and delivered no tail. Refusal through a `sysopen` duplicate stopped the original. The committed pipe row checks the `read -r` path and returned `READ=1` on both the candidate and the copy-forward mutant. Only the mutant printed `TAIL`. `fdprobe.rs:239` uses `dup`; `fd.rs:254` changes flags separately. |
| Subshells, coprocess and process substitution | Subshell refusal stopped a following subshell. Reading the coprocess's output and the process-substitution pipe again yielded no tail after a limit error. `exec.rs` clones fd tables and installs endpoints, so these routes use the same marked reference. |
| Native, embedded utility, in-memory pump and zsh wrapper | Raw native stdin, fd 3, and Unix socket leaked as in finding 1. A child with an inherited pipe, gated to start reading after refusal, executed the canary as well. A sequential native read of a regular file saw EOF, while a child that explicitly sought backwards read the tail. A native utility inside `execute_shell` received the refused bytes as in finding 9. The in-memory pump blocked the canary until its guard was removed. The zsh wrapper leaked as in finding 3. |
| zpty | The oversized stdin write returned `BIG=1` and the limit diagnostic. In a separate `/usr/bin/cat` pseudo-terminal check, the small argument and small stdin writes each returned `WRITE=0 READ=0 LINE=[hello\r\n]`. The committed success-status check still accepted a mutant that discarded the small write. |
| FIFO, regular reopen and numeric proc path | A shared FIFO descriptor gave `REFUSE=1 NEXT=0` with no canary. Reopening the same live FIFO gave `REFUSE=1 TAIL NEXT=0`. A fresh open of the process's `/proc/$REAL_PID/fd/0` also read the remaining bytes of an anonymous pipe and executed the same-line canary. The parent passed the same ordered tests without canary execution. Reopening a regular file by name with `sysopen` returned `FIRST=#`, a fresh read from the start. A separate file returned `NEXT=0 V=UNRELATED`. |
| Snapshot and session isolation | An uninterrupted run blocked the refused tail, and six successful in-process restores exposed it. A fresh engine session in the same process read `READ=0 V=independent`. The process-global-mark mutant suppressed that unrelated read. The separate process-shell fault injector crossed its 30 s bound in both trees without a restore receipt. |
| Raw pseudo-terminal | `terminal.py` showed the terminal-inheriting native reader receive `TTY=x ; printf 'SAME_LINE_CANARY\n'` after `REFUSE=1`. Both revisions returned `READ=0 V=hello` on ordinary terminal input. Both reported 142 in the timed terminal arm, which did not ensure the terminal was always ready. |

`poll_read` checks the mark before inspecting queued feeds, and `poll_read_direct` checks before calling the file held by `FdRef`. In `feed-results.log`, a fixture first read one real queued byte and verified another was ready. After the mark, the production guard returned `Ready(Ok(0))` and left one queued byte. Removing only the pre-feed guard returned `Ready(Ok(1))` and consumed that byte. Removing only the direct guard separately exposed the in-memory pump tail.

## Deliberate gaps and frame version

- A live FIFO reopen reproduced the claimed gap. On the candidate, only the distinct live open read `TAIL` after `REFUSE=1`. On the parent, the initial source accepted the input and printed `TAIL` before `REFUSE=0`. The second open took input from a later writer and printed `NEW_WRITER`. The cap and its refusal are new. The two opens access the same queue while the first writer is alive.
- An oversized here-document on the candidate printed `BODY=first` and exited 0 after an input-limit diagnostic and a premature-EOF warning. The parent reading the same oversized but complete input printed `BODY=first` and `AFTER` with status 0. At real premature EOF, both printed `BODY=first`, warned, and exited 0. The claimed 126/2 comparison is unverified against a later upstream object and contradicted by the cited object's limit-error branch.
- Bash `read -t .15 -n 1` and `read -t .15 -N 1` against `/dev/zero`, and `select` with `TMOUT=1`, crossed the 2.5 s probe bound on both trees. The candidate printed the select menu before the bound. Plain Bash `read -t .15` against `/dev/zero` returned 142 in approximately 0.15 s on the candidate and crossed the bound on the parent. Both read `/dev/null` as EOF with status 1.
- The broader zsh deadline claim also needs qualification. Plain zsh `read -t0.15` on `/dev/zero` crossed 2.5 s on both revisions, with `/dev/null` giving status 1 without a syntax error. `crates/pi-shell/src/bash/vm/builtins/zsh_vars.rs:656` leaves `bash_read` false. See `dialects.log`.
- `Probe::Input` gained the serialized `bash_read` field at `crates/pi-shell/src/bash/vm/proc.rs:2869`. The package version is `18.18.6` and intermediate representation version is `22` in the parent, candidate and upstream object. Their frame versions are 61, 62 and 61 respectively. `engine.rs:206–211` uses all three values for build identity. `frames.rs:870–881` checks the header before decoding the body, so the bump rejects an old frame layout as incompatible. The existing header test exercised same-version acceptance and older-version rejection. The exact old-image failure class without the bump remains unverified.

## Runs

Counts for hand-built probes are against their stated expectation, separate from the Cargo suite. Each production mutant below starts from `ef850635ec5d27a425a31f601ae649148f576771` and changes only the named behavior in a private checkout.

| Commit | Command or probe | Rows run | Pass | Fail | Skip |
| --- | --- | ---: | ---: | ---: | ---: |
| `ef850635ec5d27a425a31f601ae649148f576771` | `cargo nextest run -p pi-shell --no-fail-fast` | 3921 | 3920 | 1 | 18 |
| `ef850635ec5d27a425a31f601ae649148f576771` | `cargo nextest run -p pi-shell --test frozen_job_list_forks -E 'test(=a_kill_after_a_foreground_command_is_reaped_by_the_next)' --no-fail-fast` | 1 | 0 | 1 | 13 |
| `c0944ab14dedb91f1c461e8908b7dee79cd21a3f` | `frozen.py`, failing pipeline through `-c` and a file, 12 each | 24 | 0 | 24 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` | `frozen.py`, failing pipeline through `-c` and a file, 12 each | 24 | 0 | 24 | 0 |
| `c0944ab14dedb91f1c461e8908b7dee79cd21a3f` | `comment_canary.py`, no same-line command executes | 7 | 7 | 0 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` | `comment_canary.py`, no same-line command executes | 7 | 2 | 5 | 0 |
| `c0944ab14dedb91f1c461e8908b7dee79cd21a3f` | `continuations.py`, all logical records consumed as input | 3 | 3 | 0 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` | `continuations.py`, no logical-record tail executes | 3 | 2 | 1 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` | `cargo nextest run -p pi-shell --test round4_scope --no-fail-fast`, temporary probe tests with unmodified production source | 3 | 1 | 2 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` plus named mutation | `mutation_runs.py`, committed tests, intentional test failures | 26 | 6 | 20 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` plus named mutation | Actual extra-task cancellation removed, three committed tests | 3 | 1 | 2 | 0 |
| `ef850635ec5d27a425a31f601ae649148f576771` with one control toggled per arm | `feed_runs.py`, buffered feed and premature stdin EOF | 3 | 1 | 2 | 0 |

Full-suite output was `3921 tests run: 3920 passed (2 slow), 1 failed, 18 skipped`. The failed row at `crates/pi-shell/tests/frozen_job_list_forks.rs:137` expected the killed-job message on stdout and received it through stderr. The exact-parent direct control gave the same mismatch in all 24 runs. The new descriptor and deadline rows passed on the full candidate suite.

### Production mutations

`Red` means an unchanged test's own assertion failed, including its own bounded deadline. `Green` means the row accepted the deliberately wrong implementation or the changed behavior was outside what that row exercises.

| Production change | Committed or review rows | Observed |
| --- | --- | --- |
| Suppress script limit reporting | `a_script_line_past_the_limit_runs_nothing_after_it` | Red |
| Report success for oversized zpty stdin | `a_zpty_write_past_the_limit_fails_and_a_small_one_still_works` | Red |
| Drop small zpty write, keep success | Same zpty row | Green |
| Disable refusal mark and seek | `a_capped_read_leaves_nothing_for_the_script_to_run`, `a_duplicate_of_a_refused_input_is_refused_too` | Both red |
| Refuse normal completed `read` | `a_read_inside_the_limit_still_feeds_the_script` | Red |
| Copy the mark on `dup` | `a_duplicate_of_a_refused_input_is_refused_too`, `a_duplicate_taken_before_the_limit_is_refused_on_a_pipe` | File green, pipe red with `READ=1\nTAIL\n` |
| Remove the refusal seek only | `a_native_child_does_not_get_the_refused_tail` | Red |
| Treat prompt limit failure as EOF | `a_refused_line_at_a_prompt_is_reported` | Red |
| Treat ordinary prompt text as EOF | `a_short_line_at_a_prompt_still_runs` | Red |
| Ignore active deadline check for always-ready input | `read_t_of_an_endless_input_ends_at_its_deadline_with_flat_memory`, `read_t_ends_at_its_deadline_on_an_always_ready_fd`, `read_t_in_a_loop_ends_each_time` | All red |
| Skip yields in the probe | Always-ready `read` cancel, measured `read` cancel, `mapfile -n 1` cancel | All red |
| Drop outer shell cancel-token delivery | The three `cat`/`head` rows covering shell cancel on files/stdin and `timeout` | All green. `timeout` has separate cancellation, and aborting the task still exercised cleanup. |
| Drop extra-task signal and drop cancellation | Same three `cat`/`head` rows | File cancel and file timeout red, with roughly 2 s CPU in the 2 s post-return window. Stdin cancel remains green. |
| Close extra input prematurely | `a_cancel_ends_cat_and_head_of_an_always_ready_stdin` | Red. The command continued to `echo after` before cancellation. |
| Preserve NUL in normal `read` results | `read_drops_nuls` | Red |
| Stop squeezing consecutive NULs | `read_drops_nuls`, `nuls_read_as_one_line_hold_no_memory` | Functional row green, memory row red |
| Suppress `read` limit diagnostic | `read_of_a_line_past_the_limit_fails` | Red |
| Return success for oversized `mapfile` input | `whole_input_reads_past_the_limit_fail` | Red |
| Convert probe refusal to EOF with truncated bytes | `mapfile_of_an_endless_fd_fails_at_the_limit` | Red |
| Leave the pumped read unchecked | Same-line canary on an in-memory pipe | Canary executes |
| Substitute null input for marked child descriptors | Same-line canary through native stdin, fd 3 and socket | Same refusal status, no canary in any of the three arms |
| Mark the current fd on cumulative limit | Asymmetric continued-read fixture | Same error, no continuation canary |
| Skip yields for finite continued reads | 8+8 MiB and 16+16 MiB replay controls | Runtime returned close to the parent |
| Make the refusal process-global | Same-process independent sessions | First stream remained refused. The second read changed from `READ=0 V=independent` to `READ=1 V=`. |
| Skip the pre-feed mark check only | `refused_read_stops_before_queued_host_feed` | Red. One queued byte escaped while the direct-read guard remained active. |

## File review

| File | Candidate change and evidence |
| --- | --- |
| `.config/nextest.toml` | Reserves all test threads for selected CPU and memory rows. The full suite ran those rows and the filter did select them. The comment about same-process contamination applies to a multi-threaded libtest binary. Nextest in these runs starts a separate process per test. |
| `bash/fd.rs` | Introduces the refusal mark and seek, shares flags separately, and checks the normal and pump reads. The canary, duplicate, and selective mutation rows exercise the paths. |
| `bash/vm/builtins/io.rs` | Propagates the cap and Bash read mode, and checks cumulative bytes. Continued-read correctness and scheduling are findings 4 and 5. |
| `bash/vm/builtins/mapfile.rs` | Propagates cap refusal for full and batched reads. The full-read and endless-input mutations detected the failure. |
| `bash/vm/builtins/zsh_mod_curses.rs` | Supplies non-Bash mode to the character probe. Covered by the full suite. |
| `bash/vm/builtins/zsh_mod_files.rs` | Supplies non-Bash mode to its input probe. Covered by the full suite. |
| `bash/vm/builtins/zsh_mod_zftp.rs` | Supplies non-Bash mode to its 255-byte probe. Covered by the full suite. |
| `bash/vm/builtins/zsh_mod_zpty.rs` | Adds probe mode and makes a rejected stdin write fail. The big-write mutant went red. The small-write assertion gap is finding 6. |
| `bash/vm/builtins/zsh_vars.rs` | Retains zsh's non-Bash input mode. |
| `bash/vm/command.rs` | Reports an oversized `$(< file)` read. Its unchanged native descriptor helper still bypasses the mark. |
| `bash/vm/exec.rs` | Ends stdin script input and reports the limit. Ran bare script, here-document, and continuation modes. |
| `bash/vm/frames.rs` | Bumps frames 61 to 62. The mark remains absent from images. |
| `bash/vm/probe.rs` | Arms the Bash timer, yields to the scheduler, squeezes consecutive NULs, and enforces the per-probe cap. The deadline, cancel, NUL and replay controls isolate these branches. |
| `bash/vm/proc.rs` | Adds the serialized flag and documents the cap response. |
| `bash/vm/zle/reader.rs` | Reports plain-prompt refusal and returns `Line::Lost`. Both failure and in-limit prompt mutants went red. |
| `shell/tests/mod.rs` | Registers the two new unit-test modules. |
| `shell/tests/read_runaway.rs` | Adds 13 command, cancel, memory and input-limit tests. |
| `shell/tests/read_runaway_kit.rs` | Adds the peak memory measurement and a bounded runner. `run_measured_until` and `reset_peak` are present and used. |
| `tests/process_input_limit.rs` | Adds nine Linux process rows. The descriptor and zpty coverage gaps are finding 6. |
| `tests/process_read_deadline.rs` | Adds a Linux deadline and anonymous resident memory test. The no-deadline mutant hit its 20 s bound. |

The upstream comparison used `git diff --name-status c4b40f0698d7d25ac7a0d9435d35c12df6f2f680 ef850635ec5d27a425a31f601ae649148f576771 -- crates/pi-shell/src`. The upstream tree contains 845 source paths and the candidate contains 846. There are 837 matching paths and nine differing paths, including one new path. Eight paths present in both trees differ (`bash/fd.rs`, `bash/vm/{exec,frames,probe}.rs`, `bash/vm/builtins/zsh_mod_zpty.rs`, `bash/vm/zle/reader.rs`, and `shell/tests/{mod,read_runaway}.rs`). The ninth path is the added test kit. The two integration tests and the nextest config are outside the claimed `src` scope.

## Unknowns

- Image decode failure class with a real frame blob from the released base and the candidate's new field with a forced version of 61.
- A buffered feed during a concurrent native handoff on a live OS pipe. The deterministic test isolates the queued feed guard with bytes ready at the time of refusal.
- The remaining cause of the stdin `cat`/`head` test passing with its extra-task cancellation removed.
- Timing under the optimized production profile and behavior on non-Linux hosts.

## Reproduction files

The evidence archive contains the test scripts, full suite output, focused receipts, and the isolated production mutations. `obash-head` is a preserved binary from the full candidate suite. `target-base/debug/obash` was built using `cargo build -p pi-shell --bin obash` in a separate checkout of the parent. Each build used the assigned pinned nightly and its own target directory. The following were the main non-build commands, with `timeout` wrapping each run.

[Evidence archive](https://dispatch.tail12ec1c.ts.net/issues/INFRA-9191/artifacts/ef850635-round4-evidence-zip)

```sh
python3 -I comment_canary.py ./target-base/debug/obash base
python3 -I comment_canary.py ./obash-head head
python3 -I frozen.py ./target-base/debug/obash ./obash-head
python3 -I continuations.py ./target-base/debug/obash base
python3 -I continuations.py ./obash-head head
python3 -I routes.py ./obash-head head heredoc zero zero-n zero-N select continuations
python3 -I extra.py ./obash-head head preinherited-alias preinherited-small preinherited-control fifo-shared-ref fifo-reopen heredoc-eof snapshot-none snapshot-pause snapshot-step
python3 -I handoff.py ./obash-head head
python3 -I terminal.py ./obash-head head
python3 -I mutation_runs.py
python3 -I scope_runs.py
python3 -I feed_runs.py
```
