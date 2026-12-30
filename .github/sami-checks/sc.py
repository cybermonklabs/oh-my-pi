#!/usr/bin/env python3
"""sami-checks: the plan, the counters and the summary of .github/workflows/sami-checks.yml.

  sc.py plan                       GITHUB_OUTPUT lines: the commit, the rows and jobs that run, the job matrices, the controls
  sc.py shard WHO N K META WEIGHTS the pi-shell test binaries of shard N of K, one "id<TAB>path" a line
  sc.py ts-small                   the small TypeScript suites, one "unit<TAB>dir<TAB>bound<TAB>env<TAB>args" a line
  sc.py libtest LOG EXIT SECS ROW UNIT WHO   one libtest binary's result (JSON on stdout)
  sc.py nextest JUNIT EXIT SECS ROW UNIT WHO one nextest run's result
  sc.py gv-control LOG EXIT SECS ROW UNIT WHO the map-limit control: gv-libtest, UNKNOWN unless each ORPHAN_CONTROL_TESTS test ran
  sc.py bun JUNIT LOG EXIT SECS ROW UNIT     one `bun test` run's result
  sc.py plain EXIT SECS ROW UNIT LOG         a command whose exit is its verdict (check:ts)
  sc.py clippy-crates METADATA CRATE...     "crate<TAB>dir<TAB>library root" a line, from `cargo metadata`
  sc.py clippy LOG EXIT SECS CRATE DIR CONTROL_LOG CONTROL_FILE METADATA
                                           one crate's clippy result against clippy-baseline.txt, each unit of the crate
                                           (METADATA: `cargo metadata --no-deps`) that it did not lint named UNKNOWN
  sc.py clippy-baseline LOG CRATE DIR METADATA   one crate's findings as clippy-baseline.txt lines (to regenerate it);
                                           a crate not linted whole keeps its baseline lines
  sc.py platforms PC OUT                   one result per platform from platform-checks' pc-report under PC
  sc.py base-report DIR                    the report of a run of the merge base with E9 (SC_E9_REF), which a ts row's
                                           failure of the base's own reads KNOWN by (base_report)
  sc.py summary RESULTS BUILD [KNOWN]      the step summary (markdown) on stdout, its verdict line also to $SC_VERDICT;
                                           a row SC_ROWS does not name reads NOT RUN; exit 0 when every row that ran
                                           passed, 1 when it found a fault, else 2 when a row (or the summary) could not be read
  sc.py unreadable-pass SUMMARY VERDICT WHY   a passing summary's report that could not be written (WHY): the verdict
                                           file and SUMMARY read UNKNOWN, and the new exit line on stdout
  sc.py skip-forms TREE NOT_MARKERS        each print of TREE/crates that says skip is read or named (JSON)
  sc.py skip-lines RESULTS NOT_MARKERS     each skip line a passing test printed is read or named (JSON)
  sc.py skip-lines-list NOT_MARKERS        reads NOT_MARKERS alone, the gate input every run needs, and says how many
                                           entries it holds; a list it cannot read stops it by name, as skip-lines does
  sc.py flaky-failed RESULT KNOWN          the failed tests of one result with a `flaky: ` entry, one a line
  sc.py retried RESULT TEST REPORT SHAPE [SCOPE [RUNNER]]   adds one retry (pass, partial, skip,
                                           fail or unknown) to RESULT; SCOPE whole-unit (the
                                           default) or own-process (nextest); RUNNER nextest (the
                                           default) or other (bun: the outcome table is nextest's)
  sc.py junit-merge OUT JUNIT...           one JUnit report of several (nextest.sh's two passes)
  sc.py ran-nothing RESULT TRY EXIT LOG [REPORT...]  after nextest attempt TRY of RESULT's unit (0: its run, N: its
                                           retry N): an attempt that exited 94 or 4 in any pass ran no test, one that
                                           exited not-cleared did not run, and one that exited later-pass-not-cleared ran
                                           its first pass alone, so the unit is UNKNOWN, lends no pass to any row, and no
                                           reader reads its REPORTs or LOG; LOG names the filterset that matched nothing
                                           or the report path left (RESULT rewritten)
  sc.py selftest                           the counters and the summary against hand-made inputs
  sc.py docs UNIT STREAM LOG EXIT SECS     `cargo doc --message-format=json -p pi-shell`: each broken intra-doc link (docs.sh)
  sc.py changelog LOG EXIT SECS FILES DIFF WRITE_EXIT  `fix-changelogs.ts --check`: each CHANGELOG it would rewrite (changelog.sh)
  sc.py plant WHAT TREE                    the docs, changelog, rustfmt, membench, builtins-lint or bazel-lock row's control: puts its
                                           planted fault in TREE
  sc.py rustfmt-workspaces                 the manifests of the cargo workspaces the rustfmt row checks, one a line
  sc.py rustfmt UNIT LOG EXIT SECS TREE [BASE_LOG BASE_EXIT BASE_TREE BASE_SHA FORK_DIFF]
                                           one workspace's `cargo fmt --all --check -v -- -v`, each place sorted by the same
                                           run at the tree's upstream base, through the fork's diff from it, into
                                           upstream's own and the fork's (rustfmt.sh)
  sc.py membench-bin STREAM                the memory bench's executable, from `cargo bench --no-run --message-format=json` (membench.sh)
  sc.py membench UNIT OUT ERR EXIT SECS BUILD_EXIT BUILD_LOG
                                           one run of pi-shell's memory bench: each PASS/MISS target line, its exit, and every
                                           line it printed (membench.sh)
  sc.py builtins-lint-lift TREE DIR        lifts the crate in TREE/DIR out of its own lint opt-outs, for the builtins-lint row: its
                                           Cargo.toml's [lints] becomes the workspace's, and rustfmt.toml ignores it no more
  sc.py builtins-lint-files TREE DIR CLIPPY_LOG FMT_LOG
                                           "clippy|rustfmt<TAB>file" for each file under DIR with a finding (builtins-lint.sh)
  sc.py builtins-clippy LOG EXIT SECS TREE DIR [BASE_LOG BASE_EXIT BASE_TREE BASE_SHA FORK_DIFF]
  sc.py builtins-rustfmt LOG EXIT SECS TREE DIR [BASE_LOG BASE_EXIT BASE_TREE BASE_SHA FORK_DIFF]
                                           the builtins-lint row's units: each finding of `cargo clippy` (every lint a
                                           warning) or `cargo fmt --check` of the crate in DIR, sorted as the rustfmt row
                                           sorts its places, into upstream's own and the fork's (builtins-lint.sh)
  sc.py bazel-lock LOG EXIT SECS TREE      `bun scripts/gen-bazel-lock.ts --check` in TREE: whether MODULE.bazel.lock is current,
                                           and when Bazel names a file of the tree that changed, each file the lock's record
                                           of differs from (bazel-lock.sh)
  sc.py subagent-memory UNIT LOG EXIT SECS SWEEP_EXIT SWEEP_LOG
                                           one run of Oh My Pi's subagent memory test: its result record, bun's exit and
                                           summary, the sweep of its processes, and the lines the test printed after its
                                           run (subagent-memory.sh)
  sc.py subagent-memory-plant WHAT TREE    one of the subagent memory test's controls in TREE, WHAT parent (45 MiB more in the
                                           parent for each helper's session), kernel (45 MiB more in each helper's kernel),
                                           rss (the growth read as a sum of resident sizes) or other (a process with the
                                           run's marker that is no kernel and holds 4.5 GiB); none is a dispatch's plant
  sc.py previous-report OUT                the previous cut's sc-report (results.json, verdict.json) into OUT, beside
                                           about.json naming its run, or why none could be read: the summary's
                                           SC_PREVIOUS, which it compares this run's failures with (first seen at this cut)
  sc.py rust-findings FINDINGS OUT         one unit result per step of the Rust rows that writes a findings file
                                           (.github/sami/findings.sh), from the sc-findings-<job> artifacts under
                                           FINDINGS, so that the summary compares each of their findings and not only
                                           the row's verdict; SC_RUST_JOBS names each job's result

The counter rule (the fork's gate kit): a result is PASS or FAIL only when it was read. A libtest
binary whose exit is neither 0 nor 101, a nextest run whose exit is neither 0 nor 100, a bun run
with no JUnit report or no summary line, a command the time bound or a signal ended, a clippy run
whose exit is neither 0 nor 101 or whose control was not caught, a clippy run that did not lint
every unit of its crate (each such unit is named; a finding it did read still fails it), a
platform the platform report
gives no verdict for, a memory bench that did not build, did not end on its own or printed no
target line, a subagent memory test that printed no result record of the row's measurement or
whose record, exit and bun's summary disagree, and a unit the plan expects that no job reported, or that two jobs reported,
are UNKNOWN, and so is every row they belong to unless another unit of it failed (a fault outranks
a unit that could not be read). A test that passed after printing a skip marker, and a test whose
every failed attempt ended with a panic whose payload begins `UNKNOWN:` on its first line (it ran
and checked nothing, so it is no more a failure than a pass),
compared nothing: it is counted apart, named, and its unit is UNKNOWN, unless each of its skip
lines is a sub-case that partial-skips.txt lets that test skip and the entry's witness line is in
its output (then it passes and is listed as partial), it passed as the other user, or
known-failures.txt names each of its skip lines for that row and user (`skips: `; then it reads
KNOWN). One attempt that genuinely failed makes the test a failure: that attempt is the only
evidence there is, and a marker on a later payload line names nothing.
A test that started and never ended is named. A failure with a `flaky: ` entry reads KNOWN
only when the test passed in a retry of its whole unit in the same job (the unit's command again,
at most twice; on the platform rows, nextest's own retry of the test's own process).

First seen at this cut: the summary compares each failure with the previous cut's report (the newest
completed push of release-candidate before the run, or the run the dispatch input `previous` names).
A failure that report does not hold, by its words less the line or column that moves with other
lines of the tree (FINDING_MOVES), or holds fewer times (finding_keys), heads the summary and is in
verdict.json's first_seen. A report that could not be read makes first_seen the string UNKNOWN,
and the summary says why: it never reads as nothing first seen. Every row is compared finding by
finding, the Rust rows too: their jobs' scripts write each `::error` they print to a findings file
(.github/sami/findings.sh), whose records are the row's units here, so that a finding first made at
a cut is named at that cut even where the row read FAIL at the cut before for other findings. A
step whose findings file is missing or was cut short reads UNKNOWN, named under "Not compared"; a
step whose job did not run reads NOT RUN, which is no gap.

The tested commit's lists: every list a check judges the tested commit by (known-failures.txt,
partial-skips.txt, skip-forms-not-markers.txt and clippy-baseline.txt here, .github/sami's
rust-test-cargo-workspaces.txt) is the tested commit's own, at its path under the tree under test
(SC_TREE, the job's tree/ checkout; tree_list), never the dispatch branch's beside this script
(tool/): a run dispatched on one branch against another commit reads the entries that commit
carries. Each is read only as the regular file the commit holds (list_file): a link at the list, or
at a directory between it and its .github, stops sc.py, since it would read a file the commit does
not hold. The scripts and the code stay the dispatch branch's. pi-shell-seconds.txt stays there too;
its header says why.
"""

import fnmatch
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tomllib
import xml.etree.ElementTree as ET

# The plan. One place: the workflow's matrices come from here, and the summary expects exactly
# these units, so a job that never reports reads UNKNOWN.
SET_SHARDS = 4
SET_WHO = ("runner", "root")
WORKSPACE_PARTS = 2
CODING_AGENT_SHARDS = 10
# The small TypeScript suites, run one after another in one job (ts.sh small reads this):
# (unit, directory in the tree, bound in seconds, `bun test` arguments).
TS_SMALL = (
    ("natives", "packages/natives", 900, ["test"]),
    ("utils", "packages/utils", 900, ["test"]),
    ("ci-release-publish", ".", 300, ["./scripts/ci-release-publish.test.ts"]),
    # The test preload's environment and its name census (test-env-names.json is current).
    ("test-env", ".", 300, ["./scripts/test-env.test.ts"]),
    ("mnemopi", "packages/mnemopi", 1200, ["--isolate", "test"]),
    ("coding-agent-postgres", "packages/coding-agent", 900, ["--isolate", "./test/task/child-open-large-parent.test.ts"]),
)
# The units of TS_SMALL that run against the job's PostgreSQL (the ts-small job's service): ts.sh
# gives them its URL as OMP_TEST_SQL_POSTGRES_URL and OMP_TEST_SQL_POSTGRES_REQUIRED=1, under which
# a file that needs PostgreSQL fails rather than skips when the URL names no database.
TS_SMALL_POSTGRES = ("coding-agent-postgres",)
PI_SHELL = "pi-shell"
# The gVisor rows (sami-checks-gvisor.yml): the pi-shell set, one libtest process per binary, over
# GV_SET_SHARDS shards (its run of the lib binary is also the one-process lib row), and pi-builtins
# under nextest, each in a runsc container, as uid 1000 and as root.
GV_SET_SHARDS = 4
GV_WHO = ("uid1000", "root")
# The rows that read the pi-shell set's binaries (expected_units): with none of them in the archive,
# each reads UNKNOWN and names what the archive holds instead.
SET_ROWS = ["set-runner", "set-root", "lib4"] + [f"gv-{r}-{w}" for r in ("set", "lib4", "orphan") for w in GV_WHO]
# cargo's refusal of `-p <crate>` (or `--package`) that names no package of the workspace.
NO_SUCH_PACKAGE = re.compile(r"package(?: ID specification)? [`'\"]([^`'\"]+)[`'\"] did not match any packages")
# The map-limit control (gvisor-run.sh) runs the lib's orphan_jobs module at 4 threads. A filter that
# selects nothing (the module renamed or moved) lets libtest exit 0 having run nothing, so the control
# needs each of the module's tests by name: these, its #[test] functions at 509a2d77 and a72018dd.
ORPHAN_CONTROL_TESTS = tuple(f"testkit::suites::orphan_jobs::{t}" for t in (
    "a_subshell_exit_ends_its_background_native_task",
    "a_subshell_exit_ends_its_background_shell_loop",
    "a_subshell_exit_ends_a_background_loop_waiting_on_an_external",
    "a_background_job_that_is_just_an_external_outlives_its_subshell",
    "a_nested_job_is_judged_on_its_own_when_its_parent_job_ends",
    "a_detached_tree_outlives_its_subshell",
    "orphans_are_found_again_after_a_restore",
    "without_the_knob_orphaned_jobs_run_on",
))
# Seconds a pi-shell binary is assumed to take when the weights file does not name it.
DEFAULT_WEIGHT = 5.0
# The platform rows: platform-checks.yml, called on the candidate, tests these crates on these
# platforms (the fork's hand-run platform rows: pi-shell, macOS and Windows).
PLATFORMS = ("macos", "windows")
PLATFORM_CRATES = "pi-shell"
# Each platform's tests run in this many parallel legs, one nextest partition each (count:k/N).
PLATFORM_PARTITIONS = 3
# A failed platform test runs once more (nextest retries): one that then passes reads FLAKY, which
# is a pass a flaky known-failure entry needs; with a single repeat a failure alone shows none.
PLATFORM_RETRIES = 1
# The Windows row's TypeScript unit (the windows-ts job, ts-windows.sh): a file that skips itself on
# every other platform, run by `bun test` on windows-2025: (unit, directory in the tree, bound in
# seconds, `bun test` arguments). A case that skipped there did not run where it must (sc.py
# bun-only-here).
WINDOWS_TS = ("temp-remove", "packages/utils", 600, ["test/temp-remove.test.ts"])
# The clippy row: the crates the fork's hand-run clippy gate linted, one unit each.
CLIPPY_CRATES = ("pi-shell", "pi-vcs", "pi-vfs", "pi-walker", "pi-builtins", "pi-natives")
# The name of the unused import clippy.sh plants as the clippy row's control.
CLIPPY_CONTROL = "ScClippyControl"
# What a test prints when it returns early having checked nothing: a passing test that prints one
# did not pass. The forms are the tree's own (sc.py skip-forms lists every print of the tree that
# says skip, not run or nothing checked, and fails on one this rule does not read): `skipped: ...`,
# `skipped, ...`, `skipped mode 0200: ...`, `skipping ...`, `SKIP: ...`, `NOT-RUN ...`,
# `UNKNOWN: ...`, `not checked`, each at the start of a line, after one capitalised word
# (`CHILD skipped: ...`) or a subject and `is`/`are` (pi-builtins file_backup/tests.rs prints
# `cp: the host half is skipped: ...`, pi-shell zsh_mod_zftp/io.rs `...: the mark is not checked`),
# and after up to 8 `<prefix>: ` segments, since a case name can itself hold ": " (pi-iso cow.rs
# prints `/dev/shm: 3 bytes onto 5, ... failing: skipped, ...`); and `UNCOMPARED`, `nothing was
# checked`, `the test saw nothing` and `nothing to test` anywhere in a line. A skip of part of a
# test is a skip too: partial-skips.txt is where a test may skip a part and still pass. Each segment
# ends at its first colon and takes all the blanks after it, and a subject is at most 200
# characters, so a line is tried in a bounded number of ways.
SKIP_MARKER = re.compile(
    r"^[ \t]*(?![ \t])(?:[^\n:]{0,200}:[ \t]+(?![ \t])){0,8}"
    r"(?:[A-Z][A-Z0-9_-]*[ \t]+|[^\n:]{0,200}?\b(?:is|are)[ \t]+)?"
    r"(?:skipped\b|skipping\b|SKIP\b|not run\b|NOT-RUN\b|UNKNOWN:|ABSENT:|not checked\b)"
    r"|UNCOMPARED|nothing was checked|the test saw nothing|nothing to test",
    re.M,
)
# A line or literal that says it skips, did not run, gave up or checked nothing (sc.py skip-forms
# and skip-lines): each one must be read by SKIP_MARKER or be named in skip-forms-not-markers.txt.
SKIP_WORD = re.compile(
    r"\bskip(?:ped|ping|s)?\b|\bnot[ -]run\b|NOT-RUN|UNCOMPARED|nothing was checked|nothing to test"
    r"|\bnot checked\b|\bchecked nothing\b|\bnot compared\b|(?-i:ABSENT:)",
    re.I,
)
# A NOT-RUN line a test writes past libtest's capture, to stderr (parse_libtest matches it to its test).
NOT_RUN = re.compile(r"NOT-RUN ([A-Za-z0-9_]+): [^\n]*")
# A row that could not check what it is for ends in a panic whose payload says so. The marker is the
# FIRST line of that payload and starts `UNKNOWN:`: a later payload line, a backtrace, another
# thread's panic and the test's own output never say it, so an assertion failure's diagnostics stay
# a failure. How every outcome element of a nextest report reads — what its `type` names, and
# whether the attempt may say it checked nothing at all — is one definition, in
# .github/sami/nextest_outcomes.py, which .github/platform-checks/pc.py loads too. A row of each
# one's selftest proves the three readings of a result agree for every shape in that table.
OUTCOMES_AT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "sami",
                           "nextest_outcomes.py")


def _load_outcomes(path=OUTCOMES_AT):
    import importlib.util

    spec = importlib.util.spec_from_file_location("nextest_outcomes", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


OUTCOMES = _load_outcomes()


def unchecked_payload(tag, type_, text, test_names=()):
    """The payload line by which a failed attempt says it checked nothing, else "" (the shared
    table). An attempt that names a timeout, a leak, an abort, a process that could not run, or a
    shape the table does not name is a failure of its own and says nothing of the kind."""
    return OUTCOMES.unchecked_payload(tag, type_, text, test_names)


def shape_problem(tag, type_):
    """Why an outcome element cannot be read, naming the shared table and its line, else "". The
    table is closed: a type no row of it names reads as a failure here, and its unit reads UNKNOWN
    with this text, the test's name and this file's, so the shape is never passed over."""
    return OUTCOMES.shape_problem(tag, type_)


def case_problem(tags):
    """Why the outcome elements of one case cannot be read together, else "" (the shared table): a
    retry element with no <failure> or <error> beside it, which nextest never writes. Its case is
    a failure, never a pass, and its unit reads UNKNOWN naming it, whatever the element's type."""
    return OUTCOMES.case_problem(tags)

# What starts a run-time probe's line where a capability its test needs is missing (absent_records).
ABSENT_MARK = "ABSENT:"

ROWS = (
    ("pi-shell set (runner)", "set-runner"),
    ("pi-shell set (root)", "set-root"),
    ("pi-shell lib, one process, 4 threads (runner)", "lib4"),
    ("pi-builtins, nextest default profile", "builtins"),
    ("workspace, nextest (not pi-shell, pi-builtins)", "workspace"),
    ("TypeScript suites", "ts-small"),
    ("coding-agent --isolate", "ts-ca"),
    ("check:ts", "checkts"),
    ("macOS: pi-shell, platform checks", "macos"),
    ("Windows: pi-shell (platform checks), temp-remove (bun test)", "windows"),
    ("clippy --tests, every lint a warning, per crate (failed: findings beyond clippy-baseline.txt)", "clippy"),
    ("skip prints the summary reads", "skipforms"),
    ("pi-shell set, gVisor (uid 1000)", "gv-set-uid1000"),
    ("pi-shell set, gVisor (root)", "gv-set-root"),
    ("pi-shell lib, one process, 4 threads, gVisor (uid 1000)", "gv-lib4-uid1000"),
    ("pi-shell lib, one process, 4 threads, gVisor (root)", "gv-lib4-root"),
    ("pi-builtins, nextest default profile, gVisor (uid 1000)", "gv-builtins-uid1000"),
    ("pi-builtins, nextest default profile, gVisor (root)", "gv-builtins-root"),
    ("pi-shell orphan_jobs at 4 threads, gVisor: the map-limit control (uid 1000)", "gv-orphan-uid1000"),
    ("pi-shell orphan_jobs at 4 threads, gVisor: the map-limit control (root)", "gv-orphan-root"),
    ("rustdoc intra-doc links (pi-shell)", "docs"),
    ("CHANGELOG format (fix-changelogs --check)", "changelog"),
    ("rustfmt: cargo fmt --check, per cargo workspace", "rustfmt"),
    ("pi-shell memory bench, release (benches/memory.rs: its PASS/MISS targets)", "membench"),
    ("pi-builtins lint: clippy at the workspace's lint levels and rustfmt, the crate's opt-outs lifted (failed: a finding the fork "
     "added)", "builtins-lint"),
    ("MODULE.bazel.lock current for the tree (gen-bazel-lock --check; failed: Bazel names a file of the tree that changed)",
     "bazel-lock"),
    ("Oh My Pi subagent memory: 100 helpers on the main thread, each with its Python kernel (failed: the parent and its kernels "
     "grew more than 4 GiB)", "subagent-memory"),
)
# The Rust tests (sami-rust-test.yml) report no test units here: each of its two jobs is a row of
# its own, read from the job's conclusion, which sami-checks.yml passes as SC_RUST_TESTS. The
# findings of those rows' jobs (each `::error` their scripts wrote, .github/sami/findings.sh) are
# units of the row all the same, so that the first-seen comparison reads each finding of a row
# whose verdict is one word over all of them (RUST_FINDING_STEPS, sc.py rust-findings).
RUST_JOBS = (
    ("Rust tests, Bazel and the other cargo workspaces (sami-rust-test.yml rust_test)", "rust_test"),
    ("Rust tests, macOS only (sami-rust-test.yml rust_test_macos)", "rust_test_macos"),
)
# The names the dispatch input `rows` takes, one per row of the summary.
ROW_KEYS = tuple(k for _, k in ROWS) + tuple(k for _, k in RUST_JOBS)
# The row keys of the Rust rows, whose findings move between their jobs (FINDING_MOVES, ANY_UNIT_ROWS).
RUST_ROW_KEYS = tuple(k for _, k in RUST_JOBS)
# The steps of each Rust row that write a findings file, by the job they run in: the unit of the
# summary is `<job>/<step>`, and the file is <step>.tsv of the artifact sc-findings-<job>. The jobs
# are the ones row_work gives the row (the selftest checks that they agree), so a job of a Rust row
# that writes no findings file is named here all the same, and its unit reads UNKNOWN.
RUST_FINDING_STEPS = {
    "rust_test": (("rust-test", ("rust-test", "parity")),
                  ("rust-test-cold", ("rust-test", "parity")),
                  ("rust-test-drift", ("drift",)),
                  ("rust-test-compare", ("verdict", "compare"))),
    "rust_test_macos": (("rust-test-macos", ("inventory", "rust-test")),),
}
# The summary's exit for its verdict: a run that could not look (UNKNOWN) never exits with the code
# of one that found a fault (FAIL), and a fault outranks a row that could not be read.
SUMMARY_EXIT = {"PASS": 0, "FAIL": 1, "UNKNOWN": 2}
# sami-checks.yml, whose jobs' `needs:` the plan reads (the plan job checks out .github/workflows too).
WORKFLOW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "workflows", "sami-checks.yml")
# The jobs every run has: the plan, and the summary that reads every other job.
ALWAYS_JOBS = ("plan", "summary")
# The Rust gate's build seed (the dispatch input `seed`, .github/sami/gate-seed.sh): the newest
# cut's seed, one this run's own seed jobs build, or none.
SEEDS = ("auto", "build", "off")
# The cut whose run also builds the Linux gate cold and compares the two, test by test: every fifth.
SEED_CONTROL_EVERY = 5
# The rows whose results hold their passing tests' output (libtest logs, JUnit reports), which the
# skip prints row's run-time unit reads (sc.py skip-lines, passing_outputs). The gVisor set shards
# also hold the gVisor lib and map-limit rows' logs.
TEST_OUTPUT_ROWS = ("set-runner", "set-root", "builtins", "workspace", "ts-small", "ts-ca", "gv-set-uid1000",
                    "gv-set-root", "gv-builtins-uid1000", "gv-builtins-root")


def set_matrix():
    return [{"who": w, "shard": s, "name": f"set-{w}-{s}"} for w in SET_WHO for s in range(1, SET_SHARDS + 1)]


def builtins_matrix():
    return [{"who": w, "name": f"builtins-{w}"} for w in SET_WHO]


def workspace_matrix():
    return [{"who": w, "part": p, "name": f"workspace-{w}-{p}"} for w in SET_WHO for p in range(1, WORKSPACE_PARTS + 1)]


def ts_matrix():
    return [{"shard": s, "name": f"ts-ca-{s}"} for s in range(1, CODING_AGENT_SHARDS + 1)]


def gvisor_matrix():
    m = []
    for w in GV_WHO:
        m += [{"who": w, "part": "set", "shard": s, "name": f"gv-set-{w}-{s}"} for s in range(1, GV_SET_SHARDS + 1)]
        m.append({"who": w, "part": "builtins", "shard": 0, "name": f"gv-builtins-{w}"})
    return m


def all_job_names():
    names = [m["name"] for m in set_matrix()] + [m["name"] for m in workspace_matrix()]
    names += [m["name"] for m in builtins_matrix()] + [m["name"] for m in ts_matrix()]
    # macos-bash is no job: it skips the macOS legs' Homebrew bash install (the platform checks'
    # skip_bash_install), whose check must then stop the legs, so the macOS row reads UNKNOWN.
    names += ["ts-small", "checkts", "skip-forms", "platforms", "windows-ts", "clippy", "macos-bash"]
    names += [m["name"] for m in gvisor_matrix()]
    names += ["docs", "changelog", "rustfmt", "membench", "builtins-lint", "bazel-lock", "subagent-memory"]
    return names


def row_work():
    """{row: the (job, matrix entry) pairs whose results its reading uses}. An entry of a job with no
    matrix is named as its job. A row runs when each of its pairs is planned, so that it reads the same
    alone as in a run of every row; rows that share entries run together:
      - a test that skipped itself as one user is covered by the same test's pass as the other user, on
        the same runtime (cmd_summary's passed_as), so the pi-shell set of both users and the one-process
        lib row are one group, and so are both users' gVisor set shards (with the gVisor lib and
        map-limit rows), and both users' gVisor pi-builtins;
      - sami-rust-test.yml runs in two calls, rust-test (the rust_test row) and rust-test-macos (the
        rust_test_macos row); rust-test-drift's result is part of the rust_test row (SC_RUST_TESTS);
      - the skip prints row's run-time unit (sc.py skip-lines) reads the output of every passing test of
        the run, so that row needs the jobs of each row in TEST_OUTPUT_ROWS too."""
    def entries(job, matrix, **want):
        return frozenset((job, m["name"]) for m in matrix if all(m[k] == v for k, v in want.items()))

    def one(job):
        return frozenset({(job, job)})

    work = {
        "builtins": entries("builtins", builtins_matrix()),
        "workspace": entries("workspace", workspace_matrix()),
        "ts-small": one("ts-small"),
        "ts-ca": entries("ts-ca", ts_matrix()),
        "checkts": one("checkts"),
        "clippy": one("clippy"),
        "docs": one("docs"),
        "changelog": one("changelog"),
        "rustfmt": one("rustfmt"),
        "membench": one("membench"),
        "builtins-lint": one("builtins-lint"),
        "bazel-lock": one("bazel-lock"),
        "subagent-memory": one("subagent-memory"),
        # rust-test-drift's result is part of this row, and so is the seed's control: the cold run
        # of the same commit (rust-test-cold) and the comparison of the two (rust-test-compare).
        "rust_test": one("rust-test") | one("rust-test-drift") | one("rust-test-cold") | one("rust-test-compare"),
        "rust_test_macos": one("rust-test-macos"),
    }
    for r in ("set-runner", "set-root", "lib4"):
        work[r] = entries("set", set_matrix())
    for p in PLATFORMS:
        work[p] = frozenset({("platforms", p)})
    work["windows"] |= one("windows-ts")
    for w in GV_WHO:
        for r in ("set", "lib4", "orphan"):
            work[f"gv-{r}-{w}"] = entries("gvisor", gvisor_matrix(), part="set")
        work[f"gv-builtins-{w}"] = entries("gvisor", gvisor_matrix(), part="builtins")
    work["skipforms"] = one("skip-forms").union(*(work[r] for r in TEST_OUTPUT_ROWS))
    return work


def workflow_jobs(path=WORKFLOW):
    """{job: {"needs": [job, ...], "if": text}} of a workflow file, read with yq (mikefarah's yq v4:
    on the ubuntu-24.04 runner image, and in mise)."""
    try:
        out = subprocess.run(["yq", "-o=json", ".jobs", path], capture_output=True, text=True, check=True).stdout
        jobs = json.loads(out)
    except (OSError, subprocess.CalledProcessError, ValueError) as e:
        sys.exit(f"::error::the jobs of {path} could not be read with yq: {e}")
    if not isinstance(jobs, dict) or not jobs:
        sys.exit(f"::error::{path} has no jobs to read")
    out = {}
    for job, body in jobs.items():
        needs = body.get("needs") or []
        out[job] = {"needs": [needs] if isinstance(needs, str) else list(needs), "if": str(body.get("if", ""))}
    return out


def plan_rows(selected, jobs):
    """(the planned (job, entry) pairs, the rows that run, the jobs that run) for the selected rows,
    given the workflow's jobs (workflow_jobs). A job runs when it has a planned entry or a job that
    runs needs it, transitively; the prerequisite builds come only from the workflow's own `needs:`."""
    work = row_work()
    planned = frozenset().union(*(work[r] for r in selected))
    rows = [k for k in ROW_KEYS if work[k] <= planned]
    run, todo = set(), sorted({j for j, _ in planned})
    while todo:
        j = todo.pop()
        if j in run or j in ALWAYS_JOBS:
            continue
        if j not in jobs:
            sys.exit(f"::error::the plan needs the job '{j}', which the workflow does not have (its jobs: {', '.join(jobs)})")
        run.add(j)
        todo += jobs[j]["needs"]
    return planned, rows, [j for j in jobs if j in run]


def parse_rows(text):
    """The rows the dispatch input `rows` selects: `all`, or a comma list of ROW_KEYS."""
    names = [n.strip() for n in text.split(",")]
    if names == ["all"]:
        return list(ROW_KEYS)
    bad = [n for n in names if n not in ROW_KEYS]
    if bad:
        sys.exit(f"::error::the rows input names no row: {', '.join(repr(n) for n in bad)}. Give all (alone), or a comma "
                 f"list of row names: {', '.join(ROW_KEYS)}")
    return names


def gate(job):
    """The expression each job's if: holds, so that it runs only when the plan plans it."""
    return f"contains(fromJSON(needs.plan.outputs.jobs), '{job}')"


def cmd_plan():
    event = os.environ["GITHUB_EVENT_NAME"]
    ref = os.environ["GITHUB_REF"]
    if event == "workflow_dispatch":
        commit = os.environ.get("SC_INPUT_COMMIT", "")
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            sys.exit(f"::error::the commit input must be a full 40-character lowercase id, not '{commit}'")
        selected = parse_rows(os.environ.get("SC_INPUT_ROWS", ""))
        silent = os.environ.get("SC_INPUT_SILENT", "")
        plant = os.environ.get("SC_INPUT_PLANT", "")
        seed = os.environ.get("SC_INPUT_SEED", "") or "auto"
        if seed not in SEEDS:
            sys.exit(f"::error::the seed input names no build seed: '{seed}' (one of {', '.join(SEEDS)})")
        # A dispatch that builds a seed is the seed's own proof, so it runs the cold control and the
        # comparison beside the seeded jobs, on the one commit.
        control = seed == "build"
    elif event == "push" and ref == "refs/heads/release-candidate":
        # The cut: every row, and no control, whatever an input says.
        commit = os.environ["GITHUB_SHA"]
        selected, silent, plant = list(ROW_KEYS), "", ""
        # It builds its own seed from its own commit and reads that one. The seed's cold control
        # runs on every fifth cut, read from the newest `sami release CutN` commit of this
        # candidate's history (SC_CUT, which the plan job's step before this one found).
        seed = "build"
        cut = os.environ.get("SC_CUT", "").strip()
        control = cut.isdigit() and int(cut) % SEED_CONTROL_EVERY == 0
        if not cut.isdigit():
            print(f"::warning title=The cut of this candidate::UNKNOWN: no 'sami release CutN' commit in this "
                  f"candidate's last 300 (SC_CUT is '{cut}'), so the seed's cold control does not run", file=sys.stderr)
    else:
        sys.exit(f"::error::sami checks runs on a push of release-candidate or a dispatch, not on {event} of {ref}")
    planned, rows, jobs = plan_rows(selected, workflow_jobs())
    if silent and silent not in all_job_names():
        sys.exit(f"::error::the silent input names no job of the plan: '{silent}' (one of {', '.join(all_job_names())})")
    # A control must have its job in the run: one on a row that does not run would pass quietly.
    names = {n for _, n in planned} | ({"platforms"} if "platforms" in jobs else set())
    names |= {"macos-bash"} if ("platforms", "macos") in planned else set()
    if silent and silent not in names:
        sys.exit(f"::error::the silent input names the job '{silent}', which this run does not run (its rows: {', '.join(rows)})")
    if plant and plant not in PLANTS:
        sys.exit(f"::error::the plant input names no row's control: '{plant}' (one of {', '.join(PLANTS)})")
    if plant and plant not in rows:
        sys.exit(f"::error::the plant input plants a fault in the row '{plant}', which this run does not run (its rows: {', '.join(rows)})")
    print(f"PLAN rows ({len(rows)} of {len(ROW_KEYS)}): {', '.join(rows)}; jobs: {', '.join(jobs)}; "
          f"seed: {seed}; the seed's cold control: {'yes' if control else 'no'}", file=sys.stderr)
    if len(rows) < len(ROW_KEYS):
        print(f"::notice title=A subset of the rows::{len(rows)} of {len(ROW_KEYS)} rows run ({', '.join(rows)}); "
              "the summary reads the others NOT RUN", file=sys.stderr)

    def only(job, matrix):
        return json.dumps([m for m in matrix if (job, m["name"]) in planned])

    out = {
        "commit": commit,
        "rows": ",".join(rows),
        "jobs": json.dumps(jobs),
        "silent": silent,
        "set": only("set", set_matrix()),
        "set_shards": SET_SHARDS,
        "workspace": only("workspace", workspace_matrix()),
        "builtins": only("builtins", builtins_matrix()),
        "workspace_parts": WORKSPACE_PARTS,
        "ts": only("ts-ca", ts_matrix()),
        "ca_shards": CODING_AGENT_SHARDS,
        "platforms": ",".join(p for p in PLATFORMS if ("platforms", p) in planned),
        "platform_crates": PLATFORM_CRATES,
        "platform_partitions": PLATFORM_PARTITIONS,
        "platform_retries": PLATFORM_RETRIES,
        "clippy_crates": " ".join(CLIPPY_CRATES),
        "gvisor": only("gvisor", gvisor_matrix()),
        "gv_set_shards": GV_SET_SHARDS,
        "plant": plant,
        # The Rust gate jobs' build seed, and whether the cold control runs beside them.
        "seed": seed,
        "seed_control": "true" if control else "false",
    }
    for k, v in out.items():
        print(f"{k}={v}")


def cmd_ts_small():
    for unit, d, bound, args in TS_SMALL:
        print("\t".join([unit, d, str(bound), "postgres" if unit in TS_SMALL_POSTGRES else "-"] + args))


def cmd_windows_ts():
    unit, d, bound, args = WINDOWS_TS
    print("\t".join([unit, d, str(bound)] + args))


def read_weights(path, who):
    """`<seconds> <binary id> [user]` lines; a line naming the user wins over one naming none."""
    w, mine = {}, {}
    if path and os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            f = line.split("#", 1)[0].split()
            if len(f) == 2:
                w[f[1]] = float(f[0])
            elif len(f) == 3 and f[2] == who:
                mine[f[1]] = float(f[0])
    w.update(mine)
    return w


def pi_shell_binaries(meta_path):
    """The pi-shell test binaries the archive holds: [(binary-id, path)], sorted by id."""
    meta = json.load(open(meta_path, encoding="utf-8"))
    target = os.environ.get("CARGO_TARGET_DIR", "")
    out = []
    for b in meta["rust-binaries"].values():
        ident = b["binary-id"]
        if ident != PI_SHELL and not ident.startswith(PI_SHELL + "::"):
            continue
        path = b["binary-path"]
        if not os.path.isabs(path) and target:
            path = os.path.join(target, path)
        out.append((ident, path))
    return sorted(out)


def all_binary_ids(meta_path):
    """Every test binary the archive's list holds, by id, sorted: what a run that found none of this
    tree's own looked at. An unreadable list is no list, so it holds nothing to name."""
    try:
        meta = json.load(open(meta_path, encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return sorted(b["binary-id"] for b in (meta.get("rust-binaries") or {}).values())


def assign(idents, weights, k):
    """Longest-first onto the lightest shard: shard number (1..k) per id. Ties go by id, so
    every job computes the same assignment."""
    loads = [0.0] * k
    where = {}
    for ident in sorted(idents, key=lambda i: (-weights.get(i, DEFAULT_WEIGHT), i)):
        s = min(range(k), key=lambda j: (loads[j], j))
        where[ident] = s + 1
        loads[s] += weights.get(ident, DEFAULT_WEIGHT)
    return where


def cmd_shard(who, n, k, meta, weights_path):
    bins = pi_shell_binaries(meta)
    if not bins:
        sys.exit("the archive holds no pi-shell test binary")
    where = assign([b[0] for b in bins], read_weights(weights_path, who), int(k))
    for ident, path in bins:
        if where[ident] == int(n):
            print(f"{ident}\t{path}")


def result(row, unit, who, status, exit_code, secs, passed=0, failed=0, ignored=0, failures=(), tests=(),
           note="", self_skipped=(), partial=(), skip_lines=None, retries=None, unreadable=None,
           absent_lines=None, partial_lines=None):
    return {
        "row": row,
        "unit": unit,
        "who": who,
        "status": status,
        "exit": exit_code,
        "seconds": round(float(secs), 1),
        "passed": passed,
        "failed": failed,
        "ignored": ignored,
        "self_skipped": list(self_skipped),
        # Every skip line of each test in self_skipped, which known-failures.txt's `skips: ` entries
        # match: a test reads as a known skip only when each of its lines matches, so none is dropped.
        "skip_lines": {n: list(ls) for n, ls in (skip_lines or {}).items()},
        "partial": [list(p) for p in partial],
        # The skip lines of each partial pass, which an `absent: ` entry's test may not print (absent_reading).
        "partial_lines": {n: list(ls) for n, ls in (partial_lines or {}).items()},
        # Each test's absence record (absent_records): the probe's whole line, which an `absent: ` entry names.
        "absent_lines": {n: list(ls) for n, ls in (absent_lines or {}).items()},
        # Each failed test's retries in this job (record_retry, or nextest's own retries read from its
        # JUnit report): [{outcome, ran, of, shape, scope}].
        "retries": {n: list(rs) for n, rs in (retries or {}).items()},
        "failures": list(failures),
        # Each test an attempt of which carries a shape no row of the shared table names, with that
        # shape's words: what the unit's own UNKNOWN says, kept per test, so that every place which
        # publishes a reading of one test (the summary's detail, verdict.json's first_seen) reads
        # UNKNOWN for it and names the shape, instead of a KNOWN a later pass would give it.
        "unreadable": {n: t for n, t in (unreadable or {}).items()},
        "tests": [[n, round(t, 3)] for n, t in tests],
        "note": note,
    }


def tree_list(rel):
    """The tested commit's list rel (a path under the tree, as .github/sami-checks/known-failures.txt)
    in the tree under test: SC_TREE (the workflow sets it to the job's tree/ checkout), else ./tree."""
    return os.path.join(os.environ.get("SC_TREE") or "tree", rel)


def list_file(path):
    """path, a list of the tested commit, when no link is on its way: at the list itself, or at a
    directory between it and its .github (the list alone when no .github holds it). A link there
    would read a file the commit does not hold, so it stops sc.py, naming the link. A path with
    nothing there is returned as it is: tested_list_lines says what a missing list means."""
    parts = os.path.normpath(path).split(os.sep)
    top = max((i for i, p in enumerate(parts) if p == ".github"), default=len(parts) - 1)
    for i in range(len(parts) - 1, top - 1, -1):
        at = os.sep.join(parts[:i + 1]) or os.sep
        if os.path.islink(at):
            sys.exit(f"::error::{at} is a link, so {path} is not the file the tested commit holds: "
                     "a list of the tested commit is read only as the regular file at its path")
    return path


def tested_list_lines(path, what):
    """The lines of the list `what` of the tested commit at path, read only as the regular file the
    commit holds (list_file). A list that is not there stops sc.py, naming it: a check that read an
    empty list where the commit holds no list judged the commit by nothing, and a run that said
    nothing about the list it could not read leaves no one to fix it."""
    path = list_file(path)
    try:
        return open(path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError as e:
        sys.exit(f"::error::no {what} at {path} ({e.strerror}), so the tested commit was judged by no such list")


# The partial-skip list, under the tree (tree_list): the row jobs read the tested commit's.
PARTIAL_SKIPS = ".github/sami-checks/partial-skips.txt"


def literal_pattern(lit):
    """A format literal as a pattern of the whole line it prints, each `{...}` argument any text."""
    parts = re.split(r"(\{\{|\}\}|\{[^{}]*\})", lit)
    return re.compile("".join(
        re.escape(p[0]) if p in ("{{", "}}") else ".*" if p.startswith("{") else re.escape(p) for p in parts))


def read_partial_skips(path=None):
    """partial-skips.txt (the tested commit's when path is None): [test, format literal, witness
    regex, reason] per entry. A list that is not there, or one reached through a link, stops sc.py
    by name (tested_list_lines): without it a test that skipped a part reads as one that skipped
    whole, and nothing would name the list the reading needed.
    An entry that holds ABSENT_MARK is refused: only an `absent: ` entry of known-failures.txt
    reads an absence."""
    out = []
    path = tree_list(PARTIAL_SKIPS) if path is None else path
    for line in tested_list_lines(path, "partial-skip list"):
        if line.strip() and not line.startswith("#"):
            f = line.split("\t")
            if len(f) != 4:
                sys.exit(f"{path}: not four tab-separated fields: {line!r}")
            if ABSENT_MARK in line:
                sys.exit(f"{path}: a partial-skip entry never reads an absence line (`{ABSENT_MARK}`): {line!r}")
            out.append(f)
    return out


def partial_rules(path=None):
    """test -> [(the literal's line pattern, the witness, the reason)]."""
    rules = {}
    for test, lit, witness, reason in read_partial_skips(path):
        rules.setdefault(test, []).append((literal_pattern(lit), re.compile(witness, re.M), reason))
    return rules


def skip_reading(name, out, rules):
    """How a passing test's output reads: None when no line of it holds a skip marker; else (its
    skip lines, the reason) when each skip line is printed by a literal the partial-skip list lets
    this test skip and that entry's witness is in the output (a partial pass), else (lines, None). A
    printed absence line (ABSENT_MARK) is never a partial pass, whatever an entry's literal matches."""
    lines = [l.strip() for l in out.splitlines() if SKIP_MARKER.search(l)]
    if not lines:
        return None
    live = [(p, r) for p, w, r in rules.get(name, ()) if w.search(out)]
    used = []
    for l in lines:
        why = None if ABSENT_MARK in l else next((r for p, r in live if p.fullmatch(l)), None)
        if why is None:
            return lines, None
        if why not in used:
            used.append(why)
    return lines, "; ".join(used)


def skip_verdict(res):
    """A unit whose tests checked nothing and said so (they printed a skip marker and passed, or
    their every failed attempt panicked with the marker): the unit is UNKNOWN unless it already
    failed or is UNKNOWN for another reason. A partial pass (the partial-skip list) stays a pass
    and is only listed. Such a test is no pass on any path, so its caller never counted it in
    `passed`: this function does not take it out again."""
    s = res["self_skipped"]
    if s and res["status"] == "PASS":
        res["status"] = "UNKNOWN"
        res["skip_only"] = True
        res["note"] = f"{len(s)} test(s) ran and checked nothing, and said so: " + ", ".join(s[:12])
    return res


EVENT_START = re.compile(r'\{\s*"type"\s*:')
# A line of a report that starts a JSON object, whether or not it reaches the `type` key.
OBJECT_START = re.compile(r'\s*\{\s*"')
# What is left of an event a pipe split: libtest writes each event with one write_all, and a write
# longer than a page first merges `len % 4096` bytes into the pipe's last page, so a child sharing
# the pipe can write between those bytes and the rest. The tail then starts at the `type` key
# (`.github/sami/libtest-bound.py` runs the binary and its children on one pipe).
SPLIT_TAIL = re.compile(r'\s*"type"\s*:\s*"(?:test|suite)"')
# The result libtest-bound.py recovered from libtest's --logfile because the event on stdout was
# cut: the `stdout` of the event it writes is that note, never the test's own output.
LOGFILE_RECOVERED = "its event on stdout was cut"
# A JUnit report of a retry, as the runners write it beside the retry's log: `<stem>.retryN.xml`
# (nextest keeps the output of passing tests, so a skip print of a retry is in there).
RETRY_XML = re.compile(r"\.retry\d+\.xml$")
# A line that ends inside an unfinished `type` key, wherever the object starts on it: `{"ty`,
# `{ "type` and `{"type"` (libtest writes `{ "type": ...`, and a child's write can come first).
KEY_CUT = re.compile(r'\{\s*"(?:t(?:y(?:p(?:e"?)?)?)?)?$')


def whole_json(line):
    """The JSON value the line holds whole, or None: the line, read past a byte-order mark and its
    ending, parses as one value with nothing before or after it."""
    s = line.lstrip("\ufeff").strip()
    if not s:
        return None
    try:
        return json.loads(s)
    except ValueError:
        return None


def cut_short(line):
    """A line that offers this run's report JSON and does not parse whole as one value: a write
    that stopped mid-line (wherever it stopped, the `type` key included), a second object written
    onto the end of a complete one, and an object with a program's text in front of it or behind
    it. Such a line came from no writer this scan can read, and what it holds is unknown, so the
    unit reads UNKNOWN by file and line rather than passing on what was read around it.
    What is left of an event a pipe split is named by its own start (SPLIT_TAIL), because the head
    of such a split can be one or two bytes (`{` or `{ ` with a child's text behind it) that no
    rule here can tell from the program's own writing. That split happens in the middle of a live
    stream, not only at a binary's end: the binary writes on and exits 0, and when the runner ends
    the record itself the counts add up, so nothing else would report the event that was lost.
    A line that offers no object at all is the program's own text, and a line that parses whole and
    is no event is a test's own record (the ts runners write those by the thousand): neither is
    named. A line cut before the first `"` of its object (`{` or `{ ` alone) is NOT named: a lone
    brace is ordinary text in a stream that carries a program's own writes, and its event's tail is
    named on the line below instead."""
    s = line.lstrip("\ufeff").rstrip("\r\n")
    if SPLIT_TAIL.match(s):
        return True
    if not (OBJECT_START.match(s) or EVENT_START.search(s) or KEY_CUT.search(s)):
        return False
    return whole_json(s) is None


def runtime(row):
    """The runtime a row's tests run on: gVisor's rows are `gv-*`, every other row is the host's."""
    return "gvisor" if row.startswith("gv-") else "host"


# A test's record of a capability its run-time probe found missing (pi_shell::testkit::absent): a file in
# SC_ABSENT_DIR named for the test (its function's name) that holds the probe's whole line. gvisor-run.sh makes
# that directory empty for each run of a unit, retries included, and names it here (`--absent DIR`); a host row
# names none, and its tests print the line instead, which reads as a skip (SKIP_MARKER). A record is a regular
# file of that directory with one link, which is what the test wrote: a link, read with the name's own open,
# would let a file of another run, another unit or another tree stand as this run's evidence. The directory
# itself is read the same way: every component of its path, and the entry in it, is opened without following a
# link (O_NOFOLLOW; a link at the directory brings in another unit's records whole), and each record is opened
# without waiting for a writer (O_NONBLOCK) and read only after fstat calls it a regular file, since an open of
# a named pipe with no writer would otherwise hold the parser until the job's deadline.
RECORD_NAME = re.compile(r"[A-Za-z0-9_]+")


def absent_records(absent_dir, row, names):
    """The absence records of a unit's run on ROW: ({test: [its line]}, None), each record tied to the one test of
    NAMES (the unit's tests that ended) whose name is the record's or ends in `::` and it; or (None, why they cannot be
    read): a gVisor row's run names no directory, the directory cannot be listed, a record cannot be read, or its name
    ties to no one test. A host row's run that names no directory has none."""
    if absent_dir is None:
        return ({}, None) if runtime(row) == "host" else (None, "the absence records were not named (no --absent DIR)")
    dir_fd, why = open_unlinked_dir(absent_dir)
    if dir_fd is None:
        return None, why
    try:
        try:
            files = sorted(os.listdir(dir_fd))
        except OSError as e:
            return None, f"the absence records {absent_dir} cannot be listed ({e.strerror})"
        lines = {}
        for f in files:
            hit = [t for t in names if t == f or t.endswith("::" + f)] if RECORD_NAME.fullmatch(f) else []
            if len(hit) != 1:
                return None, f"the absence record {f!r} names {len(hit)} test(s) of the unit, not one"
            try:
                fd = os.open(f, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
            except OSError as e:
                return None, (f"the absence record {f!r} cannot be read ({e.strerror}); a record is a regular file the test "
                              f"wrote in {absent_dir}, never a link to one")
            try:
                with open(fd, "rb") as fh:
                    st = os.fstat(fd)
                    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                        return None, (f"the absence record {f!r} is no file of this run: a record is a regular file with one "
                                      f"link, and this one has mode {stat.filemode(st.st_mode)} and {st.st_nlink} link(s)")
                    lines[hit[0]] = [fh.read().decode("utf-8", errors="replace")]
            except OSError as e:
                return None, f"the absence record {f!r} cannot be read ({e.strerror})"
        return lines, None
    finally:
        os.close(dir_fd)


def open_unlinked_dir(path):
    """(a file descriptor for PATH, None), or (None, why it is no directory of this run): every component is
    opened without following a link, so a link anywhere above or at the directory is refused by name."""
    parts = [p for p in os.path.abspath(path).split(os.sep) if p]
    try:
        fd = os.open(os.sep, os.O_RDONLY | os.O_DIRECTORY)
    except OSError as e:
        return None, f"the absence records {path} cannot be read (/ {e.strerror})"
    for i, part in enumerate(parts):
        try:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError as e:
            os.close(fd)
            here = os.sep + os.sep.join(parts[:i + 1])
            return None, (f"the absence records {path} cannot be read ({here}: {e.strerror}); each directory of the path "
                          f"is a directory of this run, never a link to one")
        os.close(fd)
        fd = nxt
    return fd, None


def libtest_event(line):
    """The libtest event a line is, or None. An event is a whole line of the report format and
    nothing else: one complete JSON object whose `type` is `test` or `suite`, whose `event` is
    text, and which names its test where it is a test's. JSON a test printed inside its own output,
    an object a child wrote in front of an event or behind it, and a line that holds two objects
    are no events, whatever they contain: the runner's writer emits one event to the line, so a
    line of another shape is output, and a line that mixes the two is named (cut_short) rather than
    read. Reading JSON nested in a test's own output let a child's record of a replayed result
    stand for the run's own: a failed retry read as a pass."""
    ev = whole_json(line)
    if not isinstance(ev, dict) or not isinstance(ev.get("event"), str):
        return None
    if ev.get("type") == "suite" or (ev.get("type") == "test" and isinstance(ev.get("name"), str)):
        return ev
    return None


def line_events(lines):
    """The libtest event of each line of a log that is one, in the order they were written."""
    for line in lines:
        ev = libtest_event(line)
        if ev is not None:
            yield ev


def libtest_record(lines):
    """One libtest run's record, as each reader of it (parse_libtest, record_retry, passing_outputs)
    reads it: (the run's test events in order, its suite end or None, what came after that end).
    The suite's own end closes the record. A second end, or a test event after the end, was written
    by something the run that wrote that end did not write with (a child replaying a record of its
    own, two runs' logs in one file), so it is no event of this run: each is listed as (its line,
    its test's name or "a second suite end"), and never read as a result."""
    events, end, after = [], None, []
    for n, line in enumerate(lines, 1):
        ev = libtest_event(line)
        if ev is None:
            continue
        if ev.get("type") == "suite" and ev.get("event") in ("ok", "failed"):
            if end is not None:
                after.append((n, "a second suite end"))
                continue
            end = ev
        elif ev.get("type") == "test":
            if end is not None:
                after.append((n, ev.get("name", "?")))
                continue
            events.append(ev)
    return events, end, after


def not_run_said(end):
    """What a suite end's `not_run` says against the unit, or None. libtest-bound.py ends the record
    after a stall and counts the tests libtest never reported; a count that is not the integer 0
    (absent reads as 0) means the unit was not tested whole. `false` is no count at all, so it is
    named, never read as zero."""
    n = end.get("not_run", 0)
    if isinstance(n, bool) or not isinstance(n, int) or n != 0:
        return f"not_run={n!r}"
    return None


def not_run_names(text):
    """(the test name, the whole line) of each NOT-RUN line: a test that wrote "NOT-RUN <its name>:
    <why>" straight to the binary's stderr, past libtest's capture, skipped itself."""
    return [(m.group(1), m.group(0).strip()) for m in NOT_RUN.finditer(text)]


def parse_libtest(log, exit_code, secs, row, unit, who, partial_path=None, absent_dir=None):
    """libtest's JSON events (-Z unstable-options --format json --report-time, --show-output).
    Text that is not an event (a child's or a thread's own writes) is ignored. libtest's
    `timeout` event is its 60 s warning, not a verdict: the test's own ok or failed comes later.
    The absence records of ABSENT_DIR (absent_records) are read beside them, and `printed_absent`
    names each test whose output held an absence line instead of recording one."""
    started, ended, slow, times, failures, skipped, partial, skip_lines, oks = set(), set(), set(), {}, [], [], [], {}, set()
    partial_lines, printed = {}, set()
    passed = failed = ignored = 0
    suite_end = None
    rules = partial_rules(partial_path)
    try:
        lines = open(log, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        res = result(row, unit, who, "UNKNOWN", exit_code, secs, note="no log")
        if absent_dir is not None or runtime(row) == "gvisor":
            res["absent_unread"] = "its log cannot be read, so no absence record ties to a test"
        return res
    # The whole-line rule says what an event looks like; libtest_record says when the run was
    # still writing them.
    record, suite_end, after = libtest_record(lines)
    after_end = [what for _, what in after]
    for ev in record:
        if ev.get("type") == "test":
            name = ev.get("name", "?")
            e = ev.get("event")
            if e == "started":
                started.add(name)
            elif e == "timeout":
                slow.add(name)
            elif e in ("ok", "failed", "ignored"):
                ended.add(name)
                if ABSENT_MARK in (ev.get("stdout") or ""):
                    printed.add(name)
                if e == "ok":
                    passed += 1
                    oks.add(name)
                    k = skip_reading(name, ev.get("stdout") or "", rules)
                    if k and k[1]:
                        partial.append((name, len(k[0]), k[1]))
                        partial_lines[name] = k[0]
                    elif k:
                        skipped.append(name)
                        skip_lines[name] = k[0]
                elif e == "ignored":
                    ignored += 1
                else:
                    failed += 1
                    failures.append(name)
                if "exec_time" in ev:
                    times[name] = float(ev["exec_time"])
    try:
        code = int(exit_code)
    except ValueError:
        code = None
    tests = sorted(times.items())
    unfinished = sorted(started - ended)
    # A test that writes "NOT-RUN <its name>: <why>" straight to the binary's stderr, past libtest's
    # capture (pi-shell's spawn tests do), skipped itself: the line names the test, so it is matched
    # to the one passing test whose name ends in that name. A line that names no passing test, or
    # more than one, makes the unit UNKNOWN.
    unmatched = []
    for nr, said in not_run_names("\n".join(lines)):
        hit = [t for t in oks if t == nr or t.endswith("::" + nr)]
        if len(hit) == 1:
            if hit[0] not in skipped:
                skipped.append(hit[0])
            # The known-skip entries match a test's skip lines (known_skip).
            if said not in skip_lines.setdefault(hit[0], []):
                skip_lines[hit[0]].append(said)
            if ABSENT_MARK in said:
                printed.add(hit[0])
        elif nr not in unmatched:
            unmatched.append(nr)
    # A test that recorded an absence (absent_records) did not pass: it left out what needs the capability.
    absent_lines, absent_why = absent_records(absent_dir, row, ended)
    for t in absent_lines or ():
        if t in oks and t not in skipped:
            skipped.append(t)
    # A test that printed a skip marker is no pass on any path out of here, so it leaves `passed`
    # now and not at the verdict: every consumer then reads the same count. `ran_passed` keeps
    # libtest's own count, which holds it, for the check against the suite event below.
    ran_passed = passed
    passed -= len(skipped)

    def r(status, note=""):
        res = result(row, unit, who, status, exit_code, secs, passed, failed, ignored, failures, tests, note, skipped,
                     partial, skip_lines, absent_lines=absent_lines, partial_lines=partial_lines)
        res.update(absent_unread=absent_why or "", printed_absent=sorted(printed))
        return res

    if code not in (0, 101):
        note = f"exit {exit_code}: the binary did not finish"
        if code == 124:
            note = "exit 124: the hang bound ended it"
        if unfinished:
            note += "; started and never ended: " + ", ".join(unfinished[:10])
        return r("UNKNOWN", note)
    if suite_end is None:
        return r("UNKNOWN", "no suite result read (was it run with --format json?)")
    if after_end:
        return r("UNKNOWN", f"{len(after_end)} event(s) after this unit's own end, which the run "
                            "that wrote that end did not write: " + ", ".join(after_end[:10]))
    said = not_run_said(suite_end)
    if said:
        # libtest-bound.py ends the record after a stall and counts the tests libtest never
        # reported. They ran no verdict of their own, so the unit passed nothing for them and is
        # never PASS or KNOWN on this run, whatever its failures are.
        return r("UNKNOWN", f"the runner's record says {said}: that many test(s) of this unit "
                            "never ran, so the unit was not tested whole")
    if (suite_end.get("passed"), suite_end.get("failed")) != (ran_passed, failed):
        return r("UNKNOWN", f"the suite says passed={suite_end.get('passed')} failed={suite_end.get('failed')}, "
                            f"the events {ran_passed} and {failed}")
    if (code == 0) != (failed == 0):
        return r("UNKNOWN", f"exit {exit_code} with {failed} failed")
    if unmatched and not failed:
        return r("UNKNOWN", "NOT-RUN line(s) that name no one passing test: " + ", ".join(unmatched[:10]))
    # Records that cannot be read leave the run's absences unknown: no entry may read it, and it is no pass.
    if absent_why and not failed:
        return r("UNKNOWN", absent_why)
    res = r("FAIL" if failed else "PASS")
    if slow:
        res["note"] = "past 60 s: " + ", ".join(sorted(slow)[:10])
    return skip_verdict(res)


def gv_control(log, exit_code, secs, row, unit, who, absent_dir=None):
    """The map-limit control's result: libtest's result, UNKNOWN unless every test of
    ORPHAN_CONTROL_TESTS ran to a verdict; the ones that did not are named."""
    res = parse_libtest(log, exit_code, secs, row, unit, who, absent_dir=absent_dir)
    ran = {n for n, _ in res["tests"]} | set(res["failures"])
    missing = [t for t in ORPHAN_CONTROL_TESTS if t not in ran]
    if missing:
        note = (f"{len(missing)} of the {len(ORPHAN_CONTROL_TESTS)} control tests did not run: "
                + ", ".join(t.rsplit("::", 1)[-1] for t in missing))
        res["note"] = note if res["status"] != "UNKNOWN" else f"{res['note']}; {note}"
        res["status"] = "UNKNOWN"
    return res


def unreadable_shape(r, test):
    """The shape no row of the table names that an attempt of TEST carried, else "". The reader
    cannot say what that attempt did, so wherever a reading of the test is published it is no
    KNOWN: UNKNOWN when a known-failure entry names the test (a retry could have made it KNOWN),
    and NEW, naming the shape, when none does (no retry can make it KNOWN); cmd_summary's
    unread_reading. A unit that holds such a test fails when a failure of it can be read, and
    reads UNKNOWN when none can."""
    return (r.get("unreadable") or {}).get(test, "")


def passed_attempt(out):
    """How an attempt that passed reads: `skip` when its output holds a skip marker (it checked
    nothing), else `pass`. The one rule for every retry: record_retry's and nextest's own."""
    return "skip" if SKIP_MARKER.search(out or "") else "pass"


def failed_attempt(tag, type_, text, test_names=()):
    """How an attempt that failed reads: `unknown` when no row of the shared table names its type
    (shape_problem), `skip` when it names nothing else and its own thread's panic payload says in
    its first line that it checked nothing (unchecked_payload), else `fail`. The one rule for every
    attempt, whatever the other attempts of the same test did. The case itself still counts failed,
    as the table says of a shape it cannot read; but what that attempt did is not known here, so
    the attempt's own word is `unknown`, the record carries the type, and the unit reads UNKNOWN.
    A retry that reads `unknown` is no pass: nothing takes a failure off the list for it."""
    if shape_problem(tag, type_):
        return "unknown"
    return "skip" if unchecked_payload(tag, type_, text, test_names) else "fail"


def nextest_attempts(flaky, rerun, out, test_names=()):
    """The outcomes of nextest's own retries after a test's first attempt. `flaky` and `rerun` are
    the case's <flakyFailure>/<flakyError> and <rerunFailure>/<rerunError> elements as
    (tag, type, text): for a flaky case (its failed attempts, then a last attempt whose output is
    the case's own), each flaky attempt after the first and then the last attempt, which passed or
    skipped; for a failed case, each retry that failed. An attempt that checked nothing reads
    `skip`, as a retry that passed after printing a skip marker does."""
    if flaky:
        return [failed_attempt(*a, test_names) for a in flaky[1:]] + [passed_attempt(out)]
    return [failed_attempt(*a, test_names) for a in rerun]


def own_retry(outcome, i, outcomes, of, first, unnamed=()):
    """One record of a retry nextest ran itself: the attempt's outcome, the tests that ran with it
    (its own process, so one of `of`), the case's first failure, and, where the outcome is
    `unknown`, the shapes of this case the shared table has no row for, so that every reader of the
    record — the summary first — names the type instead of calling the retry a failure."""
    r = {"outcome": outcome, "ran": 1, "of": of, "shape": f"nextest's own retry {i} of {len(outcomes)}",
         "scope": "own-process", "first_failure": first}
    if outcome == "unknown":
        r["unnamed"] = "; ".join(unnamed)
    return r


def junit_cases(path, nextest=True):
    """(full name, kind, seconds, output, (retries, first failure, nextest's retry elements, the
    payload lines that say the case checked nothing, the shapes no row of the table names)) of each
    <testcase> once. `nextest` says who wrote the report: the shared outcome table is cargo-nextest's
    vocabulary, so it reads the `type` of an outcome element only there. bun writes the name of the
    exception its test raised (AssertionError, RangeError, a driver's error class), which says
    nothing in that vocabulary: in a report from any other runner a <failure> or an <error> is a
    failure of the test whatever its type, and no type makes a unit read UNKNOWN. bun nests a
    <testsuite> per describe block, so walking every suite's cases would count a nested case once
    per enclosing suite. kind is ok, failed, unchecked, skipped or flaky.
    nextest's own retries (its Jenkins JUnit: <flakyFailure>/<flakyError> for each failed attempt of
    a test that passed in the end, <rerunFailure>/<rerunError> for each failed retry of a test that
    failed every attempt) give `flaky` (failed, then passed: not a pass) and the retries' outcomes
    after the first attempt (nextest_attempts), with the first failure's message. A case with
    <failure> as well as flaky attempts (nextest's flaky-fail) is `failed`: the runner counted it
    failed.
    `unchecked` is a case whose every failed attempt said, in its panic payload's first line, that
    it checked nothing (unchecked_payload): it is neither a pass nor a failure, and those payload
    lines are what it says about itself. They come out of here and nowhere else: a line of the
    test's own standard output or error that reads like the marker is not a reason it gives, and
    taking it for one would hide a known-skip entry that names the real reason. One attempt that
    genuinely failed, an error raised while rerunning among them, makes the case `failed`: that
    attempt is the only evidence there is."""
    root = ET.parse(path).getroot()
    parent = {c: p for p in root.iter() for c in p}
    for case in root.iter("testcase"):
        name = case.get("name", "?")
        cls = case.get("classname", "")
        if not cls:
            p = parent.get(case)
            cls = p.get("name", "") if p is not None and p.tag == "testsuite" else ""
        full = f"{cls}::{name}" if cls and not name.startswith(cls) else name
        t = float(case.get("time") or 0)
        failed = [e for e in case if e.tag in ("failure", "error")]
        flaky = [e for e in case if e.tag in ("flakyFailure", "flakyError")]
        rerun = [e for e in case if e.tag in ("rerunFailure", "rerunError")] if failed else []
        # A retry element alone, with no <failure> or <error> on its case: nextest never writes
        # it, so it is not read as a retry above. It is not a pass either: the case is a failure
        # and its unit reads UNKNOWN naming the shape, whatever the element's type.
        alone = case_problem(e.tag for e in case)
        own = (name, full)
        attempts = [(e.tag, (e.get("type") or "") if nextest else "", e.text or "") for e in failed + rerun]
        marks = [unchecked_payload(tag, type_, text, own) for tag, type_, text in attempts]
        if case.find("skipped") is not None:
            kind = "skipped"
        elif failed:
            kind = "unchecked" if all(marks) and not flaky else "failed"
        elif alone:
            kind = "failed"
        else:
            kind = "flaky" if flaky else "ok"
        out = "".join((e.text or "") for e in case if e.tag in ("system-out", "system-err"))
        first = flaky[0] if flaky else failed[0] if rerun else None
        message = ""
        if first is not None:
            lines = [l.strip() for l in (first.text or "").split("\n") if l.strip()]
            message = (first.get("message") or " ".join(lines[:2]))[:200]
        elements = len(flaky) or len(rerun)
        tried = [(e.tag, (e.get("type") or "") if nextest else "", e.text or "") for e in (flaky or rerun)]
        retries = nextest_attempts(tried if flaky else [], [] if flaky else tried, out, own) if elements else []
        said = list(dict.fromkeys(marks)) if kind == "unchecked" else []
        # Shapes the shared table does not name, in every outcome element of this case (a retry
        # element alone among them, which the reading above leaves out), and that element itself.
        # Each is a failure already (unchecked_payload gave ""); the unit reads UNKNOWN and names them.
        every = [(e.tag, e.get("type") or "") for e in case if e.tag in OUTCOMES.OUTCOME_TAGS]
        unnamed = ([p for p in dict.fromkeys(shape_problem(tag, type_) for tag, type_ in every) if p]
                   if nextest else []) + ([alone] if alone else [])
        yield full, kind, t, out, (retries, message, elements, said, unnamed)


def junit_merge(out, paths):
    """One JUnit report of several (the passes of a nextest.sh attempt that ran): every <testsuite> of each
    under one <testsuites>. Each input must exist and parse; else nothing is written, and the unit has no
    report (UNKNOWN). Returns the number of test cases written."""
    if os.path.exists(out):
        os.remove(out)
    merged = ET.Element("testsuites")
    for p in paths:
        root = ET.parse(p).getroot()
        merged.extend(root.findall("testsuite") if root.tag == "testsuites" else [root])
    ET.ElementTree(merged).write(out, encoding="unicode")
    return sum(1 for _ in merged.iter("testcase"))


def parse_junit(junit, exit_code, secs, row, unit, who, ok_exits, fail_exits, partial_path=None,
                nextest=True, absent_dir=None):
    """The absence records of ABSENT_DIR (absent_records) are read beside the report, and
    `printed_absent` names each case whose output held an absence line instead of recording one."""
    try:
        code = int(exit_code)
    except ValueError:
        code = None

    def unread(note):
        res = result(row, unit, who, "UNKNOWN", exit_code, secs, note=note)
        if absent_dir is not None or runtime(row) == "gvisor":
            res["absent_unread"] = "its report cannot be read, so no absence record ties to a test"
        return res

    if not os.path.exists(junit):
        return unread(f"exit {exit_code}, and no JUnit report")
    try:
        cases = list(junit_cases(junit, nextest))
    except (ET.ParseError, ValueError) as e:
        return unread(f"the JUnit report does not parse: {e}")
    # A test that checked nothing and said so is no pass: neither a case whose every failed attempt
    # said it, nor one that printed a skip marker and passed. `passed` holds neither of them, here
    # or on any path out of this function, so no consumer counts such a test twice.
    passed = sum(1 for c in cases if c[1] == "ok")
    # A flaky case failed first and passed on nextest's own retry: it is a failure the known-failure
    # list's `flaky: ` rule reads with its retries; the runner counted it passed, so the exit check
    # reads only the cases the runner counted failed. It counted an unchecked case failed (the test
    # panicked), so the exit check reads those too.
    hard = [c[0] for c in cases if c[1] == "failed"]
    unchecked = [c[0] for c in cases if c[1] == "unchecked"]
    failures = hard + [c[0] for c in cases if c[1] == "flaky"]
    ignored = sum(1 for c in cases if c[1] == "skipped")
    rules = partial_rules(partial_path)
    skipped, partial, skip_lines, partial_lines, printed = [], [], {}, {}, set()
    for c in cases:
        if ABSENT_MARK in (c[3] or ""):
            printed.add(c[0])
        if c[1] == "unchecked":
            skipped.append(c[0])
            # Only what the case said in its panic payloads (junit_cases): a line of its own output
            # that reads like the marker is not a reason it gave, and counting it as one would
            # leave a known-skip entry that names the real reason unmatched.
            skip_lines[c[0]] = c[4][3]
            continue
        k = skip_reading(c[0], c[3], rules) if c[1] == "ok" else None
        if k and k[1]:
            partial.append((c[0], len(k[0]), k[1]))
            partial_lines[c[0]] = k[0]
        elif k:
            skipped.append(c[0])
            skip_lines[c[0]] = k[0]
    tests = [(c[0], c[2]) for c in cases if c[1] != "skipped"]
    # A test that recorded an absence (absent_records) did not pass: it left out what needs the capability.
    absent_lines, absent_why = absent_records(absent_dir, row, {c[0] for c in cases if c[1] != "skipped"})
    for t in absent_lines or ():
        if t not in failures and t not in skipped:
            skipped.append(t)
    # A case the runner counted a pass but that printed a skip marker is taken out of `passed` here,
    # not at the verdict: every path out of this function reports the same count.
    passed -= len(skipped) - len(unchecked)
    of = len({n for n, _ in tests} | set(failures))
    retries = {}
    for c in cases:
        outcomes, first, _, _, case_unnamed = c[4]
        if outcomes:
            retries[c[0]] = [own_retry(o, i, outcomes, of, first, case_unnamed) for i, o in enumerate(outcomes, 1)]
    # Each test whose own attempt carried a shape the table does not name: kept per test on every
    # path out of here, so that what the unit says of itself is said of that test wherever a
    # reading of it is published, and a later pass of it publishes no KNOWN.
    unreadable = {c[0]: "; ".join(c[4][4]) for c in cases if c[4][4]}

    def r(s, note=""):
        res = result(row, unit, who, s, exit_code, secs, passed, len(failures), ignored, failures, tests, note, skipped,
                     partial, skip_lines, retries, unreadable, absent_lines=absent_lines, partial_lines=partial_lines)
        res.update(absent_unread=absent_why or "", printed_absent=sorted(printed))
        return res

    if code not in ok_exits + fail_exits:
        return r("UNKNOWN", f"exit {exit_code}: the run did not finish")
    if not cases:
        return r("UNKNOWN", "the JUnit report names no test")
    # Each of nextest's retry elements of a case has its retry record: else the reading of them is
    # broken, and a flaky or failed case would read without its retries.
    unrecorded = [c[0] for c in cases if len(retries.get(c[0], [])) != c[4][2]]
    if unrecorded:
        return r("UNKNOWN", "a flaky case has no recorded retry: " + ", ".join(unrecorded[:12]))
    # Decision of the round: the shared table is closed. A result whose shape no row of it names is
    # a failure (it is in `failures` already), named with this file, the test and the type, so the
    # shape is never passed over and the table gets its row: every such test, with no cap. The unit
    # reads UNKNOWN when it has no other failure; a failure it can read (a test with no such shape)
    # outranks the tests it cannot, and the unit reads FAIL with that failure, naming them.
    unnamed = [f"{c[0]}: {p}" for c in cases for p in c[4][4]]
    said = f"{os.path.basename(__file__)}: a result this reader has no row for: " + "; ".join(unnamed)
    if unnamed and not [f for f in failures if f not in unreadable]:
        return r("UNKNOWN", said)
    counted = len(hard) + len(unchecked)
    if (code in ok_exits) != (not counted):
        said_unchecked = f" ({len(unchecked)} of them checked nothing)" if unchecked else ""
        return r("UNKNOWN", f"exit {exit_code} with {counted} failed{said_unchecked}" + (f"; {said}" if unnamed else ""))
    # Records that cannot be read leave the run's absences unknown: no entry may read it, and it is no pass.
    if absent_why and not failures:
        return r("UNKNOWN", absent_why)
    return skip_verdict(r("FAIL" if failures else "PASS", said if unnamed else ""))


# nextest's exit codes for a run that ran no test of a filterset (nextest-metadata's NextestExitCode): 94,
# INVALID_FILTERSET, which nextest also gives when an operator matches no package of the tree (a
# workflow's `package(omp-shell)` on a tree whose crate is pi-shell: runs 52560986878 to 52561166814),
# and 4, NO_TESTS_RUN, when the filterset matched no test. nextest.sh writes each pass's filterset
# to the unit's log first, on a line that starts NEXTEST_FILTERSET. An attempt whose report paths were
# still there after their removal did not run nextest at all (NOT_CLEARED, from the script's lines that
# start NOT_CLEARED_LINE): no report there is that attempt's own. One whose second pass found a path still
# there after its first pass ran (LATER_NOT_CLEARED) ran that first pass alone: its report, the first
# pass's alone, is its own. gvisor-run.sh writes every attempt to one log, and starts each attempt there
# with ATTEMPT_LINE and the report it writes (attempt_part).
NEXTEST_RAN_NOTHING = {94: "INVALID_FILTERSET", 4: "NO_TESTS_RUN"}
NEXTEST_FILTERSET = "nextest filterset: "
NO_PACKAGE = "didn't match any packages"
NOT_CLEARED = "not-cleared"
LATER_NOT_CLEARED = "later-pass-not-cleared"
NOT_CLEARED_LINE = "sami-checks: not cleared: "
ATTEMPT_LINE = "sami-checks attempt: "


def attempt_part(text, reports):
    """The part of the log TEXT that the attempt writing REPORTS wrote: from the last line ATTEMPT_LINE that
    names one of REPORTS to the next ATTEMPT_LINE, so each attempt reads only its own diagnostics and each
    one is in the note once. A log without such a line (nextest.sh writes a log per attempt) is all its own."""
    lines = text.splitlines(keepends=True)
    want = {os.path.normpath(p) for p in reports if p}
    starts = [i for i, ln in enumerate(lines)
              if ln.startswith(ATTEMPT_LINE) and os.path.normpath(ln[len(ATTEMPT_LINE):].strip()) in want]
    if not starts:
        return text
    end = next((j for j in range(starts[-1] + 1, len(lines)) if lines[j].startswith(ATTEMPT_LINE)), len(lines))
    return "".join(lines[starts[-1] + 1:end])


def nextest_unmatched(text):
    """Each nextest pass in the log TEXT that ran no test, as a phrase that names its filterset: the one
    nextest.sh wrote before it, else the one nextest's own error quotes; and for an operator that matched
    no package, each name nextest underlined in that quote."""
    passes = [[None, []]]
    for line in text.split("\n"):
        if line.startswith(NEXTEST_FILTERSET):
            passes.append([line[len(NEXTEST_FILTERSET):], []])
        else:
            passes[-1][1].append(line)
    out = []
    for filterset, lines in passes:
        errors = [ln.strip() for ln in lines if ln.strip().startswith("error:")]
        quoted, names = None, []
        for i, ln in enumerate(lines):
            m = re.match(r"\s*\d+ │ (.*)$", ln)
            if not m:
                continue
            quoted = quoted or m.group(1)
            under = lines[i + 1] if i + 1 < len(lines) else ""
            cols = [j for j, ch in enumerate(under) if ch in "─┬"]
            if cols and any(NO_PACKAGE in e for e in lines[max(0, i - 3):i]):
                names.append(ln[cols[0]:cols[-1] + 1])
        expr = f"`{filterset or quoted}`" if filterset or quoted else "(a filterset the log does not quote)"
        if names:
            out.append(f"the filterset {expr} names packages this tree does not have: "
                       + ", ".join(f"`{n}`" for n in dict.fromkeys(names)) + f" (nextest: operator {NO_PACKAGE})")
        elif any(e.startswith("error: no tests to run") for e in errors):
            out.append(f"the filterset {expr} matched no test (nextest: no tests to run)")
        elif any("failed to parse filterset" in e for e in errors):
            out.append(f"the filterset {expr} did not parse (nextest: " + "; ".join(errors[:3]) + ")")
    return out


def nextest_ran_nothing(res, log, exit_code=None, attempt=0, reports=(), base=None):
    """A nextest attempt that exited 94 or 4 in any of its passes ran no test of that pass's filterset, one
    that exited NOT_CLEARED did not run, and one that exited LATER_NOT_CLEARED ran its first pass and not its
    second: the unit's run (ATTEMPT 0, whose exit is RES's own unless EXIT_CODE is given) or its retry
    ATTEMPT. The unit is then UNKNOWN, never PASS or KNOWN, whatever report any attempt left, and it lends
    no pass to any row: its passing tests, self-skips and partial passes are dropped, so none counts here or
    covers another user's self-skip, and only its failures stay (those of a first pass that ran, too: its
    report is the attempt's own). A run (ATTEMPT 0) that did not run was read from a report that is not from
    this attempt, so that report names no test: its tests, failures, counts and nextest's own retries are
    dropped too. The tests any other reading held stay named in `tests_unread`, so a later retry is still
    measured against the whole unit. The attempt's REPORTS and LOG are named in `unread_reports` (relative to
    BASE, the result's directory): no reader takes a pass, a skip or a count from them (record_retry,
    skip_lines), and only record_retry opens an attempt's own report there, for the failures it lists (each
    is a failure of the unit, as a failure of a first pass that ran is). The REPORTS of an attempt that did
    not run (NOT_CLEARED) are not its own: they are named in `stale_reports` too, and no reader opens them.
    Its note names each report path that was not cleared, each filterset that matched nothing
    (nextest_unmatched), or says that the log names neither, and keeps the reading of the run when only a
    retry ran nothing. Any other exit leaves RES as it is."""
    given = res["exit"] if exit_code is None else exit_code
    attempt = int(attempt)
    stale = given == NOT_CLEARED and attempt == 0
    try:
        text = attempt_part(open(log, encoding="utf-8", errors="replace").read(), reports) if log else ""
        unread_log = ""
    except OSError as e:
        text, unread_log = "", f"its log cannot be read: {e}"
    if given in (NOT_CLEARED, LATER_NOT_CLEARED):
        left = [ln[len(NOT_CLEARED_LINE):].strip() for ln in text.splitlines() if ln.startswith(NOT_CLEARED_LINE)]
        paths = ", ".join(f"`{p}`" for p in left) or unread_log or f"its log ({log}) names no such path"
        if given == LATER_NOT_CLEARED:
            # The first pass ran, and the scripts merge only the report of a pass that ran: what it found is its
            # own, a failure and a filterset of it that matched nothing alike.
            found = nextest_unmatched(text) if text else []
            own = "the retry is not read" if attempt else "its report is that pass's alone, and the failures it lists stay"
            said = (f"{f'retry {attempt}: ' if attempt else ''}a report path was still there after its removal, so a "
                    f"later pass of this attempt did not run and {own}: {paths}" + "".join(f"; {f}" for f in found))
        else:
            k = len(res.get("failures") or [])
            own = ("no report there is this attempt's own" if attempt else "a report not from this attempt names no test"
                   + (f", so the {k} failure(s) its reading listed are not read" if k else ""))
            said = (f"{f'retry {attempt}: ' if attempt else ''}a report path was still there after its removal, so "
                    f"nextest did not run and {own}: {paths}")
    else:
        try:
            code = int(given)
        except (TypeError, ValueError):
            return res
        if code not in NEXTEST_RAN_NOTHING:
            return res
        found = nextest_unmatched(text) if text else []
        why = unread_log or ("" if found else f"its log ({log}) names no filterset that matched nothing")
        # The tests the attempt's own REPORTS list (gvisor-run.sh reads its run after its retries, which have
        # emptied the reading); without REPORTS, the reading's for the run and none for a retry.
        ran = len(res.get("tests") or [])
        if reports or attempt:
            ran = 0
            for p in reports:
                try:
                    ran += sum(1 for _ in junit_cases(p))
                except (OSError, ET.ParseError, ValueError):
                    pass
        said = (f"{f'retry {attempt}: ' if attempt else ''}nextest exit {code} ({NEXTEST_RAN_NOTHING[code]}): "
                + ("; ".join(found) or why)
                + f"; {f'its report lists {ran} test(s), and none counts as a pass' if ran else 'no test ran'}, "
                "and a filterset that matched nothing is no pass")
    # Each attempt that ran nothing, in order; [-1, the run's own note] while only a retry did.
    attempts = [a for a in res.get("ran_nothing", []) if not (a[0] < 0 and attempt == 0)]
    if not attempts and attempt and res.get("note"):
        attempts.append([-1, res["note"]])
    attempts = sorted(attempts + [[attempt, said]])
    rel = {p: os.path.relpath(p, base) if base else p for p in (*reports, log) if p}
    unread = set(res.get("unread_reports", [])) | set(rel.values())
    # The REPORTS of an attempt that did not run: whatever is at those paths, none of it is that attempt's.
    gone = set(res.get("stale_reports", [])) | ({rel[p] for p in reports if p} if given == NOT_CLEARED else set())
    held = set(res.get("tests_unread", [])) | ({n for n, _ in res.get("tests") or []} if not stale else set())
    out = dict(res, status="UNKNOWN", note="; ".join(s for _, s in attempts), ran_nothing=attempts,
               passed=0, tests=[], self_skipped=[], skip_lines={}, partial=[], skip_only=False,
               unread_reports=sorted(unread), tests_unread=sorted(held), **({"stale_reports": sorted(gone)} if gone else {}))
    if stale:
        # A retry's record (record_retry) is that retry's own; nextest's own retries came from the report.
        later = {n: [x for x in rs if x.get("scope") != "own-process"] for n, rs in (res.get("retries") or {}).items()}
        out.update(failed=0, failures=[], ignored=0, retries={n: rs for n, rs in later.items() if rs})
    return out


def cmd_ran_nothing(result_path, attempt, exit_code, log, *reports):
    """`sc.py ran-nothing RESULT TRY EXIT LOG [REPORT...]` (nextest.sh, gvisor-run.sh): nextest_ran_nothing for
    attempt TRY of RESULT's unit (0: its run, N: its retry N), which exited EXIT (94 or 4 when any of its passes
    did, `not-cleared` when it did not run, `later-pass-not-cleared` when its first pass ran and its second did
    not), wrote LOG and left REPORT. RESULT is written again when that attempt ran nothing. Returns the unit's
    status."""
    r = json.load(open(result_path, encoding="utf-8"))
    out = nextest_ran_nothing(r, log, exit_code, attempt, reports, os.path.dirname(os.path.abspath(result_path)))
    if out is not r:
        json.dump(out, open(result_path, "w", encoding="utf-8"))
    return out["status"]


def disqualified_reports(results_dir):
    """The reports and logs of each attempt that ran nothing or did not run (nextest_ran_nothing's
    `unread_reports`, each relative to its result's directory), as paths under RESULTS_DIR."""
    out = set()
    for dp, _, files in os.walk(results_dir):
        for f in files:
            if not f.endswith(".json"):
                continue
            try:
                with open(os.path.join(dp, f), encoding="utf-8") as fh:
                    r = json.load(fh)
            except (OSError, ValueError):
                continue
            if isinstance(r, dict) and isinstance(r.get("unread_reports"), list):
                out |= {os.path.normpath(os.path.join(dp, p)) for p in r["unread_reports"] if isinstance(p, str)}
    return out


def parse_bun(junit, log, exit_code, secs, row, unit):
    try:
        text = open(log, encoding="utf-8", errors="replace").read()
    except OSError:
        text = ""
    # bun, not nextest: its `type` is the exception class the test raised, which the shared
    # outcome table does not speak for. A typed <failure> here is the test failing, as it was
    # before that table existed.
    res = parse_junit(junit, exit_code, secs, row, unit, "runner", (0,), (1,), nextest=False)
    m = re.search(r"^Ran (\d+) tests? across (\d+) files?\.", text, re.M)
    if res["status"] != "UNKNOWN" and not m:
        res["status"] = "UNKNOWN"
        res["note"] = "bun ended without its summary line (`Ran N tests across M files.`), so the files after its last output never ran"
        return res
    # bun's own counts must agree with what the JUnit reader counted.
    own = {k: int(n) for n, k in re.findall(r"^\s*(\d+) (pass|fail)\s*$", text, re.M)}
    if res["status"] != "UNKNOWN" and (own.get("pass"), own.get("fail", 0)) != (res["passed"] + len(res["self_skipped"]), res["failed"]):
        res["status"] = "UNKNOWN"
        res["note"] = (f"bun counts {own.get('pass')} pass and {own.get('fail', 0)} fail, the JUnit report "
                       f"{res['passed'] + len(res['self_skipped'])} and {res['failed']}")
    return res


def parse_bun_only_here(junit, log, exit_code, secs, row, unit):
    """parse_bun for a file that skips itself on every other platform (WINDOWS_TS): a pass with a
    skipped case, or with none passed, did not run where it must, and reads UNKNOWN."""
    res = parse_bun(junit, log, exit_code, secs, row, unit)
    if res["status"] == "PASS" and (res["ignored"] or res["self_skipped"] or not res["passed"]):
        res["status"] = "UNKNOWN"
        res["note"] = (f"{res['passed']} passed, {res['ignored'] + len(res['self_skipped'])} skipped: the file runs only "
                       "on this platform, and a skip here means it did not run")
    return res


def parse_plain(exit_code, secs, row, unit, log):
    try:
        tail = open(log, encoding="utf-8", errors="replace").read().splitlines()[-15:]
    except OSError:
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note="no log")
    if exit_code in ("124", "125", "126", "127", "137") or (exit_code.isdigit() and int(exit_code) > 128):
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note=f"exit {exit_code}: the time bound or a signal ended it")
    ok = exit_code == "0"
    return result(row, unit, "runner", "PASS" if ok else "FAIL", exit_code, secs, int(ok), int(not ok),
                  failures=[] if ok else [f"{unit}: exit {exit_code}: " + " / ".join(l.strip() for l in tail if l.strip())[-600:]])


# The clippy row applies the cut's rule (Cut7's kit: a crate fails only on findings beyond what the
# release already has) without linting the release a second time: the findings the release has
# are checked in, one line per (crate, file, lint code, message) with a count. See the file's
# header for how to regenerate it.
CLIPPY_BASELINE = ".github/sami-checks/clippy-baseline.txt"


def read_lines(path):
    try:
        return open(path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        return None


# The key of a compile error that carries no lint code (rustc gives a syntax error none). It is a
# finding that no baseline line holds: a target that did not compile was never linted.
UNCODED_ERROR = "error"


def cargo_messages(path):
    """The cargo messages of a `--message-format=json` log, and the numbers of its lines that look
    like cargo messages (`{"reason":`) but do not parse: ([message], [line number]). None when there
    is no log."""
    lines = read_lines(path)
    if lines is None:
        return None
    out, unread = [], []
    for n, line in enumerate(lines, 1):
        if not line.startswith('{"reason":'):
            continue
        try:
            out.append(json.loads(line))
        except ValueError:
            unread.append(n)
    return out, unread


def clippy_diagnostics(path):
    """The findings in a `cargo clippy --message-format=json` log, and the numbers of its lines that
    look like cargo messages (`{"reason":`) but do not parse: ({(file, code, message): {(line,
    column)}}, [line number]). A finding is a compiler message with a primary span and a code: its
    lint or error code (diagnostic `code.code`), or UNCODED_ERROR for an error with none. The same
    finding in several of a crate's targets (a module that the lib test and a test binary both
    build) is one, by its place. None when there is no log."""
    got = cargo_messages(path)
    if got is None:
        return None
    events, unread = got
    out = {}
    for ev in events:
        if ev.get("reason") != "compiler-message":
            continue
        m = ev.get("message") or {}
        code = (m.get("code") or {}).get("code") or (UNCODED_ERROR if m.get("level") == "error" else None)
        span = next((s for s in m.get("spans") or () if s.get("is_primary")), None)
        if code and span:
            out.setdefault((span["file_name"], code, m.get("message", "")), set()).add((span["line_start"], span["column_start"]))
    return out, unread


def clippy_dropped(path, manifest, crate_dir, own):
    """The compiler messages of the crate whose findings OWN holds ({(file, code, message): {(line,
    column)}}, its findings under CRATE_DIR) that give no finding OWN reads, each as `place: code:
    message`. A message is the crate's when cargo names MANIFEST as its `manifest_path` (a message
    that names no manifest is the crate's when a span of it is under CRATE_DIR); a warning or an
    error gives no finding when none of its spans is a place OWN holds under its key: it has no
    code, no primary span, or its place is outside CRATE_DIR (a file the crate includes from
    elsewhere, or one a build script wrote). A summary rustc writes with no code and no span
    (`aborting due to N previous errors`) is no message here. Every lint is a warning (clippy.sh:
    --cap-lints warn), so clippy's exit no longer says that it found something: under -D warnings
    any lint of the crate made it exit 101, and exit 101 with no finding of its own read UNKNOWN.
    This is that cross-check, message by message."""
    got = cargo_messages(path)
    if got is None:
        return []
    pre = crate_dir.rstrip("/") + "/"
    out = []
    for ev in got[0]:
        if ev.get("reason") != "compiler-message":
            continue
        m = ev.get("message") or {}
        spans = m.get("spans") or []
        if "manifest_path" in ev:
            if ev["manifest_path"] != manifest:
                continue
        elif not any(str(s.get("file_name", "")).startswith(pre) for s in spans):
            continue
        if m.get("level") not in ("warning", "error"):
            continue
        given = (m.get("code") or {}).get("code")
        if not given and not spans:
            continue
        code = given or (UNCODED_ERROR if m.get("level") == "error" else None)
        text = m.get("message", "")
        if any((s.get("line_start"), s.get("column_start")) in own.get((s.get("file_name"), code, text), ()) for s in spans):
            continue
        at = next((s for s in spans if s.get("is_primary")), spans[0] if spans else {})
        place = f"{at['file_name']}:{at.get('line_start')}" if at.get("file_name") else "no span"
        out.append(f"{place}: {code or 'no code'}: {text[:120]}")
    return out


def read_clippy_baseline(path=None):
    """{(crate, file, code, message): count} from the baseline file (the tested commit's when path is
    None, tree_list): `crate<TAB>file<TAB>code<TAB>count<TAB>message` a line, `#` comments. A
    missing or malformed file, or one reached through a link, stops sc.py: the crate then has no
    result, and reads UNKNOWN."""
    path = tree_list(CLIPPY_BASELINE) if path is None else path
    lines = tested_list_lines(path, "clippy baseline")
    base = {}
    for n, line in enumerate(lines, 1):
        if not line.strip() or line.startswith("#"):
            continue
        parts = line.split("\t", 4)
        if len(parts) != 5 or not parts[3].isdigit():
            sys.exit(f"{path}:{n}: want crate<TAB>file<TAB>code<TAB>count<TAB>message")
        crate, f, code, count, msg = parts
        base[(crate, f, code, msg)] = int(count)
    return base


def clippy_baseline_lines(log, crate, crate_dir, metadata, baseline_path=None):
    """The baseline lines of one crate's findings in its log (the regeneration step's input). A
    compile error with no code is never a baseline line; it and any line that did not parse are
    named in a comment line instead, so a regenerated baseline cannot take them in unseen. A crate
    the log shows was not linted whole (clippy_not_linted) gives its lines in the baseline at
    BASELINE_PATH unchanged, after a comment naming the units it did not lint: a regenerated
    baseline cannot drop a line for a unit that was not linted."""
    seen = clippy_not_linted(log, crate, metadata)
    if seen is None or seen[0]:
        why = (f"the cargo metadata ({metadata}) names no units of {crate}" if seen is None else
               f"{len(seen[0])} unit(s) were not linted: " + ", ".join(u for u, _ in seen[0][:12]) + (", ..." if len(seen[0]) > 12 else ""))
        print(f"# {crate}: not linted whole ({why}), so its lines are the baseline's, unchanged")
        for (c, f, code, msg), n in sorted(read_clippy_baseline(baseline_path).items()):
            if c == crate:
                print(f"{c}\t{f}\t{code}\t{n}\t{msg}")
        return
    diags, unread = clippy_diagnostics(log) or ({}, ["(no log)"])
    own = {k: v for k, v in diags.items() if k[0].startswith(crate_dir.rstrip("/") + "/")}
    for (f, code, msg), locs in sorted(own.items()):
        if code == UNCODED_ERROR:
            print(f"# {crate}: a compile error, not a baseline line: {f}:{min(locs)[0]}: {msg}")
        else:
            print(f"{crate}\t{f}\t{code}\t{len(locs)}\t{msg}")
    if unread:
        print(f"# {crate}: log lines that did not parse, so their findings are missing here: {', '.join(map(str, unread[:12]))}")


def clippy_crates(metadata, crates):
    """Each crate's directory and library root, relative to the workspace root, from
    `cargo metadata --no-deps`; "-" for what the tree does not have."""
    meta = json.load(open(metadata, encoding="utf-8"))
    root = meta["workspace_root"]
    pkgs = {p["name"]: p for p in meta["packages"]}
    for c in crates:
        p = pkgs.get(c)
        if p is None:
            print(f"{c}\t-\t-")
            continue
        lib = next((t["src_path"] for t in p["targets"] if any(k.endswith("lib") or k == "proc-macro" for k in t["kind"])), None)
        print(f"{c}\t{os.path.relpath(os.path.dirname(p['manifest_path']), root)}\t{os.path.relpath(lib, root) if lib else '-'}")


# The kinds of a cargo target that cargo calls "lib" (cargo metadata names a cdylib-only library
# `cdylib`; cargo's "could not compile" line still says `(lib test)`).
CLIPPY_LIB_KINDS = ("lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro")


def clippy_target(kinds, name):
    """A cargo target in cargo's own words: `lib`, `build script`, or `<kind> "<name>"`."""
    if any(k in CLIPPY_LIB_KINDS for k in kinds):
        return "lib"
    if "custom-build" in kinds:
        return "build script"
    return f'{kinds[0] if kinds else "?"} "{name}"'


def clippy_unit(kinds, name, test):
    """A unit cargo builds, in the words of its `could not compile `crate` (<unit>)` line: the
    target, and ` test` for one built as a test harness, except a test or bench target (cargo
    says `lib test`, `bin "obash" test`, `test "comptest"`)."""
    target = clippy_target(kinds, name)
    return target + " test" if test and not target.startswith(("test ", "bench ")) else target


def clippy_unit_target(unit):
    """The target of a unit clippy_unit names."""
    return unit[:-len(" test")] if unit.endswith(" test") and not unit.startswith(("test ", "bench ")) else unit


def clippy_units(metadata, crate):
    """(manifest path, [unit]) for the units `cargo clippy -p CRATE --tests` builds, from `cargo
    metadata --no-deps`: its build script, each target cargo tests (`test` true in the metadata),
    built as a test, and `lib` when another of those targets needs the library. None when the
    metadata cannot be read, names no such package, or names no unit of it: a crate with no unit
    to compare has not been seen linted, so it can never read clean."""
    try:
        pkg = next((p for p in json.load(open(metadata, encoding="utf-8"))["packages"] if p["name"] == crate), None)
        if pkg is None:
            return None
        units, has_lib, needs_lib = [], False, False
        for t in pkg["targets"]:
            target = clippy_target(t["kind"], t["name"])
            has_lib |= target == "lib"
            if target == "build script":
                units.append(target)
            elif t.get("test", target == "lib" or t["kind"][0] in ("bin", "test")):
                units.append(clippy_unit(t["kind"], t["name"], True))
                needs_lib |= target != "lib"
        if has_lib and needs_lib:
            units.insert(units.index("lib test") if "lib test" in units else len(units), "lib")
        return (pkg["manifest_path"], units) if units else None
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        return None


def clippy_not_linted(log, crate, metadata):
    """Each unit of CRATE that its `cargo clippy --tests --message-format=json` log (stdout and
    stderr) shows clippy did not lint, with why, and the number it did lint: ([[unit, why]],
    linted); None when the metadata names no units of the crate. A unit was linted when cargo
    reports its artifact, or reports that it did not compile while every error rustc gave its
    target was a lint (rustc runs all of a crate's lints before it stops on lint errors). A unit
    whose target had another error (a code E0000-E9999 or none) was not linted whole: rustc stops
    on it before its later lints. A unit cargo neither built nor reported was not linted at all:
    cargo builds no unit whose dependency did not compile (at Cut15, Cut16 and Cut17, pi-shell's
    lib failed on one lint under -D warnings, and none of its 71 tests nor obash was linted)."""
    got = clippy_units(metadata, crate)
    if got is None:
        return None
    manifest, units = got
    built, failed, others, lint_errors, errors = set(), [], [], set(), {}
    for ev in (cargo_messages(log) or ([], []))[0]:
        if ev.get("manifest_path") != manifest or not isinstance(ev.get("target"), dict):
            continue
        kinds, name = ev["target"].get("kind") or [], ev["target"].get("name", "")
        if ev.get("reason") == "compiler-artifact":
            built.add(clippy_unit(kinds, name, (ev.get("profile") or {}).get("test")))
        elif ev.get("reason") == "compiler-message" and (ev.get("message") or {}).get("level") == "error":
            code = ((ev["message"].get("code") or {}).get("code")) or ""
            if re.fullmatch(r"E\d{4}|", code):
                errors.setdefault(clippy_target(kinds, name), ev["message"].get("message", ""))
            else:
                lint_errors.add(clippy_target(kinds, name))
    lines = read_lines(log) or []
    for line in lines:
        m = re.match(r"error: could not compile `([^`]+)` \((.+?)\)", line)
        if m and m[1] == crate:
            failed.append(m[2])
        elif m:
            others.append(f"`{m[1]}` ({m[2]})")
    needed = [f"`{u}`" for u in failed if u in ("lib", "build script")] + others
    first = next((l for l in lines if l.startswith("error") and "could not compile" not in l), None)
    skipped = (f"cargo did not build it: {', '.join(needed)} did not compile" if needed else
               f"cargo did not build it: {first[:300]}" if first else "cargo neither built it nor said that it failed")
    out = []
    for u in dict.fromkeys(units + failed):
        target = clippy_unit_target(u)
        if u in built or (u in failed and target in lint_errors and target not in errors):
            continue
        if u in failed:
            why = f"error: {errors[target][:300]}" if target in errors else "no error message"
            out.append([u, f"it did not compile ({why}), so rustc did not run all its lints"])
        else:
            out.append([u, skipped])
    return out, len(dict.fromkeys(units + failed)) - len(out)


def parse_clippy(log, exit_code, secs, crate, crate_dir, ctl_log, ctl_file, metadata, baseline_path=None):
    """One crate's clippy result, by the cut's rule against the baseline. Its findings are those in
    files under its own directory (a dependency's are not this crate's). FAIL: a finding whose key
    the baseline lacks, a key with more places than the baseline counts, or a compile error with no
    code (UNCODED_ERROR, which no baseline line holds: its target was never linted), each place
    named `file:line: code: message`. KNOWN: findings, each within the baseline. PASS: no finding.
    Each unit of the crate that it did not lint (clippy_not_linted, from METADATA's targets) is
    named in not_linted and reads UNKNOWN: the crate cannot read PASS or KNOWN then, a finding it
    did read still fails it, and no baseline line is listed as fallen (a key with fewer places here
    may be in a unit it did not lint).
    A baseline key with fewer places here is listed (baseline_fell) with the line that replaces it,
    never a failure. KNOWN and PASS also need the control run to read the unused import clippy.sh
    planted in the crate's library root, a finding the baseline lacks. Anything else is UNKNOWN: no
    log, a log line that looks like a cargo message but does not parse (its finding is unread), an
    exit other than 0 or 101 (clippy did not finish), exit 101 with no finding of its own, a
    compiler message of the crate that gives no finding it reads (clippy_dropped). Every lint is a
    warning (clippy.sh: --cap-lints warn), so a finding comes with exit 0 as with 101."""
    base = {(f, code, msg): n for (c, f, code, msg), n in read_clippy_baseline(baseline_path).items()
            if c == crate and code != UNCODED_ERROR}
    unlinted = []

    def r(status, failures=(), note="", fell=()):
        res = result("clippy", crate, "runner", status, exit_code, secs, failed=len(failures), failures=failures, note=note)
        res["baseline_fell"] = list(fell)
        res["not_linted"] = list(unlinted)
        return res

    if crate_dir == "-":
        return r("UNKNOWN", note=f"the tree has no package {crate}")
    got = clippy_diagnostics(log)
    if got is None:
        return r("UNKNOWN", note="no log")
    diags, unread = got
    own = {k: v for k, v in diags.items() if k[0].startswith(crate_dir.rstrip("/") + "/")}
    seen = clippy_not_linted(log, crate, metadata)
    if seen is None:
        return r("UNKNOWN", note=f"the cargo metadata ({metadata}) names no units of {crate}, so what clippy linted is not known")
    unlinted[:] = seen[0]
    gap = (f"{len(unlinted)} of {len(unlinted) + seen[1]} unit(s) of {crate} were not linted, each named UNKNOWN"
           if unlinted else "")
    try:
        code = int(exit_code)
    except ValueError:
        code = None
    if code not in (0, 101):
        return r("UNKNOWN", note=f"exit {exit_code}: clippy did not finish" + (" (the time bound ended it)" if code == 124 else ""))
    if code == 101 and not own and not unread:
        first = next((l for l in read_lines(log) or () if l.startswith("error")), "no error line")
        return r("UNKNOWN", note=f"exit 101 and no finding under {crate_dir}/, so it was not linted: {first[:300]}")
    beyond, known = [], 0
    for (f, lint, msg), places in sorted(own.items()):
        b = base.get((f, lint, msg), 0)
        if len(places) > b:
            more = f" ({len(places)} here, {b} in the baseline)" if b else ""
            beyond += [f"{f}:{line}: {lint}: {msg}{more}" for line, _ in sorted(places)]
        else:
            known += len(places)
    fell = []
    for (f, lint, msg), b in sorted(base.items()):
        n = len(own.get((f, lint, msg), ()))
        if n < b:
            fix = "delete its line" if n == 0 else f"its line becomes `{crate}\t{f}\t{lint}\t{n}\t{msg}` (tab-separated)"
            fell.append(f"{f}: {lint}: {msg} ({n} here, {b} in the baseline): {fix}")
    if unlinted and fell:
        gap += f"; {len(fell)} baseline line(s) with fewer places here are not listed for removal, as a unit not linted may hold them"
        fell = []
    if unread:
        return r("UNKNOWN", beyond, f"log line(s) {', '.join(map(str, unread[:12]))} look like cargo messages and do not parse, "
                                    "so their findings are unread", fell)
    dropped = clippy_dropped(log, clippy_units(metadata, crate)[0], crate_dir, own)
    if dropped:
        return r("UNKNOWN", beyond, f"{len(dropped)} compiler message(s) of {crate} give no finding the reader can place, "
                                    f"so a finding may be unread: {dropped[0]}", fell)
    ctl = clippy_diagnostics(ctl_log)
    caught = ctl is not None and any(f == ctl_file and lint == "unused_imports" and CLIPPY_CONTROL in msg for f, lint, msg in ctl[0])
    said = "the planted control read as a finding beyond the baseline" if caught else (
        "the control left no log" if ctl is None else f"the control's unused import planted in {ctl_file} was not read as a finding")
    if beyond:
        return r("FAIL", beyond, f"{len(beyond)} finding(s) beyond the baseline; {known} within it; {said}" + (f"; {gap}" if gap else ""), fell)
    if unlinted:
        return r("UNKNOWN", note=f"{gap}; in the units it linted, {known} finding(s), each within the baseline; {said}")
    if not caught:
        return r("UNKNOWN", note=f"{said}, so a clean result proves nothing", fell=fell)
    if known:
        return r("KNOWN", note=f"{known} finding(s), each within the baseline; {said}", fell=fell)
    return r("PASS", note=said, fell=fell)


def read_kv(path):
    out = {}
    for line in read_lines(path) or ():
        k, sep, v = line.partition("=")
        if sep:
            out[k.strip()] = v.strip()
    return out


def read_tsv(path):
    rows = [l.split("\t") for l in read_lines(path) or ()]
    return [dict(zip(rows[0], r)) for r in rows[1:]] if rows else None


# The words by which the platform checks' report puts UNKNOWN before the verdict it counted for a
# leg that holds a shape no row of the outcome table names (pc.py leg_line).
LEG_COUNTED = " over the counted verdict: "
# How platform_results names a passing case whose output says it checked nothing.
SAID_NO_CHECK = "a pass that said it checked nothing"


def platform_results(pc_dir, commit):
    """One result per platform in PLATFORMS from the platform checks' own report (pc-report:
    summary.md, verdicts.tsv, tests.tsv) and each leg's meta.env and JUnit report, all found
    under pc_dir. The verdict is the report's own, for the head tree and the runner's user: PASS
    reads PASS; FAIL, TIMEOUT and FLAKY read FAIL with each test that did not pass named; any
    other verdict, a report of another commit, or a platform it gives no verdict for reads UNKNOWN.
    An UNKNOWN names the head build's failure on that platform, when its build record
    (pc-build-<platform>-head) shows one, with the first compiler error. The report's clippy
    verdict for the head (user `clippy`: the read-limit gate linted on that platform) joins the
    tests': each finding fails the platform, named "<file>:<line>: <lint>: <message>" as the
    clippy row names one; a clippy verdict that is not PASS or FAIL, or none, makes a platform
    whose tests passed UNKNOWN."""
    where = {}
    for dirpath, _, names in os.walk(pc_dir):
        for n in names:
            where.setdefault(n, []).append(os.path.join(dirpath, n))
    unit = PLATFORM_CRATES

    def unknown(note):
        return [result(p, unit, "runner", "UNKNOWN", "-", 0, note=note) for p in PLATFORMS]

    if len(where.get("verdicts.tsv", ())) != 1:
        return unknown(f"the platform checks' report (pc-report) was not read: {len(where.get('verdicts.tsv', ()))} verdicts.tsv found")
    report = os.path.dirname(where["verdicts.tsv"][0])
    summary = "\n".join(read_lines(os.path.join(report, "summary.md")) or ())
    verdicts = read_tsv(os.path.join(report, "verdicts.tsv"))
    tests = read_tsv(os.path.join(report, "tests.tsv"))
    if verdicts is None or tests is None:
        return unknown("the platform checks' report has no verdicts.tsv or tests.tsv to read")
    m = re.search(r"^\| head \| `([0-9a-f]{40})` \|$", summary, re.M)
    if not m or m.group(1) != commit:
        return unknown(f"the platform checks' report is of head {m.group(1) if m else '(none named)'}, not {commit}")
    legs = {}
    for path in where.get("meta.env", ()):
        kv = read_kv(path)
        if (kv.get("tree"), kv.get("who")) == ("head", "user"):
            legs.setdefault(kv.get("platform"), []).append((kv, os.path.dirname(path)))

    def build_failure(p):
        for path in where.get("build.env", ()):
            d = os.path.dirname(path)
            kv = read_kv(path)
            if os.path.basename(d) != f"pc-build-{p}-head" or kv.get("exit") in (None, "0"):
                continue
            log = read_lines(os.path.join(d, "build-head.log")) or []
            for i, l in enumerate(log):
                if re.match(r"error(\[E\d+\])?: ", l):
                    at = next((x.split("-->", 1)[1].strip() for x in log[i + 1:i + 3] if "-->" in x), "")
                    return f"the head's test build failed (exit {kv['exit']}): {l.strip()}" + (f" at {at}" if at else "")
            return f"the head's test build failed (exit {kv['exit']})"
        return ""

    def clippy(p):
        """(status, findings, note) of the platform checks' clippy verdict for the head on P (pc.py
        clippy_line: the read-limit gate, clippy::disallowed_methods in pi-builtins and pi-shell,
        linted for P). Each finding is named as the clippy row names one, from the head build's
        clippy-head.txt; a FAIL that names none, or no single verdict, reads UNKNOWN."""
        lines = [v.get("verdict", "") for v in verdicts if (v.get("platform"), v.get("tree"), v.get("user")) == (p, "head", "clippy")]
        if len(lines) != 1:
            return "UNKNOWN", [], f"the platform checks' report gives {len(lines)} clippy verdicts for the head on {p}, not 1"
        found = []
        for path in where.get("clippy-head.txt", ()):
            if os.path.basename(os.path.dirname(path)) == f"pc-build-{p}-head":
                for l in read_lines(path) or ():
                    m = re.match(r"^(.*?):(\d+):\d+: (.*)$", l)
                    if m:
                        found.append(f"{m.group(1)}:{m.group(2)}: {m.group(3)}")
        word = lines[0].split(" ", 1)[0]
        if word == "PASS":
            return "PASS", [], ""
        if word == "FAIL" and found:
            return "FAIL", found, ""
        if word == "FAIL":
            return "UNKNOWN", [], f"clippy: {lines[0]}, but the head build's clippy-head.txt names no finding"
        return "UNKNOWN", [], f"clippy: {lines[0]}"

    out = []
    rules = partial_rules()
    for p in PLATFORMS:
        key = lambda row: (row.get("platform"), row.get("tree"), row.get("user")) == (p, "head", "user")
        lines = [v.get("verdict", "") for v in verdicts if key(v)]
        cstatus, cfound, cnote = clippy(p)
        if len(lines) != 1:
            bf = build_failure(p)
            note = f"the platform checks' report gives {len(lines)} verdicts for the head on {p}, not 1" + (f"; {bf}" if bf else "")
            # A clippy finding fails the platform even when its tests gave no verdict.
            out.append(result(p, unit, "runner", "FAIL" if cfound else "UNKNOWN", "-", 0, 0, len(cfound),
                              failures=cfound, note=note + (f"; {cnote}" if cnote else "")))
            continue
        line = lines[0]
        mine = [t for t in tests if key(t)]
        # A failure is named as the JUnit report names the test (binary::test), so the known-failure
        # list can name it. A timeout, or a test with no verdict, gets its verdict after the name, so no
        # entry makes it KNOWN. Its retries are nextest's own, in the same run (the shared reader,
        # junit_cases: a <flakyFailure> attempt that then passed is a fail then a pass; a failed
        # retry is a fail, or a skip where that attempt checked nothing and said so), one record
        # each, scope own-process, over every repeat of every leg: failure_reason gives a flaky
        # entry its reason only when one of them passed.
        # `named` maps each failure as it is shown to the test's own key (binary::test), the key the
        # leg's JUnit report gives it: the verdict after a timeout's name is for display only, and
        # every lookup of what the reader read of that test goes through the test's own key.
        bad, named = [], {}
        for t in mine:
            v = t.get("verdict")
            if v != "PASS":
                shown = f"{t.get('binary')}::{t.get('test')}" + ("" if v in ("FAIL", "FLAKY") else f" ({v})")
                bad.append(shown)
                named[shown] = f"{t.get('binary')}::{t.get('test')}"
        times, retries, unrecorded, unnamed, unreadable, kinds = [], {}, [], [], {}, {}
        for _, d in legs.get(p, ()):
            try:
                cases = list(junit_cases(os.path.join(d, "junit.xml")))
            except (OSError, ET.ParseError):
                continue
            times += [(c[0], c[2]) for c in cases if c[1] != "skipped"]
            of = len({c[0] for c in cases if c[1] != "skipped"})
            for c in cases:
                kinds.setdefault(c[0], set()).add(c[1])
                # A pass whose output says it checked nothing (a skip marker no partial-skip entry
                # lets it print, as parse_junit reads a passing case) is no pass. The report holds
                # a passing test's output only with the platform checks' keep_success_output.
                said_skip = skip_reading(c[0], c[3], rules) if c[1] == "ok" else None
                if said_skip and not said_skip[1]:
                    kinds[c[0]].add(SAID_NO_CHECK)
                outcomes, first, elements, _, case_unnamed = c[4]
                # Each of nextest's retry elements has its record, as parse_junit requires: else the
                # reading of them is broken, and the case would read without its retries.
                if len(outcomes) != elements:
                    unrecorded.append(c[0])
                unnamed += [f"{c[0]}: {x}" for x in case_unnamed]
                if case_unnamed:
                    was = [unreadable[c[0]]] if c[0] in unreadable else []
                    unreadable[c[0]] = "; ".join(dict.fromkeys(was + case_unnamed))
                retries.setdefault(c[0], []).extend(
                    own_retry(o, i, outcomes, of, first, case_unnamed) for i, o in enumerate(outcomes, 1))
        # The report's own shape of each test (tests.tsv's `shape`, which the platform checks write
        # from the same leg) is that test's shape too where this reader did not read it from the leg:
        # the leg's download can fail while the report's lands. The reading published of the test is
        # then the same with the leg as without it.
        for t in mine:
            n, shape = f"{t.get('binary')}::{t.get('test')}", (t.get("shape") or "").strip()
            if shape and shape not in unreadable.get(n, ""):
                unnamed.append(f"{n}: {shape}")
                unreadable[n] = "; ".join(([unreadable[n]] if n in unreadable else []) + [shape])
        secs = max((int(kv.get("run_seconds") or 0) for kv, _ in legs.get(p, ())), default=0)
        exit_code = ",".join(kv.get("run_exit", "?") for kv, _ in legs.get(p, ())) or "-"
        ign = re.search(r"\bignored=(\d+)", line)
        # The report reads a leg that holds a shape no row names UNKNOWN over the verdict it counted
        # (pc.py leg_line). Where this reader names such shapes too, it weighs the counted verdict
        # below, as it weighs its own: a failure it can read outranks a test it cannot.
        word = line.split(" ", 1)[0]
        if word == "UNKNOWN" and unnamed and LEG_COUNTED in line:
            word = line.split(LEG_COUNTED, 1)[1].split(" ", 1)[0]
        status = {"PASS": "PASS", "FAIL": "FAIL", "TIMEOUT": "FAIL", "FLAKY": "FAIL"}.get(word, "UNKNOWN")
        note = line if status == "UNKNOWN" else ""
        if (status == "PASS" and (bad or not mine)) or (status == "FAIL" and not bad):
            status, note = "UNKNOWN", f"the verdict ({line}) and the report's test list disagree"
        if unrecorded:
            status, note = "UNKNOWN", "a flaky case has no recorded retry: " + ", ".join(sorted(set(unrecorded))[:12])
        # The table is closed on this path too: each test of the platform whose outcome no row names
        # is named, with the reader and the type, with no cap. The unit reads UNKNOWN for them unless
        # a failure of it can be read: that failure outranks them, and the unit reads FAIL naming them.
        if unnamed:
            said = f"{os.path.basename(__file__)}: a result this reader has no row for: " + "; ".join(dict.fromkeys(unnamed))
            if status == "FAIL" and [f for f in bad if not unreadable.get(named[f])]:
                note = said
            else:
                status, note = "UNKNOWN", said
        # Where this reader's own read of the leg contradicts the report's test list, the leg wins:
        # a test tests.tsv counts as passed whose JUnit case this reader reads as no pass (a
        # failure, an attempt that checked nothing, a flaky case, a pass that said it checked
        # nothing, or a shape no row names) is not counted as passed. It is a failure of the unit
        # that reads UNKNOWN, with that reading as its shape, and every reading published of the
        # test is UNKNOWN (`contradicted`): two reports of it disagree. A report written by another
        # revision of the platform checks can count such a test as passed.
        passed_here = [f"{t.get('binary')}::{t.get('test')}" for t in mine if t.get("verdict") == "PASS"]
        contradicted = [n for n in dict.fromkeys(passed_here)
                        if n in unreadable or kinds.get(n, set()) & {"failed", "unchecked", "flaky", SAID_NO_CHECK}]
        for n in contradicted:
            read = ", ".join(sorted(kinds.get(n, set()) - {"ok", "skipped"})) or "no pass"
            said = f"tests.tsv reads PASS, but this reader reads its JUnit case as {read}"
            unreadable[n] = "; ".join(dict.fromkeys(([unreadable[n]] if n in unreadable else []) + [said]))
            bad.append(n)
            named[n] = n
        # The unit's note keeps what it said before: the verdict line when that line counted a
        # failure (a fault was found beside the contradiction), and the tests no row names.
        if contradicted:
            told = (f"{os.path.basename(__file__)}: the platform report's test list counts as passed what its "
                    "JUnit report does not: " + "; ".join(f"{n}: {unreadable[n]}" for n in contradicted))
            kept = ([line] if status == "FAIL" else []) + ([note] if note else [])
            status, note = "UNKNOWN", "; ".join(kept + [told])
        if status == "UNKNOWN" and build_failure(p):
            note += "; " + build_failure(p)
        # The platform's clippy (the read-limit gate) beside its tests: a finding fails the
        # platform and is named among its failures; a clippy that could not be read makes a
        # passing platform UNKNOWN; a test fault stays FAIL either way.
        passed = len(mine) - len(bad)
        if cfound:
            bad += cfound
            named.update((f, f) for f in cfound)
            status = "FAIL"
        elif cstatus == "UNKNOWN":
            if status == "PASS":
                status = "UNKNOWN"
            note = "; ".join(n for n in (note, cnote) if n)
        res = result(p, unit, "runner", status, exit_code, secs, passed, len(bad),
                     int(ign.group(1)) if ign else 0, bad, times, note,
                     retries={f: retries[named[f]] for f in bad if retries.get(named[f])},
                     unreadable={f: unreadable[named[f]] for f in bad if unreadable.get(named[f])})
        if contradicted:
            res["contradicted"] = contradicted
        out.append(res)
    return out


def cmd_platforms(pc_dir, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    for r in platform_results(pc_dir, os.environ.get("SC_COMMIT", "")):
        json.dump(r, open(os.path.join(out_dir, f"{r['row']}.json"), "w", encoding="utf-8"))
        print(f"PLATFORM {r['row']} {r['status']}: {r['passed']} passed, {r['failed']} not passed {r['note']}")


def load_results(results_dir):
    out = []
    for dirpath, _, files in os.walk(results_dir):
        for f in files:
            if f.endswith(".json"):
                try:
                    out.append(json.load(open(os.path.join(dirpath, f), encoding="utf-8")))
                except ValueError:
                    pass
    return out


def expected_units(build_dir):
    """(row key, unit, who) the plan expects, and a note per row that cannot be planned."""
    exp, notes = [], {}
    meta = os.path.join(build_dir, "binaries-metadata.json")
    if os.path.exists(meta):
        bins = pi_shell_binaries(meta)
        for who in SET_WHO:
            for ident, _ in bins:
                exp.append((f"set-{who}", ident, who))
        if any(i == PI_SHELL for i, _ in bins):
            exp.append(("lib4", PI_SHELL, "runner"))
        for who in GV_WHO:
            exp += [(f"gv-set-{who}", ident, who) for ident, _ in bins]
            if any(i == PI_SHELL for i, _ in bins):
                exp.append((f"gv-lib4-{who}", PI_SHELL, who))
                exp.append((f"gv-orphan-{who}", "testkit::suites::orphan_jobs", who))
        # A list with binaries and none of this package is no empty plan: the archive is of a tree
        # whose crates have other names (`omp-shell` after upstream 19.4.8). Expecting no unit would
        # read as a row with nothing to do; name what the archive holds instead.
        if not bins:
            held = all_binary_ids(meta)
            for key in SET_ROWS:
                notes[key] = (f"the test archive holds no binary of package {PI_SHELL}"
                              + (f"; it holds {len(held)} binary(s): " + ", ".join(held[:8])
                                 + (", …" if len(held) > 8 else "") if held else " and no binary at all")
                              + ", so the set could not run")
    else:
        for key in SET_ROWS:
            notes[key] = "the build gave no binary list, so the set could not run"
    for who in SET_WHO:
        exp.append(("builtins", "pi-builtins", who))
    for who in SET_WHO:
        for p in range(1, WORKSPACE_PARTS + 1):
            exp.append(("workspace", f"part {p}/{WORKSPACE_PARTS}", who))
    for unit, _, _, _ in TS_SMALL:
        exp.append(("ts-small", unit, "runner"))
    for s in range(1, CODING_AGENT_SHARDS + 1):
        exp.append(("ts-ca", f"shard {s}/{CODING_AGENT_SHARDS}", "runner"))
    exp.append(("checkts", "check:ts", "runner"))
    for p in PLATFORMS:
        exp.append((p, PLATFORM_CRATES, "runner"))
    exp.append(("windows", WINDOWS_TS[0], "runner"))
    for c in CLIPPY_CRATES:
        exp.append(("clippy", c, "runner"))
    exp.append(("skipforms", "tree", "runner"))
    for who in GV_WHO:
        exp.append((f"gv-builtins-{who}", "pi-builtins", who))
    # The run-time half, which the summary job runs on the results before the summary (sc.py skip-lines).
    exp.append(("skipforms", "runtime", "runner"))
    for u in DOCS_UNITS:
        exp.append(("docs", u, "runner"))
    exp.append(("changelog", "changelogs", "runner"))
    # rustfmt_workspaces stops the plan, naming the list, when the tested commit has none.
    for m in rustfmt_workspaces():
        exp.append(("rustfmt", m, "runner"))
    exp.append(("membench", MEMBENCH_UNIT, "runner"))
    for u in BUILTINS_LINT_UNITS:
        exp.append(("builtins-lint", u, "runner"))
    exp.append(("bazel-lock", BAZEL_LOCK_UNIT, "runner"))
    exp.append(("subagent-memory", SUBAGENT_MEMORY_UNIT, "runner"))
    return exp, notes


def fmt_secs(s):
    s = float(s)
    return f"{s / 60:.1f} min" if s >= 90 else f"{s:.0f} s"


# The rows whose units are shards a test moves between (ts-ca: files by sorted index; workspace:
# nextest's count partitions), where a known-failure entry may name `*` for any unit, and the first-
# seen comparison reads a finding in any unit of the row. The Rust rows are here for the second
# reason only: one job's step and the cold control's find the same thing, and the control runs every
# fifth cut, so a finding compared in its own unit would read first seen at each cut that runs it.
# On the other rows a unit is a binary or a suite, and a test's name is unique only inside it.
ANY_UNIT_ROWS = ("ts-ca", "workspace") + RUST_ROW_KEYS


# An `absent: ` entry's line holds ABSENT_LINE, and its reason cites the runtime's source for the
# absence: a Go file and line, at a release of it.
ABSENT_LINE = "ABSENT: "
ABSENT_SOURCE = re.compile(r"[\w./-]+\.go:\d+")
ABSENT_RELEASE = re.compile(r"\brelease-\d{8}\.\d+\b")


def known_rows(path):
    """known-failures.txt's entries as lists of fields: five, or six for a `skips: ` or `absent: `
    entry. A list that is not there, or one reached through a link, stops sc.py by name
    (tested_list_lines): without it every known failure would read NEW and every `flaky: ` retry
    would be skipped. No path at all (None) names no list, and has no entry. An `absent: ` entry is
    refused unless its row is a gVisor row, its reason cites a source file and line and a release,
    its line holds ABSENT_LINE, and its unit is not `*`."""
    rows = []
    if path is None:
        return rows
    for line in tested_list_lines(path, "known-failure list"):
        if not line.strip() or line.startswith("#"):
            continue
        f = line.split("\t")
        if len(f) != (6 if len(f) > 4 and f[4].startswith(("skips: ", "absent: ")) else 5):
            sys.exit(f"known-failures.txt: not five tab-separated fields (six for `skips: ` and `absent: `): {line!r}")
        if f[2] == "*" and f[0] not in ANY_UNIT_ROWS:
            sys.exit(f"known-failures.txt: unit `*` only on the rows {', '.join(ANY_UNIT_ROWS)}: {line!r}")
        if f[4].startswith("absent: "):
            if runtime(f[0]) != "gvisor":
                sys.exit(f"known-failures.txt: an `absent: ` entry names a gVisor row (gv-*), never a host row: {line!r}")
            if not (ABSENT_SOURCE.search(f[4]) and ABSENT_RELEASE.search(f[4])):
                sys.exit("known-failures.txt: an `absent: ` reason cites the runtime's source for the absence, a file "
                         f"and line at a release (`<path>.go:<line> at release-<date>.<n>`): {line!r}")
            if ABSENT_LINE not in f[5]:
                sys.exit(f"known-failures.txt: an `absent: ` entry's line is the probe's whole line, which holds "
                         f"{ABSENT_LINE!r}: {line!r}")
            if f[2] == "*":
                sys.exit(f"known-failures.txt: an `absent: ` entry names its unit, never `*`: {line!r}")
        elif f[4].startswith("skips: ") and ABSENT_MARK in f[5]:
            sys.exit(f"known-failures.txt: a `skips: ` entry never reads an absence line ({ABSENT_MARK!r}); only an "
                     f"`absent: ` entry does: {line!r}")
        rows.append(f)
    return rows


def read_known(path):
    """known-failures.txt's failures: (row, user, unit, test) -> reason. A unit of `*` is any unit
    of the row (ANY_UNIT_ROWS only)."""
    return {tuple(f[:4]): f[4] for f in known_rows(path) if len(f) == 5}


def read_known_absent(path):
    """known-failures.txt's proven absences: (row, user, unit, test) -> [(the probe's whole line, the
    reason)]. A test with an `absent: ` entry is read by those entries alone, so one that also has a
    `skips: `, known-failure or `flaky: ` entry (its unit or `*`) is refused."""
    absent = {}
    for f in known_rows(path):
        if len(f) == 6 and f[4].startswith("absent: "):
            absent.setdefault(tuple(f[:4]), []).append((f[5], f[4][len("absent: "):]))
    skips, known = read_known_skips(path), read_known(path)
    both = sorted(k for k in absent if any(e in skips or e in known for e in (k, (k[0], k[1], "*", k[3]))))
    if both:
        sys.exit("known-failures.txt: a test with an `absent: ` entry has a `skips: `, known-failure or `flaky: ` entry too: "
                 + ", ".join("\t".join(k) for k in both))
    return absent


def quoted_line(line):
    """A line of a record or of a test's output, as the summary shows it: quoted, and cut where it is long."""
    return repr(line if len(line) <= 300 else line[:300] + "...")


def read_known_skips(path):
    """known-failures.txt's known self-skips: (row, user, unit, test) -> [(the skip line's start as
    a pattern, each `{...}` any text; the reason; the start as written)]."""
    skips = {}
    for f in known_rows(path):
        if len(f) == 6 and f[4].startswith("skips: "):
            skips.setdefault(tuple(f[:4]), []).append((literal_pattern(f[5]), f[4][len("skips: "):], f[5]))
    return skips


# A builtins-lint entry names a range of lines in a file, `<file>:<line>` or `<file>:<line>-<line>`,
# not one finding: the row's failures are places, and a place moves whenever a line is added above
# it. A fork place the range holds reads KNOWN with the entry's reason; the run still names it.
BUILTINS_LINT_RANGE = re.compile(r"^(\S+?):(\d+)(?:-(\d+))?$")
# A builtins-lint finding starts `<file>:<line>: ` (rustfmt) or `<file>:<line>:<column>: ` (clippy).
BUILTINS_LINT_PLACE = re.compile(r"^(\S+?):(\d+)[:\s]")


def lint_range(row, test):
    """A builtins-lint entry's range of lines, (the file, the first line, the last). None for any
    other row, and for an entry of that row that names one finding whole."""
    m = BUILTINS_LINT_RANGE.match(test) if row == "builtins-lint" else None
    return (m.group(1), int(m.group(2)), int(m.group(3) or m.group(2))) if m else None


def in_lint_range(rng, finding):
    """Whether a builtins-lint finding is at a place the range holds."""
    m = BUILTINS_LINT_PLACE.match(finding)
    return bool(m) and m.group(1) == rng[0] and rng[1] <= int(m.group(2)) <= rng[2]


def known_reason(known, row, who, unit, test):
    """The reason the known-failure list gives for a failure: its entry for the unit, else its entry
    for any unit of the row (`*`: a coding-agent shard is the files' sorted index mod 10, so a test
    moves to another shard when a file is added before it), else, on the builtins-lint row, the
    entry of this unit whose range of lines holds the finding's place. None when the list does not
    name it."""
    why = known.get((row, who, unit, test))
    if why is None:
        why = known.get((row, who, "*", test))
    if why is None and row == "builtins-lint":
        why = next((w for (r, u, n, t), w in sorted(known.items())
                    if (r, u, n) == (row, who, unit) and lint_range(r, t) and in_lint_range(lint_range(r, t), test)), None)
    return why


def known_skip(skips, row, who, unit, test, lines):
    """The reason the known-failure list gives for a test that skipped itself: each of its skip lines
    starts as one of the test's `skips: ` entries for this row and user (unit or `*`) says. None when
    a line matches none, no skip line was kept, or a line is an absence line: an absence is read by an
    `absent: ` entry and its run-time record alone (absent_reading), so a `skips: ` pattern that
    matched one (`{...}` reads any text) would pass a test that recorded nothing."""
    entries = skips.get((row, who, unit, test), []) + skips.get((row, who, "*", test), [])
    if not entries or not lines or any(ABSENT_MARK in line for line in lines):
        return None
    used = []
    for line in lines:
        why = next((w for p, w, _ in entries if p.match(line)), None)
        if why is None:
            return None
        if why not in used:
            used.append(why)
    return "; ".join(used)


def absent_reading(entries, test, r):
    """How test reads in result r against its `absent: ` entries: (None, the reasons) when its absence
    record (absent_lines) holds each entry's line and no other, it printed no skip line (skip_lines, and
    partial_lines: one a partial-skip entry approves too), and it did not fail; else (why it fails, None).
    A test that failed fails by its entries too, so no other entry can read it as known."""
    if test in r["failures"]:
        return "it failed, and no entry reads a failure of a test with an `absent:` entry as known", None
    if test not in {n for n, _ in r["tests"]}:
        return "it is no longer in its unit; remove the entry", None
    recorded = r.get("absent_lines", {}).get(test, [])
    if not recorded:
        return ("it recorded no absence, so the capability is here or the test no longer probes for it; "
                "remove the entry if it is here"), None
    want = {line: why for line, why in entries}
    other = [line for line in recorded if line not in want]
    if other:
        return f"its record holds a line its `absent:` entry does not name: {quoted_line(other[0])}", None
    printed = r.get("skip_lines", {}).get(test, []) + r.get("partial_lines", {}).get(test, [])
    if printed:
        return f"it printed a line its `absent:` entry does not name: {quoted_line(printed[0])}", None
    missing = [line for line in want if line not in recorded]
    if missing:
        return f"its record does not hold the line its `absent:` entry names: {quoted_line(missing[0])}", None
    return None, "; ".join(dict.fromkeys(want[line] for line in recorded))


def rust_literals(text):
    """The string literals of Rust source (plain, byte and raw), comments and chars left out:
    [(offset, text)]."""
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if text.startswith("//", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif text.startswith("/*", i):
            depth, i = 1, i + 2
            while i < n and depth:
                if text.startswith("/*", i):
                    depth, i = depth + 1, i + 2
                elif text.startswith("*/", i):
                    depth, i = depth - 1, i + 2
                else:
                    i += 1
        elif re.match(r'b?r#*"', text[i:i + 66]) and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")):
            m = re.match(r'(b?r)(#*)"', text[i:])
            close = '"' + m.group(2)
            start = i + len(m.group(0))
            j = text.find(close, start)
            j = n if j < 0 else j
            out.append((i, text[start:j]))
            i = j + len(close)
        elif c == '"' or (c == "b" and text.startswith('b"', i) and (i == 0 or not text[i - 1].isalnum())):
            start = i + (2 if c == "b" else 1)
            j = start
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append((i, text[start:j]))
            i = j + 1
        elif c == "'":
            m = re.match(r"'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'\n])'", text[i:])
            i += len(m.group(0)) if m else 1
        else:
            i += 1
    return out


# A format argument as `x`, and as a value that itself holds ": ", blanks and a comma, as a case name
# built with format! does at run time (pi-iso cow.rs: `{case}: skipped, ...`, case `{place}: ...`).
ARG_SAMPLES = ("x", "x: y, z")


def literal_sample(lit, arg="x"):
    """What a format literal prints, roughly: line continuations joined, each `{...}` argument as `arg`."""
    s = re.sub(r"\\\n\s*", "", lit).replace("\\n", "\n").replace("\\t", "\t").replace('\\"', '"')
    s = s.replace("{{", "\0").replace("}}", "\1")
    s = re.sub(r"\{[^{}]*\}", lambda _: arg, s)
    return s.replace("\0", "{").replace("\1", "}")


PRINT_CALL = re.compile(r"\b(?:e?print(?:ln)?|writeln|write)!\s*\(")


def printed(text, off):
    """Whether the literal at `off` is an argument of a print macro: eprintln!, println!, eprint!,
    print!, or write!/writeln! to std::io::stderr() or stdout() (pi-shell's say_not_run)."""
    window = text[max(0, off - 400):off]
    for m in reversed(list(PRINT_CALL.finditer(window))):
        inner = window[m.end():]
        if inner.count("(") >= inner.count(")"):
            return not m.group(0).startswith("write") or "stderr()" in inner or "stdout()" in inner
    return False


def read_not_markers(path):
    """skip-forms-not-markers.txt: [path, start of the printed text with arguments as x, reason]. A
    list that is not there, or one reached through a link, stops sc.py by name (tested_list_lines):
    without it every print the list sanctions would read as an unread skip."""
    out = []
    for line in tested_list_lines(path, "skip-forms exception list"):
        if line.strip() and not line.startswith("#"):
            f = line.split("\t")
            if len(f) != 3:
                sys.exit(f"{path}: not three tab-separated fields: {line!r}")
            out.append(f)
    return out


def skip_forms(tree, exceptions_path, partial_path=None):
    """Every literal under <tree>/crates that says skip, not run, gave up or checked nothing must be
    read by SKIP_MARKER, with its arguments as each of ARG_SAMPLES, or be named in the exceptions file
    (`<path>\\t<start of the literal, arguments as x>\\t<reason>`) as not a skip marker. A literal of
    the partial-skip list (by default <tree>'s own, the scanned commit's) must still be printed
    somewhere. Returns (unread literals, exceptions and partial-skip entries that match nothing, the
    number of .rs files read)."""
    exc = [[e[0], e[1], False] for e in read_not_markers(exceptions_path)]
    partial = [(e[0], e[1]) for e in read_partial_skips(os.path.join(tree, PARTIAL_SKIPS) if partial_path is None else partial_path)]
    partial_lits = {lit for _, lit in partial}
    printed_lits = set()
    unread, files_read = [], 0
    for dp, dirs, files in os.walk(os.path.join(tree, "crates")):
        dirs[:] = sorted(d for d in dirs if d != "target")
        for f in sorted(files):
            if not f.endswith(".rs"):
                continue
            files_read += 1
            p = os.path.join(dp, f)
            rel = os.path.relpath(p, tree)
            text = open(p, encoding="utf-8", errors="replace").read()
            for off, lit in rust_literals(text):
                if lit in partial_lits and printed(text, off):
                    printed_lits.add(lit)
                samples = [literal_sample(lit, a) for a in ARG_SAMPLES]
                bad = [s for s in samples if SKIP_WORD.search(s) and not SKIP_MARKER.search(s)]
                if not bad or not printed(text, off):
                    continue
                hit = [e for e in exc if e[0] == rel and samples[0].startswith(e[1])]
                for e in hit:
                    e[2] = True
                if not hit:
                    unread.append(f"{rel}:{text.count(chr(10), 0, off) + 1}: {bad[0][:160]!r}")
    stale = [f"{e[0]}: {e[1]!r}" for e in exc if not e[2]]
    stale += [f"partial-skips.txt, {test}: {lit!r}" for test, lit in partial if lit not in printed_lits]
    return unread, stale, files_read


def cmd_skip_forms(tree, exceptions_path):
    unread, stale, files_read = skip_forms(tree, exceptions_path)
    fails = [f"a skip print the summary does not read: {u}" for u in unread]
    fails += [f"an entry that names no printed literal of the tree any more: {s}" for s in stale]
    if fails:
        status, note = "FAIL", ""
    elif not files_read:
        status, note = "UNKNOWN", f"no .rs file under {tree}/crates: nothing was scanned"
    else:
        status, note = "PASS", f"every skip print of the {files_read} .rs files is read or named as not a marker"
    return result("skipforms", "tree", "runner", status, 0, 0, int(status == "PASS"), len(fails), failures=fails, note=note)


def report_claim(report):
    """What REPORT, a JUnit report named for the log beside it, says of that log's run: "cases" when
    it holds the run's cases (the log is then the program's own output), "unreadable" when it is a
    regular file this scan cannot read (the log is then read by nobody, so passing_outputs names
    it), or None. None is a report with no case at all (a template, a report of a run that wrote
    nothing), which says nothing about any run, and anything that is not a regular file (a
    directory, a link to nothing), which the walk's report branch never sees: the log is then the
    only record there is and is read."""
    if not os.path.isfile(report):
        return None
    try:
        return "cases" if any(True for _ in junit_cases(report)) else None
    except (OSError, ET.ParseError, ValueError):
        return "unreadable"


def claims_log(report):
    """Does REPORT speak for the log beside it, so that the log is not read as a report (report_claim)?"""
    return report_claim(report) is not None


def passing_outputs(results_dir, unreadable, gone=frozenset()):
    """(report, test, output) of each test that passed in a results directory: the passing cases of
    each JUnit report (nextest, bun) and the `ok` events of each libtest log (the pi-shell set).
    Nothing read here is a list the tested commit is judged by, so nothing here stops sc.py: a
    report that does not parse, one that cannot be read, a line of a libtest log that a write
    stopped mid-line (cut_short), and an event whose `stdout` is present and is not a JSON string
    (`null` included), are each named in `unreadable` (the file, and the line where one line is
    what could not be read) and left out,
    so the unit reads UNKNOWN by name rather than passing on what was read, or raising and taking
    the other rows' verdicts with it."""
    for dp, dirs, files in os.walk(results_dir):
        dirs.sort()
        for f in sorted(files):
            # A report or log in GONE (disqualified_reports: an attempt that ran nothing or did not run) is
            # never opened: nothing in it is evidence, and one that does not parse is no fault of this run.
            if os.path.normpath(os.path.join(dp, f)) in gone:
                continue
            p = os.path.join(dp, f)
            rel = os.path.relpath(p, results_dir)
            if f.endswith(".junit.xml") or RETRY_XML.search(f):
                try:
                    cases = list(junit_cases(p))
                except ET.ParseError:
                    unreadable.append(rel)
                    continue
                except ValueError as e:
                    # A case whose `time` is no number (junit_cases converts it): named, so the unit
                    # reads UNKNOWN by this file, not the whole scan lost to a traceback.
                    unreadable.append(f"{rel} ({e})")
                    continue
                except OSError as e:
                    unreadable.append(f"{rel} ({e.strerror})")
                    continue
                for name, kind, _, out, _ in cases:
                    if kind == "ok":
                        yield p, name, out
            elif f.endswith(".log"):
                stem = f[:-len(".log")]
                reports = [stem + ".junit.xml"] + ([stem + ".xml"] if RETRY_XML.search(stem + ".xml") else [])
                claims = {rep: report_claim(os.path.join(dp, rep)) for rep in reports}
                if "unreadable" in claims.values():
                    # The report that would speak for this log cannot be read, so nobody read the
                    # run: the log is named with it, never passed over unread.
                    bad = next(rep for rep, c in claims.items() if c == "unreadable")
                    unreadable.append(f"{rel} (left to {bad}, which could not be read)")
                    continue
                if "cases" in claims.values():
                    # A runner that wrote a JUnit report beside its log (bun's shards, nextest, and
                    # each of their retries) is read by that report; the log is the program's own
                    # output, where a line of JSON is a test's `console.log`, not a record of this
                    # run. A report holding no case of its own, or one that is no regular file,
                    # speaks for no run, so the log beside it is still read (report_claim).
                    continue
                try:
                    with open(p, encoding="utf-8", errors="replace") as fh:
                        lines = fh.read().splitlines(keepends=True)
                        # What came after the run's own suite end is no event of that run
                        # (libtest_record), so it is named, never read as a passing test.
                        after = dict(libtest_record(lines)[2])
                        for n, line in enumerate(lines, 1):
                            # A line that offers this run's report JSON and does not parse whole
                            # (cut_short) is named, rather than the unit read without it. A line
                            # that starts no object, and a whole JSON line that is no event (a ts
                            # test's own records), are the program's own output: read by nobody.
                            if cut_short(line):
                                unreadable.append(f"{rel}:{n} (a report line that does not parse)")
                                continue
                            if n in after:
                                unreadable.append(f"{rel}:{n} (an event after the run's own suite end: "
                                                  f"{after[n]})")
                                continue
                            ev = libtest_event(line)
                            if ev is not None:
                                if ev.get("type") == "test" and ev.get("event") == "ok":
                                    out = ev["stdout"] if "stdout" in ev else ""
                                    if isinstance(out, str) and LOGFILE_RECOVERED in out:
                                        # The runner recovered this result from libtest's --logfile
                                        # because the event on stdout was cut: what the test
                                        # printed, a skip line included, is not in the record.
                                        unreadable.append(f"{rel}:{n} (the result comes from --logfile, "
                                                          "so the test's own output was not read)")
                                        continue
                                    if not isinstance(out, str):
                                        # `false`, `0`, `[]`, `{}` and `null` are output this scan
                                        # cannot read, not output it read as empty; only `stdout`
                                        # absent is a test that printed nothing.
                                        unreadable.append(f"{rel}:{n} (`stdout` is {type(out).__name__}, not text)")
                                        continue
                                    yield p, ev.get("name", "?"), out
                except OSError as e:
                    unreadable.append(f"{rel} ({e.strerror})")


def skip_lines(results_dir, exceptions_path):
    """The run-time half of skip-forms: each line a passing test printed that SKIP_WORD selects must be
    read by SKIP_MARKER or match an entry of the exceptions file (its text from the line's start,
    each `x` any text). The exceptions file is the tested commit's list, so a read of it that fails
    stops sc.py by name (read_not_markers); this run's own reports are not, so one of them that
    cannot be read is named in the third value and leaves the unit UNKNOWN. Returns ({unread line:
    [report and test, ...]}, tests read, reports that could not be read)."""
    pats = [re.compile(r"[ \t]*" + ".*?".join(re.escape(p) for p in e[1].split("x")))
            for e in read_not_markers(exceptions_path)]
    unread, tests, unreadable = {}, 0, []
    # No evidence from an attempt that ran nothing or did not run (nextest_ran_nothing's unread_reports): its
    # reports are not opened.
    gone = disqualified_reports(results_dir)
    for p, name, out in passing_outputs(results_dir, unreadable, gone):
        tests += 1
        for line in out.splitlines():
            if SKIP_WORD.search(line) and not SKIP_MARKER.search(line) and not any(r.match(line) for r in pats):
                unread.setdefault(line.strip()[:200], []).append(f"{os.path.relpath(p, results_dir)} {name}")
    return unread, tests, unreadable


def cmd_skip_lines(results_dir, exceptions_path):
    unread, tests, unreadable = skip_lines(results_dir, exceptions_path)
    fails = [f"a skip line the summary does not read: {line!r}, printed {len(w)} time(s), first by {w[0]}"
             for line, w in sorted(unread.items())]
    if fails:
        status, note = "FAIL", ""
    elif unreadable:
        status, note = "UNKNOWN", f"{len(unreadable)} report(s) could not be read: " + ", ".join(unreadable[:5])
    elif not tests:
        status, note = "UNKNOWN", f"no passing test's output under {results_dir}: nothing was read"
    else:
        status, note = "PASS", f"every skip line of {tests} passing tests is read or named as not a marker"
    return result("skipforms", "runtime", "runner", status, 0, 0, int(status == "PASS"), len(fails), failures=fails, note=note)


def flaky_failed(result_path, known_path):
    """The failed tests of one result that the known-failure list names `flaky: ` for its row,
    user and unit (or `*`): the job runs the whole unit again, at most twice, while one is left."""
    r = json.load(open(result_path, encoding="utf-8"))
    known = read_known(known_path)
    return [f for f in r["failures"]
            if (known_reason(known, r["row"], r["who"], r["unit"], f) or "").startswith("flaky: ")]


def record_retry(result_path, test, report, shape, scope="whole-unit", runner="nextest", absent_dir=None):
    """Reads one retry and adds to the result's `retries` for `test`: the outcome, how many of the
    unit's tests the retry ran, `shape` (the script's words for how it ran) and `scope`. REPORT is a
    libtest log or a JUnit report (nextest, bun). The outcome is `pass`, `partial`, `skip` (it passed
    after a skip marker, recorded an absence, or was skipped), `fail` (it failed, is not in the
    report, is in it more than once with results that agree, or its absence records cannot be read:
    ABSENT_DIR, the retry's own directory, which gvisor-run.sh makes new for each retry), `unread`
    (the retry cannot be read whole, below), or `unknown` (its outcome names a type no row of the
    shared table names, so what the retry did is not known: the record carries the type and the
    result reads UNKNOWN naming it).
    With scope `whole-unit`, the retry is the unit's command again (the same binary or filter,
    threads and user), and a pass in it that did not run every test the unit ran is `partial`: a
    test alone or at another size is not the same race. With scope `own-process`, the runner gives
    each test a process of its own (nextest), so its retry alone is that same process again, as in
    nextest's own retries; a pass then counts however many tests ran. A libtest retry is read as
    parse_libtest reads a first attempt (libtest_record): a log with no suite end, suite counts that
    disagree with its events, a `not_run` that is not the integer 0, an event after the end, or a
    NOT-RUN line of the test itself, and in either kind of report two results for the test that
    disagree, make the retry `unread` and the unit UNKNOWN by name; the entry's `unread` says why.
    The unit's tests are those its reading holds, with those of an attempt that ran nothing
    (`tests_unread`).
    The result's lists are read before REPORT is opened. A retry that ran nothing or did not run (REPORT
    in `unread_reports`, nextest_ran_nothing) is `unread`, 0 tests: no pass, skip or count is read from
    it. Its report is opened only when it is that attempt's own, for the failures it lists; one in
    `stale_reports` (the attempt did not run, so nothing at that path is its own) is never opened. A
    report with a value junit_cases cannot read (a case `time` that is no number) makes the retry
    `unread` too, the entry's `unread` naming the report, and the unit UNKNOWN: it never ends the reader.
    Every other test the retry's record shows failed is kept: the entry's `also_failed` names them, and
    one that did not fail in the first attempt joins the unit's `failures`, with `retry_only` saying
    which retry it failed in. The summary then reads it as it reads the same failure in a first
    attempt: a NEW one fails the unit, and in a unit that could not be read the summary's first line
    names it. Returns the outcome."""
    if scope not in ("whole-unit", "own-process"):
        sys.exit(f"retried: scope {scope!r} is neither whole-unit nor own-process")
    if runner not in ("nextest", "other"):
        sys.exit(f"retried: runner {runner!r} is neither nextest nor other")
    outcome, ran, unnamed, unreadable = "fail", set(), "", []
    after_end, not_run, recovered, incomplete, self_skip, counts = [], None, False, None, [], None
    # Each result the retry holds for TEST, in order: two that disagree make the test UNKNOWN, and a
    # later `ok` never erases a failure of the same attempt.
    results = []
    r = json.load(open(result_path, encoding="utf-8"))
    rel = os.path.relpath(report, os.path.dirname(os.path.abspath(result_path)))
    stale = rel in r.get("stale_reports", [])
    listed = stale or rel in r.get("unread_reports", [])
    # The other tests the retry's record shows failed, in order: each is kept (also_failed).
    others = []
    if stale:
        pass
    elif report.endswith(".xml"):
        try:
            cases = list(junit_cases(report, runner == "nextest"))
        except (OSError, ET.ParseError):
            cases, results = [], ["fail"]
        except ValueError as e:
            cases, incomplete = [], f"its report {os.path.basename(report)} could not be read ({e})"
        for name, kind, _, out, extra in cases:
            if kind != "skipped":
                ran.add(name)
            # Every case of the retry report, not the selected test alone: the retry ran the
            # whole unit, so a shape no row of the table names anywhere in it is a result of
            # this unit that the reader cannot read, whatever the selected test did. Reading
            # only the selected test let a retry record a pass, and the unit a KNOWN failure,
            # beside a case the same reader reads UNKNOWN.
            unreadable += [f"{name}: {p}" for p in extra[4]]
            # A flaky case failed first, as parse_junit counts it among a first attempt's failures.
            # A case of a shape no row of the table names is the table's (unreadable), no failure read here.
            if kind in ("failed", "flaky") and not extra[4] and name != test and name not in others:
                others.append(name)
            if name == test:
                # A retry whose test checked nothing (its panic said so) is a skip, as a retry
                # that passed after printing the marker is: the one rule for every retry. A
                # retry carrying a type no row of the table names is read by neither rule: the
                # reader cannot say what it did, so it is `unknown` and names the type.
                unnamed = "; ".join(extra[4])
                results.append("unknown" if unnamed else "fail" if kind == "failed"
                               else "skip" if kind in ("skipped", "unchecked") else passed_attempt(out))
    else:
        try:
            lines = open(report, encoding="utf-8", errors="replace").read().splitlines()
        except OSError as e:
            lines, incomplete = [], f"its log could not be read ({e.strerror})"
        # The retry is read as parse_libtest reads a first attempt (libtest_record): only the
        # run's own events before its end count, and an event after that end says nothing about
        # a test.
        record, end, after = libtest_record(lines)
        after_end = [what for _, what in after]
        if end is None and incomplete is None:
            incomplete = "its record has no suite end, so the binary did not finish the run"
        elif end is not None:
            not_run = not_run_said(end)
            # The suite's own counts against the events read, as parse_libtest checks a first
            # attempt: a result written into the run by something else shows as a count too many.
            got = (sum(ev.get("event") == "ok" for ev in record), sum(ev.get("event") == "failed" for ev in record))
            if (end.get("passed"), end.get("failed")) != got:
                counts = (f"its suite says passed={end.get('passed')} failed={end.get('failed')}, "
                          f"the events {got[0]} and {got[1]}")
        for ev in record:
            if ev.get("event") not in ("ok", "failed"):
                continue
            ran.add(ev.get("name"))
            if ev["event"] == "failed" and ev.get("name") != test and ev.get("name") not in others:
                others.append(ev.get("name"))
            if ev.get("name") == test:
                out = ev.get("stdout")
                if isinstance(out, str) and LOGFILE_RECOVERED in out:
                    # The runner recovered this result from libtest's --logfile, which holds the
                    # verdict and no test output. The retry's own output for this test was never
                    # read, so nothing here can show it passed, or passed after a skip marker.
                    results.append("fail")
                    recovered = True
                else:
                    results.append("fail" if ev["event"] == "failed" else passed_attempt(out))
        # A test that wrote "NOT-RUN <its name>: ..." to stderr skipped itself (parse_libtest reads
        # it the same way). The retry then gives no evidence for it: its pass checked nothing, the
        # failure stays a failure, and the unit is UNKNOWN with the line named.
        self_skip = [said for nr, said in not_run_names("\n".join(lines))
                     if test == nr or test.endswith("::" + nr)]
    if len(results) == 1:
        outcome = results[0]
    elif len(results) > 1:
        # Two results under one name (two files' cases of the same class and name, or one test's
        # event twice) cannot say which of them is the test that failed: no pass is read from them.
        outcome = "fail"
    disagree = len(set(results)) > 1
    unit = {n for n, _ in r["tests"]} | set(r["failures"]) | set(r.get("tests_unread", []))
    of = len(unit)
    n = len(ran & unit)
    if listed:
        outcome, n = "unread", 0
    if outcome == "pass" and n < of and scope == "whole-unit":
        outcome = "partial"
    why = []
    if incomplete:
        why.append(incomplete)
    if counts:
        why.append(counts)
    if not_run:
        why.append(f"its record says {not_run}: that many test(s) never ran")
    if self_skip:
        why.append(f"the test skipped itself ({self_skip[0]}), so the retry checked nothing")
    if after_end:
        why.append(f"{len(after_end)} event(s) after the retry's own end: " + ", ".join(after_end[:5]))
    if recovered:
        why.append("the result for this test comes from libtest's --logfile, so the retry's own "
                   "output was not read")
    if len(results) > 1:
        why.append(f"the report holds {len(results)} results named {test} ({', '.join(results)}), so none "
                   "of them is read as its retry")
    unknown = incomplete or counts or not_run or after_end or self_skip or disagree
    if unknown:
        # A retry that did not finish its run, whose counts disagree with its events, that reported
        # tests it never ran, holds events it did not write, whose test skipped itself, or that
        # holds two results for the test that disagree, tested this unit no better than the
        # attempt before it. It reports `unread`, never a pass, a failure or a skip: the unit is
        # UNKNOWN by that reason, as a first attempt with the same record is, and no retry of it
        # makes a failure known.
        outcome = "unread"
    # The retry's own absence records: a test that recorded one in it left out what needs the
    # capability, so it is no pass; records that cannot be read leave the retry unread, so it is none either.
    absent, absent_why = absent_records(absent_dir, r["row"], ran)
    entry = {"outcome": outcome, "ran": n, "of": of, "shape": shape, "scope": scope}
    if why:
        entry["unread"] = "; ".join(why)
    if not unknown:
        if absent_why:
            entry["outcome"] = outcome = "fail"
            entry["absent_unread"] = absent_why
        elif test in (absent or {}) and outcome in ("pass", "partial"):
            entry["outcome"] = outcome = "skip"
    if unnamed:
        # The closed table on the retry path: the reader has no row for what this retry did, so the
        # record keeps the type. Nothing here can turn into a pass: an unknown retry takes no
        # failure off the list.
        entry["unnamed"] = unnamed
    if unreadable:
        # Each test of the retry whose shape has no row keeps it on the unit's result, so that the
        # reading published for that test is no KNOWN here either, whatever a later retry of it does.
        for case in unreadable:
            name, _, problem = case.partition(": ")
            was = r.setdefault("unreadable", {}).get(name, "")
            r["unreadable"][name] = "; ".join(dict.fromkeys(([was] if was else []) + [problem]))
        # The unit names this file, each case of the retry the reader has no row for, and its type
        # (the selected test's own shape among them), with no cap. It reads UNKNOWN unless a failure
        # of it can still be read: a failure whose test has no such shape outranks them, and the
        # unit stays FAIL with it.
        said = (f"{os.path.basename(__file__)}: a retry this reader has no row for: "
                + "; ".join(dict.fromkeys(unreadable)))
        if not [f for f in r["failures"] if f not in r["unreadable"]]:
            r["status"] = "UNKNOWN"
        r["note"] = f"{r['note']}; {said}" if r.get("note") else said
    if others:
        entry["also_failed"] = others
    tries = r.setdefault("retries", {}).setdefault(test, [])
    tries.append(entry)
    # A test that failed in this retry and not in the first attempt is a failure of the unit, as the
    # same failure in the first attempt is: it joins `failures` (each reader of the result then sees
    # it), and `retry_only` says where it failed, for its line in the summary. One that the first
    # attempt failed already has its own line and, when listed flaky, its own retries.
    first = set(r["failures"]) - set(r.get("retry_only", {}))
    where = (f"retry {len(tries)} of `{test}` ("
             + ("in its own process again" if scope == "own-process" else "a rerun of the unit")
             + f": {n} of {of} tests, {shape})")
    for name in others:
        if name in first:
            continue
        r.setdefault("retry_only", {}).setdefault(name, []).append(where)
        if name not in r["failures"]:
            r["failures"].append(name)
    if unknown:
        r["status"] = "UNKNOWN"
        r["note"] = "; ".join(([r["note"]] if r.get("note") else [])
                              + [f"retry of {test}: " + "; ".join(why)])
    json.dump(r, open(result_path, "w", encoding="utf-8"))
    return outcome


# The summary's comparison with the previous cut ("First seen at this cut"). A failure's words hold
# parts that move when other lines of the tree move (a line number, a column): each (rows, pattern,
# replacement) here takes one out in those rows, so that finding_key names the same finding at two
# cuts, and keeps what tells one finding from another (its file, lint and message; the source line
# where the row prints it, as builtins-lint does; a panic's assertion). A row this does not name
# keeps its words whole, so a finding there that only moved reads first seen, never standing. What it
# cannot tell apart: a finding fixed at one place and made again, with the same words, at another
# place of the same file in the same cut reads as one that moved. The clippy and docs rows print no
# source line, so there the same words are a file, a lint (or a link) and a message.
FINDING_MOVES = (
    # A lint place, `path:line[:col]: ...` (cargo clippy, rustdoc, rustfmt): its line and column.
    (("clippy", "builtins-lint", "docs", "rustfmt"), re.compile(r"^([^\s:]+):\d+(?::\d+)?(?=: )"), r"\1"),
    # The clippy row's count of a finding beyond its baseline, ` (3 here, 1 in the baseline)`: the
    # comparison counts the places itself.
    (("clippy",), re.compile(r" \(\d+ here, \d+ in the baseline\)$"), ""),
    # A skip print of the tree, `...: path:line: 'text'`: its line; a skip line a test printed: how
    # often, and which test printed it first.
    (("skipforms",), re.compile(r"^(a skip print the summary does not read: [^\s:]+):\d+(?=: )"), r"\1"),
    (("skipforms",), re.compile(r", printed \d+ time\(s\), first by .*$"), ""),
    # A memory bench target that missed: its name, without its measured numbers; the bench's exit
    # and its panic (`exit 101: thread 'main' panicked at path:line:col: <assertion>`): the panic's
    # line and column, its assertion kept whole.
    (("membench",), re.compile(r"^([^:]+): .*\(target\b.*$"), r"\1"),
    (("membench",), re.compile(r"^(exit [^\s:]+: .*? panicked at [^\s:]+):\d+:\d+(?=:)"), r"\1"),
    # A command's exit, `unit: exit N: <its last lines>` (check:ts): each error's place in its last
    # lines (`(line,col)`, `:line:col`), so the same errors elsewhere are standing and another is not.
    (("checkts",), re.compile(r"^(.*?: exit [^\s:]+: )(.*)$"), lambda m: m[1] + re.sub(r"\(\d+,\d+\)|:\d+:\d+", "(#)", m[2])),
    # A platform test that did not pass: the verdict the platform checks add to it (` (TIMEOUT)`).
    (PLATFORMS, re.compile(r" \([A-Z_]+\)$"), ""),
    # A Rust row's finding (`<title>: <message>`, the annotation its job's script wrote): the sample
    # of what it found that the message ends with (the first line of many, the line a test printed,
    # the tests a filter took out, the names libtest-bound stopped), each place's line and column,
    # and every count. What is left is the title, the target, the test and the complaint, so that a
    # target that fails to build is one finding at every cut, and one more test of it is not another.
    # Each rule is applied at every place of the words, not only the first.
    (RUST_ROW_KEYS, re.compile(r", the first: .*$"), ""),
    (RUST_ROW_KEYS, re.compile(r"(so it checked nothing): .*$"), r"\1"),
    (RUST_ROW_KEYS, re.compile(r"(, not exactly that one of \S+): .*$"), r"\1"),
    (RUST_ROW_KEYS, re.compile(r"(; libtest-bound\.py stopped it and failed these[^:]*): .*$"), r"\1"),
    (RUST_ROW_KEYS, re.compile(r"(reported )\[[^\]]*\]"), r"\1[the tests it reported]"),
    (RUST_ROW_KEYS, re.compile(r"([^\s:]+\.(?:rs|ts|toml|tsv|txt|log|json|awk|sh)):\d+(?::\d+)?"), r"\1"),
    # A count stands alone and is no exit code: a digit joined to a word by `-` or `_` is part of a
    # name, and an invocation's name (`own-0`, `own-1`, `sticky-root-2`, `ignored-opt-3`) tells one
    # test's own run from another's where the message names the invocation and not the test; a
    # number after `exited ` is a command's exit code, and Bazel's 8 (interrupted) and 36 (a local
    # environment it cannot trust) are different faults.
    (RUST_ROW_KEYS, re.compile(r"(?<!exited )(?<![\w-])\d+(?![\w-])"), "#"),
)
# A CHANGELOG the check would rewrite, `path: 0 promoted item(s), ..., 28 collapsed release(s); from
# line N: <its first changed lines>` (parse_changelog): one finding per kind of rewrite, counted.
CHANGELOG_KINDS = re.compile(r"^([^\s:]+): ([^;]*)(?:; .*)?$")
# check:ts's one failure, `check:ts: exit N: <its last lines, joined by ` / `>` (parse_plain): one
# finding per type error of those lines, `path: error TSnnnn: <message>`, so that another error
# among them is first seen. The line and column are left out, as FINDING_MOVES leaves them out of
# the whole failure. What it cannot see: an error above the last lines parse_plain keeps.
CHECKTS_ERROR = re.compile(r"(\S+)\(\d+,\d+\): (error TS\d+: .*?)(?= / |$)")
# How many of the failures of a unit with no result at the previous cut its first_seen entry names
# (and each that names a planted run's plant).
FIRST_SEEN_NAMED = 10


def finding_key(row, failure):
    """A failure's identity across cuts: its words without what FINDING_MOVES says moves in its row,
    taken out at every place of the words (each rule of the rows before the Rust ones can match only
    once: it is anchored to the start or the end of the failure)."""
    for rows, pattern, repl in FINDING_MOVES:
        if row in rows:
            failure = pattern.sub(repl, failure)
    return failure


def finding_keys(row, failure):
    """The findings one failure names, {key: how many}: a CHANGELOG the check would rewrite is one
    finding per kind of rewrite it needs, `path: <kind>`, as many as the check counts (so one more
    empty heading in a file that had one is first seen); check:ts's one failure is one finding per
    type error of the lines it holds, so that another error among them is first seen; any other
    failure is one, finding_key."""
    m = CHANGELOG_KINDS.match(failure) if row == "changelog" else None
    kinds = {f"{m[1]}: {k.strip()}": int(n) for n, k in re.findall(r"(\d+) ([^,]+)", m[2]) if n != "0"} if m else {}
    if not kinds and row == "checkts":
        for path, said in CHECKTS_ERROR.findall(failure):
            kinds[f"{path}: {said}"] = kinds.get(f"{path}: {said}", 0) + 1
    return kinds or {finding_key(row, failure): 1}


def compared_unit(row, unit):
    """The unit a failure is compared in: its own, or `*`, any unit of its row, in ANY_UNIT_ROWS (a
    coding-agent test moves to another shard when a file is added before it)."""
    return "*" if row in ANY_UNIT_ROWS else unit


def read_base(path):
    """The merge base's report for the BASE_COMPARED rows: PATH, the directory sc.py base-report
    fills (that run's results.json; about.json naming the run, or why none could be read). Returns
    (index, against, why). index is {(row, unit, test)} of the failures it holds, and against names
    the report. index is None, and why says why, when there is nothing to compare with: no report
    named, one the fetch step could not get, a results.json that is missing, does not parse or is no
    list of unit results, and one that holds no result. A failure of a compared row that the
    known-failure list does not name then reads UNKNOWN, never PASS and never known."""
    if not path:
        return None, "nothing", "no base report was given to the summary (SC_BASE is not set)"
    about, about_path = {}, os.path.join(path, "about.json")
    if os.path.exists(about_path):
        try:
            about = json.load(open(about_path, encoding="utf-8"))
            if not isinstance(about, dict):
                raise ValueError("it is no JSON object")
        except (OSError, ValueError) as e:
            return None, path, f"{about_path}, which names the base report, does not parse ({e})"
    against = about.get("from") or path
    if about.get("why"):
        return None, against, about["why"]
    results_path = os.path.join(path, "results.json")
    try:
        base = json.load(open(results_path, encoding="utf-8"))
    except FileNotFoundError:
        return None, against, (f"its results.json is not there ({results_path})"
                               + ("" if about else "; no about.json says why"))
    except (OSError, ValueError) as e:
        return None, against, f"its results.json does not parse ({type(e).__name__}: {e})"[:400]
    if not isinstance(base, list):
        return None, against, f"its results.json is a JSON {type(base).__name__}, not a list of unit results"
    if not base:
        return None, against, "its results.json holds no unit result, so there is nothing to compare with"
    index = set()
    for r in base:
        if isinstance(r, dict) and isinstance(r.get("failures"), list):
            for f in r["failures"]:
                index.add((r.get("row"), r.get("unit"), f))
    return index, against, None


def read_previous(path):
    """The previous cut's report for "First seen at this cut": PATH, the directory sc.py
    previous-report fills (that run's sc-report: results.json and verdict.json; about.json naming the
    run, or why none could be read). Returns (index, rows, against, why). index is {(row, who,
    compared unit): ({finding key: places}, {test that passed}, {unit status})}, and rows the row
    verdicts of its verdict.json (None when it has none to read); against names the report. A test
    that skipped itself did not pass. A unit two jobs reported (which its summary read UNKNOWN)
    counts each finding at the fewest places either report names, as UNKNOWN, so that a double count
    never makes a new place of a finding read standing. index is None, and why says why, when there is
    nothing to compare with: no report named, one the fetch step could not get, a results.json that is
    missing, does not parse or is no list of unit results, and one that holds no result, since against
    nothing every failure would read first seen."""
    if not path:
        return None, None, "nothing", "no previous report was given to the summary (SC_PREVIOUS is not set)"
    about = {}
    about_path = os.path.join(path, "about.json")
    if os.path.exists(about_path):
        try:
            about = json.load(open(about_path, encoding="utf-8"))
            if not isinstance(about, dict):
                raise ValueError("it is no JSON object")
        except (OSError, ValueError) as e:
            return None, None, path, f"{about_path}, which names the previous report, does not parse ({e})"
    against = about.get("from") or path
    if about.get("why"):
        return None, None, against, about["why"]
    results_path = os.path.join(path, "results.json")
    try:
        prev = json.load(open(results_path, encoding="utf-8"))
    except FileNotFoundError:
        return None, None, against, (f"its results.json is not there ({results_path})"
                                     + ("" if about else "; no about.json says why"))
    except (OSError, ValueError) as e:
        return None, None, against, f"its results.json does not parse ({type(e).__name__}: {e})"[:400]
    if not isinstance(prev, list):
        return None, None, against, f"its results.json is a JSON {type(prev).__name__}, not a list of unit results"
    if not prev:
        return None, None, against, "its results.json holds no unit result, so there is nothing to compare with"
    shape = {"row": str, "unit": str, "who": str, "status": str, "failures": list, "tests": list}
    reports = {}
    for i, r in enumerate(prev):
        lacks = [k for k, t in shape.items() if not isinstance(r, dict) or not isinstance(r.get(k), t)]
        if lacks or not all(isinstance(t, list) and t and isinstance(t[0], str) for t in r["tests"]) \
                or not all(isinstance(f, str) for f in r["failures"]) or not isinstance(r.get("self_skipped", []), list):
            return None, None, against, (f"its results.json is not a list of unit results: entry {i} has no "
                                         + (", ".join(lacks) if lacks else "list of test names, failures and self-skips"))
        # A unit whose job did not run at that cut (a Rust row's cold control, which runs every
        # fifth cut; the macOS job, skipped from Cut15 to Cut18) is left out of the index: it held no
        # finding and it looked for none, so a finding of this cut must not read as one it looked for
        # and did not have. Where no unit of a row ran, the row has no result there, and the first-seen
        # list says so of each finding of it.
        if r["status"] == "NOT RUN":
            continue
        fails = {}
        for f in r["failures"]:
            for k, n in finding_keys(r["row"], f).items():
                fails[k] = fails.get(k, 0) + n
        bad = set(r["failures"]) | set(r.get("self_skipped", []))
        reports.setdefault((r["row"], r["who"], r["unit"]), []).append(
            (fails, {t[0] for t in r["tests"] if t[0] not in bad}, r["status"]))
    index = {}
    for (row, who, unit), got in reports.items():
        if len(got) == 1:
            fails, passed, statuses = got[0][0], got[0][1], {got[0][2]}
        else:
            fails = {k: min(f.get(k, 0) for f, _, _ in got) for k in set().union(*(f for f, _, _ in got))}
            passed = set.intersection(*(p for _, p, _ in got))
            statuses = {s for _, _, s in got} | {"UNKNOWN"}
        into = index.setdefault((row, who, compared_unit(row, unit)), ({}, set(), set()))
        for k, n in fails.items():
            into[0][k] = into[0].get(k, 0) + n
        into[1].update(passed)
        into[2].update(statuses)
    rows = None
    try:
        rows = json.load(open(os.path.join(path, "verdict.json"), encoding="utf-8")).get("rows")
    except (OSError, ValueError, AttributeError):
        pass
    return index, rows if isinstance(rows, dict) else None, against, None


def row_first_seen(row, rs, index, reading, keep=None):
    """The failures of one row's units (RS) that the previous cut's report (read_previous's INDEX)
    does not hold, as entries of verdict.json's first_seen: each failure naming a finding
    (finding_keys) its compared unit there lacks, or counts fewer times than this cut (each failure
    naming it here is then listed), with the evidence in `previous`; and one entry for each unit with
    failures that has no result there at all, whose failures none could be compared: it counts them
    (`failed`) and names the first FIRST_SEEN_NAMED and each that KEEP(f) holds (`failures`: a planted
    run's plant). READING(r, f): the summary's word for a failure, NEW, KNOWN or UNKNOWN (cmd_summary's
    finding_reading); a unit entry has none (null). On a Rust row one
    finding is one fault, which two jobs of the row report when both ran (the cold control is the
    seeded job again), so there a finding is compared by whether the previous cut had it, not by how
    many places have it, and one entry names it."""
    groups = {}
    for r in rs:
        for f in r["failures"]:
            groups.setdefault((r["who"], compared_unit(row, r["unit"])), []).append((r, f))
    out = []
    for (who, unit), items in groups.items():
        where = "its row (any unit)" if unit == "*" else "its unit"
        prev = index.get((row, who, unit))
        if prev is None:
            for r in {id(r): r for r, _ in items}.values():
                mine = [f for s, f in items if s is r]
                named = mine[:FIRST_SEEN_NAMED] + [f for f in mine[FIRST_SEEN_NAMED:] if keep is not None and keep(f)]
                out.append({"kind": "unit", "row": row, "who": who, "unit": r["unit"], "finding": f"{len(mine)} failure(s)",
                            "reading": None, "previous": f"the previous cut's report has no result for {where}",
                            "failed": len(mine), "failures": named})
            continue
        fails, passed, statuses = prev
        counts, naming = {}, {}
        for r, f in items:
            for k, n in finding_keys(row, f).items():
                counts[k] = counts.get(k, 0) + n
                naming.setdefault(k, []).append((r, f))
        if row in RUST_ROW_KEYS:
            counts = {k: 1 for k in counts}
            naming = {k: v[:1] for k, v in naming.items()}
        marks = {}
        for k, n in counts.items():
            m = fails.get(k, 0)
            if n <= m:
                continue
            if m:
                said = (f"the previous cut counted {m} {k.partition(': ')[2] or k} in it, this cut {n}" if row == "changelog"
                        else f"the previous cut had it at {m} place(s) of {where}, this cut at {n}")
            elif k in passed:
                said = "it passed at the previous cut"
            elif "UNKNOWN" in statuses:
                said = f"{where} did not have it at the previous cut, and read UNKNOWN there, so it may have been missed"
            else:
                said = f"{where} did not have it at the previous cut"
            for r, f in naming[k]:
                marks.setdefault((id(r), f), []).append(said)
        listed = set()
        for r, f in items:
            said = marks.get((id(r), f))
            if said and (id(r), f) not in listed:
                listed.add((id(r), f))
                out.append({"kind": "failure", "row": row, "who": who, "unit": r["unit"], "finding": f, "reading": reading(r, f),
                            "previous": "; ".join(said)})
    return out


def read_findings(path):
    """One findings file (.github/sami/findings.sh, SAMI_FINDINGS): ([(kind, title, message)], why).
    A line is `finding<TAB><title><TAB><message>`, `stop<TAB><title><TAB><message>` (the step
    stopped there) or the last line, `end<TAB><how many findings>`. why is None when the file is
    whole: every line is a record, the end line is its last, and it counts the findings the file
    holds. Else why says what is wrong with it: the findings it does hold are returned all the same,
    and its unit reads UNKNOWN, since what the step would have found after is not known."""
    try:
        lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError as e:
        return [], f"it could not be read ({type(e).__name__}: {e})"[:300]
    out = []
    for i, line in enumerate(lines):
        parts = line.split("\t")
        if parts[0] in ("finding", "stop") and len(parts) == 3:
            out.append((parts[0], parts[1], parts[2]))
        elif parts[0] == "end" and len(parts) == 2 and parts[1].isascii() and parts[1].isdigit():
            held = sum(1 for k, _, _ in out if k == "finding")
            if i != len(lines) - 1:
                return out, f"its end line is line {i + 1} of {len(lines)}, and it must be its last"
            if any(k == "stop" for k, _, _ in out):
                return out, "it holds both a record of a step that stopped and an end line"
            if int(parts[1]) != held:
                return out, f"its end line counts {parts[1]} finding(s), and it holds {held}"
            return out, None
        else:
            return out, f"its line {i + 1} is no record of a findings file: {line[:120]!r}"
    if out and out[-1][0] == "stop":
        return out, (f"the step stopped at its last finding ({out[-1][1]}), so what it would have found after it is "
                     "not known")
    return out, ("it is empty, so the step wrote no record at all" if not lines else
                 "it has no end line, so the step was cut short before it had looked at everything")


def rust_findings_results(findings_dir, conclusions):
    """One unit result per step of the Rust rows that writes findings (RUST_FINDING_STEPS), read from
    FINDINGS_DIR, which holds the artifact sc-findings-<job> of each of their jobs as a directory of
    that name. CONCLUSIONS is {job: its result} (SC_RUST_JOBS). A step's unit is `<job>/<step>`, and
    its status is FAIL when it found something, PASS when it looked and found nothing, UNKNOWN when
    its file is missing, cannot be read whole or holds a step that stopped, and NOT RUN when its job
    did not run (`skipped`, or no result at all), which is no gap: its findings would be its row's
    other jobs' too. Only a unit that ran may let a finding of the next cut read standing, so a NOT
    RUN unit is left out of the next cut's index (read_previous)."""
    out = []
    for row, jobs in RUST_FINDING_STEPS.items():
        for job, steps in jobs:
            conclusion = conclusions.get(job, "")
            for step in steps:
                unit, path = f"{job}/{step}", os.path.join(findings_dir, f"sc-findings-{job}", f"{step}.tsv")
                if not os.path.exists(path):
                    if conclusion in ("", "skipped"):
                        out.append(result(row, unit, "runner", "NOT RUN", "-", 0,
                                          note=f"the {job} job did not run (its result is [{conclusion or 'none'}])"))
                    else:
                        out.append(result(row, unit, "runner", "UNKNOWN", "-", 0,
                                          note=f"the {job} job ended [{conclusion}] and this step wrote no findings file "
                                               f"({path}), so what it found is not known"))
                    continue
                found, why = read_findings(path)
                fails = [f"{t}: {m}" for _, t, m in found]
                out.append(result(row, unit, "runner", "UNKNOWN" if why else ("FAIL" if fails else "PASS"), "-", 0,
                                  failed=len(fails), failures=fails,
                                  note=(f"its findings file could not be read whole: {why}; it holds {len(fails)} finding(s)"
                                        if why else f"the step found {len(fails)} thing(s) and reached its end")))
    return out


def cmd_rust_findings(findings_dir, out_dir):
    """sami-checks.yml's step before the summary: the Rust rows' findings as unit results, which the
    summary reads with every other result, so that each of them is compared with the previous cut's
    (row_first_seen). The row's verdict is still its job's conclusion (SC_RUST_TESTS)."""
    os.makedirs(out_dir, exist_ok=True)
    conclusions = dict(p.split("=", 1) for p in os.environ.get("SC_RUST_JOBS", "").split() if "=" in p)
    for r in rust_findings_results(findings_dir, conclusions):
        with open(os.path.join(out_dir, r["unit"].replace("/", "_") + ".json"), "w", encoding="utf-8") as f:
            json.dump(r, f)
        print(f"RUST FINDINGS {r['row']} {r['unit']}: {r['status']}, {len(r['failures'])} finding(s): {r['note']}")


def rust_first_seen(row_verdicts, prev_rows, read):
    """The Rust rows (RUST_JOBS) beside their findings (row_first_seen reads those): READ is
    {row: ([the units that looked], [(unit, why it could not be read)])}. A row no unit of which
    could be read is compared by its verdict alone, as it was before its jobs wrote their findings:
    a FAIL the previous cut's verdict.json does not give the row is first seen, and a FAIL at both
    cuts is named as not compared. A unit that could not be read is named as not compared whatever
    the row's verdict, since a finding of it is in no list. Returns (entries, not compared)."""
    out, blind = [], []
    for title, job in RUST_JOBS:
        if row_verdicts.get(job) in (None, "NOT RUN"):
            continue
        looked, unread = read.get(job, ([], []))
        for unit, why in unread:
            blind.append(f"{title}: `{unit}` could not be read, so its findings are in no list: {why}")
        if looked or row_verdicts.get(job) != "FAIL":
            continue
        before = prev_rows.get(job) if prev_rows is not None else None
        if prev_rows is None:
            blind.append(f"{title}: FAIL, no unit of it could be read, and the previous cut's verdict.json gives no row "
                         "verdicts to compare its verdict with")
        elif before == "FAIL":
            blind.append(f"{title}: FAIL at this cut and at the previous one, and no unit of it could be read, so a finding "
                         "first made here is not seen (that job's annotations and log name them)")
        else:
            out.append({"kind": "row", "row": job, "who": None, "unit": None, "finding": "the row reads FAIL", "reading": None,
                        "previous": f"it read {before or 'nothing: the row was not in its report'} at the previous cut, and no "
                                    "unit of it could be read here, so its findings were not compared"})
    return out, blind


def stopped_first_seen(row_verdicts, prev_rows):
    """Each row, of any kind, that read PASS, KNOWN or FAIL in the previous cut's verdict.json and
    reads UNKNOWN here: the row's checks finished at the previous cut and did not all finish at this
    one (a job that did not run, a unit that could not be read, a check that did part of its work),
    so what they would have found is in no list. It is an entry of first_seen of the kind `row`, as
    a Rust row's verdict is; a row UNKNOWN at both cuts is standing, as a failure at both is.
    rust_test_macos read FAIL at Cut14 and UNKNOWN from Cut15 to Cut18 (sami-checks runs 45806183844,
    then 45903894088 to 46036206702), its job skipped, and no entry named it. With no row verdicts
    from the previous cut a row that reads UNKNOWN is named as not compared. Returns (entries, not
    compared)."""
    out, blind = [], []
    for title, key in ROWS + RUST_JOBS:
        if row_verdicts.get(key) != "UNKNOWN":
            continue
        if prev_rows is None:
            blind.append(f"{title}: UNKNOWN, and the previous cut's verdict.json gives no row verdicts, so whether the "
                         "row looked there is not known")
        elif prev_rows.get(key) in ("PASS", "KNOWN", "FAIL"):
            out.append({"kind": "row", "row": key, "who": None, "unit": None,
                        "finding": "the row reads UNKNOWN: its checks did not all finish at this cut", "reading": None,
                        "previous": f"it read {prev_rows[key]} at the previous cut"})
    return out, blind


def gh_api(path):
    """`gh api PATH`'s output, as bytes (GH_TOKEN: the job's token, which holds actions: read)."""
    try:
        p = subprocess.run(["gh", "api", path], capture_output=True, timeout=300)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise RuntimeError(f"gh api {path} did not run ({e})") from e
    if p.returncode != 0:
        said = " / ".join((p.stderr or p.stdout).decode("utf-8", "replace").split("\n")).strip(" /")
        raise RuntimeError(f"gh api {path} exited {p.returncode}: {said[:300] or 'no message'}")
    return p.stdout


# How many of the newest completed release-candidate pushes' runs previous-report reads to find the
# one before this run (two cuts are seldom more than a few pushes apart).
PREVIOUS_RUNS = 30


def previous_report(out_dir, api=gh_api):
    """sami-checks.yml's step before the summary: the previous cut's report, for "First seen at this
    cut". The run is the one the dispatch input `previous` names (SC_INPUT_PREVIOUS), else the newest
    completed sami-checks run on a push of release-candidate before this one (GITHUB_RUN_ID) whose
    commit is not this run's (SC_COMMIT). The results.json and verdict.json of its sc-report go to
    OUT_DIR, beside about.json: {"run", "commit", "url", "from" (the words the summary names it by),
    "why"}. why is null when results.json was written, else why it could not be, and the summary then
    reads first seen UNKNOWN. When that run has no report (its sc-report expired, or its summary
    uploaded none), no older run is tried: against an older cut, a failure first seen at the cut
    between would read first seen here. API: `gh api`. Returns about."""
    import io
    import zipfile
    os.makedirs(out_dir, exist_ok=True)
    about = {"run": None, "commit": None, "url": None, "from": None, "why": None}

    def done(why=None):
        about["why"] = why
        with open(os.path.join(out_dir, "about.json"), "w", encoding="utf-8") as f:
            json.dump(about, f)
        print(f"PREVIOUS {about['from'] or 'no run'}: " + (f"UNKNOWN: {why}" if why else "its results.json is read"))
        return about

    repo, this_run = os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("GITHUB_RUN_ID", "")
    commit, named = os.environ.get("SC_COMMIT", ""), os.environ.get("SC_INPUT_PREVIOUS", "").strip()
    if not repo or not this_run.isdigit():
        return done("this run has no GITHUB_REPOSITORY or GITHUB_RUN_ID, so no earlier run could be looked for")
    try:
        if named:
            if not named.isdigit():
                return done(f"the dispatch input previous ({named!r}) is no run id")
            run, how = json.loads(api(f"repos/{repo}/actions/runs/{named}")), "the run the dispatch input previous names"
        else:
            runs = json.loads(api(f"repos/{repo}/actions/workflows/sami-checks.yml/runs?branch=release-candidate&event=push"
                                  f"&status=completed&per_page={PREVIOUS_RUNS}"))["workflow_runs"]
            run = next((r for r in runs if r["id"] < int(this_run) and r["head_sha"] != commit), None)
            if run is None:
                return done(f"none of the newest {len(runs)} completed sami-checks runs on a push of release-candidate is "
                            "a run before this one, of another commit")
            how = "the newest completed push of release-candidate before this run"
        about.update(run=run["id"], commit=run["head_sha"], url=run.get("html_url"),
                     **{"from": f"run {run['id']} ({how}), of {run['head_sha'][:12]}"})
    except (RuntimeError, ValueError, KeyError, TypeError) as e:
        return done(f"the previous run could not be found: {e}"[:500])
    try:
        arts = json.loads(api(f"repos/{repo}/actions/runs/{run['id']}/artifacts?name=sc-report&per_page=10"))["artifacts"]
        live = [a for a in arts if a.get("name") == "sc-report" and not a.get("expired")]
        if not live:
            gone = [a for a in arts if a.get("name") == "sc-report"]
            return done(f"run {run['id']}'s sc-report expired at {gone[0].get('expires_at')} (an sc-report is kept 30 days)" if gone
                        else f"run {run['id']} has no sc-report artifact (its summary job uploaded none)")
        data = api(f"repos/{repo}/actions/artifacts/{live[0]['id']}/zip")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            names = set(z.namelist())
            if "results.json" not in names:
                return done(f"run {run['id']}'s sc-report holds no results.json (it holds {', '.join(sorted(names)) or 'nothing'})")
            for name in ("verdict.json", "results.json"):
                if name in names:
                    with open(os.path.join(out_dir, name), "wb") as f:
                        f.write(z.read(name))
    except (RuntimeError, ValueError, KeyError, TypeError, OSError, zipfile.BadZipFile) as e:
        return done(f"run {run['id']}'s sc-report could not be read: {e}"[:500])
    return done()


# The rows whose failures the summary compares with a run of the merge base with the E9 composition
# (base_report): a test row, whose failures are test names. A findings row (checkts) names no test,
# so nothing of it is compared.
BASE_COMPARED = ("ts-small", "ts-ca")
# How many of the newest completed runs are looked through for one of the merge base.
BASE_RUNS = 100


def tested_commit(run):
    """The commit a sami-checks run tested: a dispatch names it at the end of the run's title
    (`sami checks <sha>`), and a push tested its own head."""
    last = ((run.get("display_title") or "").split() or [""])[-1]
    if len(last) == 40 and all(c in "0123456789abcdef" for c in last):
        return last
    return run.get("head_sha") or ""


def base_report(out_dir, api=gh_api):
    """sami-checks.yml's step before the summary: the report of a run of the tested commit's merge
    base with the E9 composition (SC_E9_REF), which lets a BASE_COMPARED row read a failure of the
    base's own KNOWN. The merge base comes from the compare API, so the sparse checkout needs no
    history; the run is the newest completed sami-checks run that tested that commit and still holds
    an sc-report. Its results.json goes to OUT_DIR beside about.json: {"run", "commit", "url",
    "from", "why"}. why is null when results.json was written, else why it could not be, and such a
    failure then reads UNKNOWN, never PASS. The rule reads nothing when the merge base is the tested
    commit itself (a commit already in E9 would judge its own failures known). API: `gh api`."""
    import io
    import zipfile
    os.makedirs(out_dir, exist_ok=True)
    about = {"run": None, "commit": None, "url": None, "from": None, "why": None}

    def done(why=None):
        about["why"] = why
        with open(os.path.join(out_dir, "about.json"), "w", encoding="utf-8") as f:
            json.dump(about, f)
        print(f"BASE {about['from'] or 'no run'}: " + (f"UNKNOWN: {why}" if why else "its results.json is read"))
        return about

    repo, commit = os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("SC_COMMIT", "")
    ref = os.environ.get("SC_E9_REF", "").strip()
    if not repo or not commit or not ref:
        return done("this run has no GITHUB_REPOSITORY, SC_COMMIT or SC_E9_REF, so no merge base could be looked for")
    try:
        compared = json.loads(api(f"repos/{repo}/compare/{ref}...{commit}"))
        base = (compared.get("merge_base_commit") or {}).get("sha") or ""
    except (RuntimeError, ValueError, KeyError, TypeError) as e:
        return done(f"the merge base of {commit[:12]} and {ref} could not be read: {e}"[:400])
    if not base:
        return done(f"the compare of {ref} with {commit[:12]} names no merge base")
    about["commit"] = base
    if base == commit:
        return done(f"the tested commit is itself the merge base with {ref}, so a failure of its own "
                    "would read as the base's")
    try:
        runs = json.loads(api(f"repos/{repo}/actions/workflows/sami-checks.yml/runs"
                              f"?status=completed&per_page={BASE_RUNS}"))["workflow_runs"]
    except (RuntimeError, ValueError, KeyError, TypeError) as e:
        return done(f"the runs of the merge base {base[:12]} could not be listed: {e}"[:400])
    run = next((r for r in runs if tested_commit(r) == base), None)
    if run is None:
        return done(f"none of the newest {len(runs)} completed sami-checks runs tested the merge base {base[:12]}")
    about.update(run=run["id"], url=run.get("html_url"),
                 **{"from": f"run {run['id']}, of the merge base {base[:12]} with {ref}"})
    try:
        arts = json.loads(api(f"repos/{repo}/actions/runs/{run['id']}/artifacts?name=sc-report&per_page=10"))["artifacts"]
        live = [a for a in arts if a.get("name") == "sc-report" and not a.get("expired")]
        if not live:
            gone = [a for a in arts if a.get("name") == "sc-report"]
            return done(f"run {run['id']}'s sc-report expired at {gone[0].get('expires_at')} (an sc-report is kept 30 days)" if gone
                        else f"run {run['id']} has no sc-report artifact (its summary job uploaded none)")
        data = api(f"repos/{repo}/actions/artifacts/{live[0]['id']}/zip")
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            if "results.json" not in set(z.namelist()):
                return done(f"run {run['id']}'s sc-report holds no results.json "
                            f"(it holds {', '.join(sorted(z.namelist())) or 'nothing'})")
            with open(os.path.join(out_dir, "results.json"), "wb") as f:
                f.write(z.read("results.json"))
    except (RuntimeError, ValueError, KeyError, TypeError, OSError, zipfile.BadZipFile) as e:
        return done(f"run {run['id']}'s sc-report could not be read: {e}"[:500])
    return done()


# A unit that counts its findings (its result's `breakdown`) lists this many of each kind (FAILED,
# KNOWN, UNSORTED) among the summary's details, and its section lists this many lints and files.
LISTED_PER_KIND = 25
BREAKDOWN_LISTED = 40


def summary_rows():
    """The rows this run planned: SC_ROWS (the plan's output `rows`, a comma list), or every row when
    it is unset. A row it does not name reads NOT RUN."""
    text = os.environ.get("SC_ROWS")
    if text is None:
        return list(ROW_KEYS)
    rows = [r for r in text.split(",") if r]
    bad = [r for r in rows if r not in ROW_KEYS]
    if bad or not rows:
        sys.exit(f"::error::SC_ROWS names no row of the summary: {', '.join(bad) or '(nothing)'}")
    return rows


def cmd_summary(results_dir, build_dir, known_path=None):
    # A known-failure list the caller names and that is not there is a list the summary could not
    # read: without it every known failure would read NEW, and no stale entry could be listed. One
    # reached through a link is not the tested commit's (list_file): both stop the summary, which
    # then exits 2 with no verdict (summary_main).
    if known_path is not None and not os.path.isfile(list_file(known_path)):
        sys.exit(f"::error::the known-failure list {known_path} is not a file, so no failure could be read as known")
    known = read_known(known_path)
    skips = read_known_skips(known_path)
    absent = read_known_absent(known_path)

    def unread_reading(r, row, f):
        """The reading of failure f of result r when an attempt of its test carried a shape no row of
        the table names (unreadable_shape), else None. The reader cannot say what that attempt did,
        so the reading is never KNOWN, and neither a known-failure entry nor a later pass of the
        same test answers for it: UNKNOWN when a known-failure entry names the failure (a retry
        could have made it KNOWN), and when the platform report's test list and the leg disagree
        about the test (`contradicted`: which of them is right is not known); else NEW, since no
        retry can make a failure no entry names KNOWN."""
        if not unreadable_shape(r, f):
            return None
        if f in (r.get("contradicted") or ()) or known_reason(known, row, r["who"], r["unit"], f) is not None:
            return "UNKNOWN"
        return "NEW"

    def failure_reason(r, row, f):
        """(the reason, how the summary shows it) for failure f of result r; no reason when the
        failure is NEW (failure_reason_first). A test that failed only in a retry (record_retry's
        `retry_only`) reads as the same failure in a first attempt does, and its line says which retry
        it failed in. A `flaky: ` entry does not make it KNOWN: no retry of it followed."""
        only = r.get("retry_only", {}).get(f)
        if only:
            said = "it did not fail in the first attempt, and failed in " + "; ".join(only)
            why = known_reason(known, row, r["who"], r["unit"], f)
            if why is not None and why.startswith("flaky: "):
                return None, f"**NEW** (listed as `{why}`, but {said}, and no retry of it followed)"
            reason, text = failure_reason_first(r, row, f)
            return reason, (text[:-1] + f"; {said})" if text.endswith(")") else f"{text} ({said})")
        return failure_reason_first(r, row, f)

    def failure_reason_first(r, row, f):
        """(the reason, how the summary shows it) for failure f of result r; no reason when the
        failure is NEW. A flaky entry gives its reason only when the test passed in a retry of the
        shape it failed in, in the same job: the whole unit again (set.sh, nextest.sh, ts.sh), or,
        where each test has a process of its own (nextest), that process again (record_retry's
        scope): a retry of a test alone from a shared process does not show the race of the full run."""
        # A test an attempt of which carried a shape no row of the table names is read here, before
        # any entry or any retry of it (unread_reading), and the line names the shape. The unit
        # says the same of itself; this says it of the test, wherever a reading is published.
        shape = unreadable_shape(r, f)
        if shape:
            said = f"{os.path.basename(__file__)}: a result this reader has no row for: {f}: {shape}"
            if unread_reading(r, row, f) == "UNKNOWN":
                return None, f"UNKNOWN ({said})"
            return None, f"**NEW** (no known-failure entry names it, so no retry could make it KNOWN; {said})"
        why = known_reason(known, row, r["who"], r["unit"], f)
        if why is None and row in BASE_COMPARED and base_index is not None and (row, r["unit"], f) in base_index:
            # The merge base with E9 fails this test too, so it is no finding of the tested commit.
            why = f"it fails at the merge base with E9 as well ({base_from})"
            return why, f"KNOWN ({why})"
        tries = r.get("retries", {}).get(f, [])
        # A retry record_retry could not read whole (its `unread`: no suite end, tests never run,
        # events after the end, a NOT-RUN line of the test, a result from --logfile, the name twice)
        # is no evidence at all, whatever its outcome says: every reader here (the unit's KNOWN, the
        # first-seen comparison, the failure's line) reads it as no pass.
        outcomes = ["unread" if t.get("unread") else t["outcome"] for t in tries]

        def told(t):
            what = "in its own process again" if t["scope"] == "own-process" else "a rerun of the unit"
            # A retry whose outcome the shared table cannot read says so here, with the type: the
            # line never reads as a retry that failed the test.
            said = f"; {t['unnamed']}" if t.get("unnamed") else ""
            return f"{what}: {t['ran']} of {t['of']} tests, {t['shape']}{said}"

        def first(t):
            return f"; first failure: {t['first_failure']}" if t.get("first_failure") else ""

        if why is None:
            if "pass" in outcomes:
                t = tries[outcomes.index("pass")]
                return None, (f"**NEW** (flaky, and not on the known-failure list: it passed on retry "
                              f"{outcomes.index('pass') + 1} of {len(tries)}, {told(t)}{first(t)})")
            return None, "**NEW**"
        if not why.startswith("flaky: "):
            return why, f"KNOWN ({why})"
        if "pass" in outcomes:
            t = tries[outcomes.index("pass")]
            return why, f"KNOWN ({why}; it passed on retry {outcomes.index('pass') + 1} of {len(tries)}, {told(t)}{first(t)})"
        if not tries:
            return None, f"**NEW** (listed as `{why}`, but no retry of its unit ran)"
        seen = "; ".join(f"{t['outcome']} ({told(t)}"
                         + (f"; {'' if t['outcome'] == 'unread' else 'unread: '}{t['unread']})" if t.get("unread") else ")")
                         for t in tries)
        return None, f"**NEW** (listed as `{why}`, but no retry of its shape passed it: {seen}{first(tries[0])})"

    def finding_reading(r, row, f):
        """What verdict.json's first_seen publishes as the reading of failure F: NEW, KNOWN or
        UNKNOWN. A failure whose test had an attempt of a shape no row of the table names reads
        as unread_reading says (failure_reason says the same); any other reads NEW when no
        known-failure entry answers for it, else KNOWN."""
        return unread_reading(r, row, f) or ("NEW" if failure_reason(r, row, f)[0] is None else "KNOWN")

    run_rows = summary_rows()
    # Only the rows this run planned are read: a row it did not plan reads NOT RUN, and no unit of it is expected.
    results = [r for r in load_results(results_dir) if r["row"] in run_rows]
    got, dup = {}, set()
    for r in results:
        k = (r["row"], r["unit"], r["who"])
        if k in got:
            dup.add(k)
        got[k] = r
    # The tests each (unit, user) passed without a skip marker: a test that skipped itself as one
    # user is covered when the same test passed as the other, on the same runtime (a gVisor row's
    # self-skip only by a gVisor row's pass). Only a reading of the test covers a peer: a test that
    # printed an absence line (printed_absent, which leaves its own unit UNKNOWN) or recorded one
    # (absent_lines) did not check what its name says, so its apparent pass lends nothing, and a
    # result whose own absence records could not be read lends nothing at all.
    passed_as = {}
    for r in results:
        if (r["row"], r["unit"], r["who"]) in dup:
            # A unit two jobs reported is rejected below, so neither of its records lends a pass to
            # a peer: with a duplicate uid1000 pass beside a self-skip, the pass covered root's own
            # self-skip and root read PASS while uid1000 read UNKNOWN.
            continue
        if r.get("absent_unread"):
            continue
        bad = (set(r["failures"]) | set(r.get("self_skipped", [])) | set(r.get("printed_absent", []))
               | set(r.get("absent_lines", {})))
        passed_as.setdefault((runtime(r["row"]), r["unit"], r["who"]), set()).update(n for n, _ in r["tests"] if n not in bad)
    exp, notes = expected_units(build_dir)
    exp = [e for e in exp if e[0] in run_rows]
    # The previous cut's report, for "First seen at this cut" (read_previous): an index of its failures,
    # or None and the reason it could not be read, which then reads UNKNOWN, never as nothing first seen.
    # A report-only comparison never stops the summary: a fault in reading the report is that reason.
    try:
        prev_index, prev_rows, prev_from, prev_why = read_previous(os.environ.get("SC_PREVIOUS"))
    except Exception as e:
        prev_index, prev_rows = None, None
        prev_from, prev_why = os.environ.get("SC_PREVIOUS") or "nothing", f"reading it failed ({type(e).__name__}: {e})"[:400]
    # The merge base's report, for a failure of a BASE_COMPARED row that the base fails too
    # (read_base). A base that could not be read leaves such a failure UNKNOWN, never PASS: nothing
    # here stops the summary, as nothing here is a list the tested commit is judged by.
    try:
        base_index, base_from, base_why = read_base(os.environ.get("SC_BASE"))
    except Exception as e:
        base_index, base_from = None, os.environ.get("SC_BASE") or "nothing"
        base_why = f"reading it failed ({type(e).__name__}: {e})"[:400]
    first_seen = []
    lines = []
    commit = os.environ.get("SC_COMMIT", "?")
    lines.append(f"## sami checks of `{commit}`")
    lines.append("")
    lines.append("Report only: nothing here gates a release. A row passes when every unit in it was read and passed, "
                 "and reads KNOWN when its only failures are on the known-failure list. A unit is UNKNOWN when its "
                 "runner did not end normally (libtest 0/101, nextest 0/100, bun 0/1 with its summary line, clippy "
                 "0/101), when a test checked nothing and said so (it printed a skip marker and passed, or its every "
                 "failed attempt panicked with `UNKNOWN:` as the payload's first line) and passed as no other user "
                 "(even when every "
                 "failure of the unit is known), when a clean clippy crate's planted control was not caught, when "
                 "clippy did not lint a unit of its crate (each one named: a finding it read still fails it), when the "
                 "platform checks gave its platform no verdict, when cargo fmt listed no target root or rustfmt could "
                 "not read a file, when rustfmt's places could not be sorted by its run at the upstream base, or when "
                 "no job (or more than one) reported it; its "
                 "row is then UNKNOWN too, unless another of its units failed: a failure outranks a unit that could not "
                 "be read. A test whose only skip lines are sub-cases the partial-skip list names for "
                 "it, with that entry's witness line in its output, passes and is listed as partial. A self-skip the "
                 "known-failure list names (`skips: `, for that row and user) reads KNOWN; a test whose absence record "
                 "is exactly the line an `absent: ` entry names for that row, user and unit reads ABSENT (counted apart, "
                 "under \"Absent here\"), and any other reading of such a test, or a record no entry names, fails its "
                 "unit; a failure with a `flaky: ` "
                 "entry reads KNOWN only when a retry of the test in the same job passed. A test that failed only in a retry "
                 "of its unit is a failure of the unit, read as the same failure in a first attempt is. The summary exits 0 when "
                 "every row that ran passed, 1 when it found a fault (a row failed, a known-failure entry is to be "
                 "removed, or the run is planted), and 2 when a row is UNKNOWN and it found no fault: 2 says that "
                 "the run could not look, not that it found something.")
    lines.append("")
    lines.append("| Row | Verdict | Units: pass / known / fail / UNKNOWN | Tests: passed / failed / ignored / skipped themselves | Longest unit |")
    lines.append("|---|---|---|---|---|")
    details = []
    # The failures of the units in rows that read UNKNOWN: the summary's first line does not say that
    # it found no fault while such a unit lists one.
    held = []
    absent_listed = []
    verdicts = {}
    row_verdicts = {}
    for title, key in ROWS:
        if key not in run_rows:
            lines.append(f"| {title} | **NOT RUN** | - | - | - |")
            row_verdicts[key] = "NOT RUN"
            continue
        units = [e for e in exp if e[0] == key]
        rs = []
        for e in units:
            r = got.get(e)
            unlisted = []
            if r is None:
                r = result(key, e[1], e[2], "UNKNOWN", "-", 0, note="no result: its job reported nothing (it failed before its upload, did not run, or its upload was planted away)")
            elif e in dup:
                r = dict(r, status="UNKNOWN", note="two jobs reported this unit")
            else:
                # A test with `absent: ` entries for this row, user and unit is read by them alone, once the unit was
                # read (its runner ended normally, so its list of tests is whole): a record that is exactly their line
                # reads ABSENT, and any other reading (no record, another line, another skip line, a failure, no such
                # test) fails the unit (absent_reading). A record no entry of this row, user and unit names fails it
                # too: no other user's pass and no other entry reads it. A run whose records could not be read is
                # judged by none of them: the unit is UNKNOWN unless it fails, and never KNOWN.
                judged = r["status"] in ("PASS", "FAIL") or bool(r.get("skip_only"))
                here = {k[3]: v for k, v in absent.items() if k[:3] == (key, r["who"], r["unit"])} if judged else {}
                gone, absent_bad, unread = {}, {}, []
                if judged and r.get("absent_unread"):
                    unread.append(f"its run: {r['absent_unread']}")
                for test, entries in here.items() if not unread else ():
                    bad, why = absent_reading(entries, test, r)
                    if bad is not None:
                        absent_bad[test] = f"{test} (absent: {bad})"
                    else:
                        gone[test] = (list(r["absent_lines"][test]), why)
                for test, lines_ in r.get("absent_lines", {}).items() if judged else ():
                    if test not in here:
                        absent_bad[test] = (f"{test} (absent: it recorded an absence no `absent:` entry names for this "
                                            f"row, user and unit: {quoted_line(lines_[0])})")
                # A self-skip is covered when the same test passed as the other user on the same runtime, and known when
                # each of its skip lines is a `skips: ` entry of this row and user.
                others = [w for w in (GV_WHO if runtime(key) == "gvisor" else SET_WHO) if w != r["who"]]
                open_ = [s for s in r.get("self_skipped", []) if not any(s in passed_as.get((runtime(key), r["unit"], w), ()) for w in others)]
                listed = {}
                for s in open_:
                    why = known_skip(skips, key, r["who"], r["unit"], s, r.get("skip_lines", {}).get(s))
                    if why is not None:
                        listed[s] = why
                # A test an `absent: ` entry rules, or that recorded an absence no entry names, is read above. A printed
                # absence line (nothing recorded it: a host row, or SC_ABSENT_DIR did not reach the test) is never
                # covered by the other user's pass: only an `absent: ` entry reads an absence, and none names a host row.
                unlisted = [s for s in r.get("self_skipped", []) if s not in listed and s not in here and s not in absent_bad
                            and (s in open_ or any(ABSENT_MARK in line for line in r.get("skip_lines", {}).get(s, [])))]
                # `printed_absent` (both parsers write it) names each test whose output held an absence line.
                # One that recorded nothing is no pass: the line is the test's own word that it left out what
                # needs the capability, and only a record of this run reads an absence. A line a skip reading
                # selected is in self_skipped, and `unlisted` above holds it; this names the shapes that
                # reading does not select (SKIP_MARKER misses a line with text before the marker), which
                # otherwise count as a plain pass and are read nowhere.
                printed_open = [t for t in r.get("printed_absent", []) if t not in r.get("absent_lines", {})
                                and t not in here and t not in absent_bad and t not in listed and t not in unlisted]
                r = dict(r, known_skips=listed, absent=gone, absent_ruled=sorted(set(here) | set(absent_bad)),
                         absent_records_unread=unread, printed_absent_open=printed_open)
                said_absent = f"; {len(gone)} test(s) recorded the absence their `absent:` entry names" if gone else ""
                if absent_bad:
                    # A test that failed is counted once: its failure stays, and its absence reading is named beside it.
                    r.update(status="FAIL", failures=r["failures"] + list(absent_bad.values()),
                             failed=r["failed"] + sum(1 for t in absent_bad if t not in r["failures"]),
                             note=f"{len(absent_bad)} absence reading(s) did not read ABSENT as an `absent:` entry of this "
                                  "row, user and unit says")
                elif unread and r["status"] != "FAIL":
                    r.update(status="UNKNOWN", note="the absence records cannot be read: " + "; ".join(unread))
                elif r.get("skip_only") and r["status"] == "UNKNOWN":
                    if unlisted:
                        r["note"] = f"{len(unlisted)} test(s) skipped themselves here and passed as no other user: " + ", ".join(unlisted[:12])
                    elif listed:
                        r.update(status="KNOWN", note=f"{len(listed)} test(s) skipped themselves as the known-failure list says" + said_absent)
                    elif gone and len(gone) == len(r["self_skipped"]):
                        r.update(status="PASS", note=said_absent[2:])
                    else:
                        r.update(status="PASS", note=f"{len(r['self_skipped']) - len(gone)} test(s) skipped themselves as {r['who']} "
                                                     f"and passed as {', '.join(others)}" + said_absent)
            # A unit that failed beside a test this reader could not read (a shape no row of the
            # table names) fails for a failure that reads NEW: a failure it can read outranks the
            # tests it cannot. A known failure is no fault, so with no failure NEW the unit reads
            # UNKNOWN, naming each such test; it never reads KNOWN.
            if r["status"] == "FAIL" and r.get("unreadable") and "NEW" not in [finding_reading(r, key, f) for f in r["failures"]]:
                r = dict(r, status="UNKNOWN", note="no failure of it reads NEW, and a result of these tests has no row in this reader: "
                                                   + "; ".join(f"{n}: {s}" for n, s in r["unreadable"].items()))
            # Known failures make a unit KNOWN only when nothing else is open: a test that skipped
            # itself here, passed as no other user and is not a known skip makes it UNKNOWN.
            if r["status"] == "FAIL" and r["failures"] and all(failure_reason(r, key, f)[0] for f in r["failures"]):
                if unlisted:
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {len(unlisted)} test(s) skipped themselves here "
                                                       "and passed as no other user: " + ", ".join(unlisted[:12]))
                elif r.get("not_linted"):
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {len(r['not_linted'])} unit(s) of the crate "
                                                       "were not linted, each named below")
                else:
                    r = dict(r, status="KNOWN")
            # Absence records that could not be read leave a unit whose failures are all known UNKNOWN, never KNOWN.
            if r["status"] == "KNOWN" and r.get("absent_records_unread"):
                r = dict(r, status="UNKNOWN", note="every failure is known, but the absence records cannot be read: "
                                                   + "; ".join(r["absent_records_unread"]))
            # A test that printed an absence line and recorded none is read by nothing else: its unit is
            # never PASS or KNOWN on it, whatever shape the line had.
            if r["status"] in ("PASS", "KNOWN") and r.get("printed_absent_open"):
                open_absent = r["printed_absent_open"]
                r = dict(r, status="UNKNOWN",
                         note=f"{len(open_absent)} test(s) printed an absence line and recorded none, so nothing reads "
                              f"the absence: " + ", ".join(open_absent[:12]))
            # A failure of a compared row that no list names and no base report could judge is not a
            # finding this run read: the unit is UNKNOWN by name, never FAIL on an unmade comparison.
            if (r["status"] == "FAIL" and key in BASE_COMPARED and base_index is None
                    and any(failure_reason(r, key, f)[0] is None for f in r["failures"])):
                r = dict(r, status="UNKNOWN",
                         note=f"a failure here could not be compared with the merge base with E9 ({base_from}): {base_why}")
            rs.append(r)
        if key in notes and not units:
            verdict, counts = "UNKNOWN", "-"
            details.append(f"- **{title}**: UNKNOWN: {notes[key]}")
        else:
            n = {s: sum(1 for r in rs if r["status"] == s) for s in ("PASS", "KNOWN", "FAIL", "UNKNOWN")}
            verdict = ("FAIL" if n["FAIL"] else "UNKNOWN" if n["UNKNOWN"] or not rs else "KNOWN" if n["KNOWN"] else "PASS")
            counts = f"{n['PASS']} / {n['KNOWN']} / {n['FAIL']} / {n['UNKNOWN']}"
        tp = sum(r["passed"] for r in rs)
        tf = sum(r["failed"] for r in rs)
        ti = sum(r["ignored"] for r in rs)
        ts = sum(len(r.get("self_skipped", [])) for r in rs)
        # A test that read ABSENT is among those that skipped themselves, and the verdict says how many.
        ab = sum(len(r.get("absent", {})) for r in rs)
        longest = max(rs, key=lambda r: r["seconds"], default=None)
        lu = f"{longest['unit']} ({longest['who']}), {fmt_secs(longest['seconds'])}" if longest else "-"
        lines.append(f"| {title} | **{verdict}**{f' ({ab} absent)' if ab else ''} | {counts} | {tp} / {tf} / {ti} / {ts} | {lu} |")
        verdicts[key] = (verdict, rs)
        row_verdicts[key] = verdict
        if verdict == "UNKNOWN":
            held += [f for r in rs if r["status"] in ("FAIL", "UNKNOWN") for f in r["failures"]]
        # This row's failures that the previous cut's report does not hold (row_first_seen); on a
        # planted run, a unit entry of the planted row names the plant among its failures.
        planted_here = os.environ.get("SC_PLANT", "") == key and key in PLANTS
        seen_here = [] if prev_index is None else row_first_seen(
            key, rs, prev_index, lambda r, f: finding_reading(r, key, f),
            keep=(lambda f: PLANTS[key][2] in f) if planted_here else None)
        first_seen += seen_here
        seen_said = {(e["unit"], e["who"], e["finding"]): e["previous"] for e in seen_here if e["kind"] == "failure"}
        for r in rs:
            if r["status"] == "UNKNOWN":
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): UNKNOWN: {r['note']}")
            else:
                # A unit that fails beside a test it could not read names here each such test that
                # no FAILED line below names (a test that passed, of a whole-unit retry's report).
                for n, shape in (r.get("unreadable") or {}).items():
                    if n not in r["failures"]:
                        details.append(f"- **{title}** `{r['unit']}` ({r['who']}): `{n}`: UNKNOWN ({os.path.basename(__file__)}: "
                                       f"a result this reader has no row for: {n}: {shape})")
            # A unit that counts its findings (breakdown: the builtins-lint row, thousands of them)
            # lists the first of each kind here; its section below counts them all by lint and file.
            cap = LISTED_PER_KIND if "breakdown" in r else None

            def more(kind, items):
                if cap is not None and len(items) > cap:
                    details.append(f"- **{title}** `{r['unit']}` ({r['who']}): and {len(items) - cap} more {kind} (the section "
                                   "below counts them by lint and file; the sc-report artifact's results.json lists each)")

            # The capped list names each NEW failure first, so a new finding past the cap is named.
            for f in sorted(r["failures"], key=lambda f: failure_reason(r, key, f)[0] is not None)[:cap]:
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): FAILED `{f}`: {failure_reason(r, key, f)[1]}"
                               + (f"; **first seen at this cut** ({seen_said[(r['unit'], r['who'], f)]})"
                                  if (r["unit"], r["who"], f) in seen_said else ""))
            more("FAILED", r["failures"])
            for f in r.get("baseline_fell", []):
                details.append(f"- **{title}** `{r['unit']}`: fewer here than in the clippy baseline (a change of the baseline, not a failure): {f}")
            not_linted = {}
            for u, why in r.get("not_linted", []):
                not_linted.setdefault(why, []).append(u)
            for why, us in not_linted.items():
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): UNKNOWN: {len(us)} unit(s) not linted, so their findings "
                               f"are not known: {why}: " + ", ".join(f"`{u}`" for u in us))
            for f in r.get("upstream_places", [])[:cap]:
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): KNOWN `{f}`: upstream's own: the same run fails at "
                               f"the upstream base `{r.get('upstream_base', '')[:12]}` on lines the fork left as they are")
            more("KNOWN", r.get("upstream_places", []))
            for f in r.get("unsorted_places", [])[:cap]:
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): UNSORTED `{f}`")
            more("UNSORTED", r.get("unsorted_places", []))
            for f in r.get("self_skipped", []):
                # A test an `absent: ` entry rules, or with a record no entry names, is under "Absent here" or failed by
                # name above.
                if f in r.get("absent_ruled", ()):
                    continue
                why = r.get("known_skips", {}).get(f)
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): SKIPPED ITSELF `{f}`" + (f": KNOWN ({why})" if why else ""))
            for f, (recorded, why) in r.get("absent", {}).items():
                absent_listed.append(f"- **{title}** `{r['unit']}` ({r['who']}): ABSENT `{f}`: "
                                     + "; ".join(f"`{line}`" for line in recorded) + f": {why}")
            for f, n, why in r.get("partial", []):
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): `{f}`: partial: {n} sub-cases skipped ({why})")
    # SC_RUST_TESTS is "rust_test=<result> rust_test_macos=<result>". success passes and failure fails;
    # a job with no result (SC_RUST_TESTS absent too), or with any other (cancelled, skipped), is
    # UNKNOWN. A Rust row this run did not plan reads NOT RUN. The row's verdict is that one word
    # over every finding of its jobs, so the findings themselves are units of the row (sc.py
    # rust-findings, from each job's sc-findings artifact), read here as any other row's are: each
    # one compared with the previous cut's, each unit that could not be read named, and each unit
    # whose job did not run named as that and not as a gap.
    conclusions = dict(p.split("=", 1) for p in os.environ.get("SC_RUST_TESTS", "").split() if "=" in p)
    rust_read = {}
    for title, job in RUST_JOBS:
        if job not in run_rows:
            lines.append(f"| {title} | **NOT RUN** | - | - | - |")
            row_verdicts[job] = "NOT RUN"
            continue
        conclusion = conclusions.get(job, "")
        verdict = {"success": "PASS", "failure": "FAIL"}.get(conclusion, "UNKNOWN")
        # Every step of the row that writes findings is expected, as expected_units expects every
        # unit of the other rows: a step sc.py rust-findings wrote no result for (it failed partway,
        # or its job's artifact never landed) reads UNKNOWN here by name, never as a row that found
        # less. A result of a step this table does not name is kept as it is.
        want_rust = [f"{j}/{step}" for j, steps in RUST_FINDING_STEPS[job] for step in steps]
        got_rust = {r["unit"]: r for r in results if r["row"] == job}
        rs = [got_rust.get(u) or result(job, u, "runner", "UNKNOWN", "-", 0,
                                        note="no result: sc.py rust-findings wrote none for this step, so what it found "
                                             "is not known (that step failed, or the summary job could not read its artifact)")
              for u in want_rust]
        rs += [r for u, r in got_rust.items() if u not in set(want_rust)]
        n = {s: sum(1 for r in rs if r["status"] == s) for s in ("PASS", "FAIL", "UNKNOWN", "NOT RUN")}
        units = (f"{n['PASS']} / - / {n['FAIL']} / {n['UNKNOWN']}" + (f" ({n['NOT RUN']} did not run)" if n["NOT RUN"] else "")
                 if rs else "-")
        lines.append(f"| {title} | **{verdict}** | {units} | {sum(len(r['failures']) for r in rs)} finding(s) | - |")
        row_verdicts[job] = verdict
        if verdict == "UNKNOWN":
            held += [f for r in rs if r["status"] in ("FAIL", "UNKNOWN") for f in r["failures"]]
        rust_read[job] = ([r["unit"] for r in rs if r["status"] in ("PASS", "FAIL")],
                          [(r["unit"], r["note"]) for r in rs if r["status"] == "UNKNOWN"])
        if verdict != "PASS":
            details.append(f"- **{title}**: {verdict}: the job's conclusion is [{conclusion or 'none'}]; "
                           "its failing tests are in that job's annotations and log")
        seen_here = [] if prev_index is None else row_first_seen(
            job, rs, prev_index, lambda r, f: finding_reading(r, job, f))
        first_seen += seen_here
        seen_said = {(e["unit"], e["who"], e["finding"]): e["previous"] for e in seen_here if e["kind"] == "failure"}
        for r in rs:
            if r["status"] in ("UNKNOWN", "NOT RUN"):
                details.append(f"- **{title}** `{r['unit']}`: {r['status']}: {r['note']}")
            for f in r["failures"]:
                details.append(f"- **{title}** `{r['unit']}`: FOUND `{f}`"
                               + (f": **first seen at this cut** ({seen_said[(r['unit'], r['who'], f)]})"
                                  if (r["unit"], r["who"], f) in seen_said else ""))
    # A planted run (the dispatch input `plant`) says so first, and whether the control caught its plant.
    plant = os.environ.get("SC_PLANT", "")
    top, caught = [], None
    if plant:
        path, text, needle = PLANTS[plant]
        v, rs = verdicts.get(plant, ("absent", []))
        # Each unit of the row must name the plant (docs: the public and the private build).
        missed = [r["unit"] for r in rs if r["status"] != "FAIL" or not any(needle in f for f in r["failures"])]
        each = ", ".join(f"`{r['unit']}`" for r in rs)
        caught = bool(rs) and not missed
        # A plant in more than one file names its place in words (rustfmt: one file per workspace).
        where = f"`{path}`" if " " not in path else path
        top += [f"**Planted run (`plant={plant}`)**: the {plant} job added `` {text} `` to {where} before it ran. "
                + (f"The control caught it: the row reads FAIL, and each of its units ({each}) names `{needle}`."
                   if caught else
                   f"**THE CONTROL FAILED**: the row reads {v}, and these units do not read FAIL naming `{needle}`: "
                   + (", ".join(f"`{u}`" for u in missed) or "the row has no unit") + "."), ""]
    # First seen at this cut: each failure the previous cut's report does not hold, at the top of the
    # summary, before the table and the standing failures below it. A report that could not be read
    # reads UNKNOWN, and says why, never as nothing first seen. On a planted run the plant must be in
    # the list (plant_first_seen): the comparison's own control.
    row_title = {k: t for t, k in ROWS + RUST_JOBS}
    plant_seen = None
    if prev_index is None:
        seen_record, blind = "UNKNOWN", []
        seen_top = ["### First seen at this cut: UNKNOWN", "",
                    f"The previous cut's report ({prev_from}) could not be read: {prev_why}. No failure below can be told "
                    "first seen or standing, so any of them may be new at this cut.", ""]
        if plant:
            plant_seen = "UNKNOWN"
    else:
        rust_seen, blind = rust_first_seen(row_verdicts, prev_rows, rust_read)
        stopped, stopped_blind = stopped_first_seen(row_verdicts, prev_rows)
        first_seen += rust_seen + stopped
        blind += stopped_blind
        seen_record = first_seen
        seen_top = [f"### First seen at this cut: {len(first_seen) or 'none'}, against {prev_from}", "",
                    "Each failure here was not in the previous cut's report; one that was is standing, and is listed "
                    "only below. A finding's line and column are not compared, so a finding that only moved is standing, "
                    "and one more of a finding is first seen. A row here that reads UNKNOWN read a verdict at the previous "
                    "cut, and its checks did not all finish at this one." if first_seen else
                    "No failure the comparison could read is new at this cut; it could not compare what is under \"Not "
                    "compared\" below, and a new failure may be there." if blind else
                    "Every failure of this run was in the previous cut's report too: none is new at this cut.", ""]
        # A NEW failure whose test had an attempt of a shape no row of the table names says so here
        # too, as its detail line does (unread_reading): NEW names the shape wherever it is shown.
        shaped = {(r["row"], r["unit"], r["who"], f) for r in results for f in r.get("failures", []) if unreadable_shape(r, f)}
        for e in first_seen[:200]:
            name = row_title[e["row"]]
            if e["kind"] == "failure":
                said = (("**NEW** (an attempt of it has a shape no row of the outcome table names, and no known-failure "
                         "entry names it, so no retry could make it KNOWN; the detail below names the shape)"
                         if (e["row"], e["unit"], e["who"], e["finding"]) in shaped else "**NEW**") if e["reading"] == "NEW" else
                        "UNKNOWN (an attempt of it has a shape no row of the outcome table names, and a known-failure "
                        "entry names it or the platform report's test list and leg disagree on it; the detail below "
                        "names the shape)" if e["reading"] == "UNKNOWN" else "KNOWN (on the known-failure list)")
                seen_top.append(f"- **{name}** `{e['unit']}` ({e['who']}): FAILED `{e['finding']}`: {said}; {e['previous']}")
            elif e["kind"] == "unit":
                seen_top.append(f"- **{name}** `{e['unit']}` ({e['who']}): {e['finding']}, none compared: {e['previous']}: "
                                + ", ".join(f"`{f}`" for f in e["failures"])
                                + (f", and {e['failed'] - len(e['failures'])} more (the list below, and sc-report's results.json)"
                                   if e["failed"] > len(e["failures"]) else ""))
            else:
                seen_top.append(f"- **{name}**: {e['finding']}; {e['previous']}"
                                + (" (its failing tests are in that job's annotations and log)"
                                   if row_verdicts.get(e["row"]) == "FAIL" else ""))
        if len(first_seen) > 200:
            seen_top.append(f"- ... and {len(first_seen) - 200} more (sc-report's verdict.json, first_seen)")
        if blind:
            seen_top += ["", "Not compared with the previous cut:", ""] + [f"- {b}" for b in blind]
        seen_top.append("")
        if plant:
            # The control reads only what first_seen holds: a failure entry naming the plant, or the
            # entry of a unit with no result at the previous cut whose named failures hold it.
            plant_rs = verdicts.get(plant, ("", []))[1]
            unseen = [r["unit"] for r in plant_rs if not any(
                e["row"] == plant and e["unit"] == r["unit"] and any(needle in f for f in (
                    [e["finding"]] if e["kind"] == "failure" else e.get("failures", []))) for e in first_seen)]
            plant_seen = bool(plant_rs) and not unseen
            seen_top += [("The plant reads first seen at this cut in each unit of its row: the comparison's control caught it."
                          if plant_seen else
                          f"**THE FIRST-SEEN CONTROL FAILED**: the plant `{needle}` does not read first seen at this cut in "
                          + (", ".join(f"`{u}`" for u in unseen) or "any unit: its row has none") + "."), ""]
    top[:0] = seen_top
    lines.append("")
    # A known entry whose test passed, or that its unit no longer has, is listed for removal, and the
    # summary fails until it is removed: the list only shrinks. An entry whose unit did not report is
    # neither: it stays, and so does a `*` entry while any unit of its row did not report. A flaky
    # entry (its reason starts `flaky: `) is not listed when its test passed. A `skips: ` entry is
    # listed when its test ran without skipping itself, or printed no skip line that starts so. A
    # builtins-lint range is listed when no fork place of its unit is in it.
    def entry_results(row, who, unit):
        if unit == "*":
            return [got.get(e) for e in exp if e[0] == row and e[2] == who], "its row"
        return [got.get((row, unit, who))], "its unit"

    stale = []
    for (row, who, unit, test), why in sorted(known.items()):
        rs, where = entry_results(row, who, unit)
        rng = lint_range(row, test)
        if not rs or any(r is None or r["status"] == "UNKNOWN" or test in r["failures"]
                         or (rng and any(in_lint_range(rng, f) for f in r["failures"])) for r in rs):
            continue
        names = {n for r in rs for n, _ in r["tests"]}
        if test in names and why.startswith("flaky: "):
            continue
        stale.append(f"- `{unit}` ({who}) `{test}`: " + ("passed" if test in names else f"holds no fork place of {where}" if rng
                                                         else f"no longer in {where}") + f" (listed for: {why})")
    for (row, who, unit, test), entries in sorted(skips.items()):
        rs, where = entry_results(row, who, unit)
        if not rs or any(r is None or (r["status"] == "UNKNOWN" and not r.get("skip_only")) or test in r["failures"]
                         for r in rs):
            continue
        names = {n for r in rs for n, _ in r["tests"]}
        printed = [line for r in rs for line in r.get("skip_lines", {}).get(test, [])]
        for pattern, why, start in entries:
            if test not in names:
                gone = f"no longer in {where}"
            elif not printed:
                gone = "ran without skipping itself"
            elif not any(pattern.match(line) for line in printed):
                gone = "printed no skip line that starts so"
            else:
                continue
            stale.append(f"- `{unit}` ({who}) `{test}`: {gone} (listed: skips `{start}`: {why})")
    if stale:
        lines.append("### Known-failure entries to remove (their test did not fail or skip itself so)")
        lines.append("")
        lines.extend(stale)
        lines.append("")
    # Each test that read ABSENT: its run-time probe recorded the line an `absent: ` entry names for its row,
    # user and unit, and it printed nothing that skips. It is counted apart, never as a pass.
    if absent_listed:
        lines.append(f"### Absent here: {len(absent_listed)} test(s) whose run-time probe found what they need missing")
        lines.append("")
        lines.append("Each line is the probe's own record, which its `absent:` entry names whole, with the runtime's source for "
                     "the absence. The cases of such a test that need what its probe found missing (the line names it) did "
                     "not run here; the test is neither passed nor failed, and a unit whose only open self-skips are such "
                     "tests reads PASS.")
        lines.append("")
        lines.extend(absent_listed)
        lines.append("")
    if details:
        lines.append("### Each failing test, each UNKNOWN and each partial pass")
        lines.append("")
        lines.extend(details[:400])
        if len(details) > 400:
            lines.append(f"- ... and {len(details) - 400} more (sc-report artifact, results.json)")
        lines.append("")
    # The units that count their findings (the builtins-lint row): its note, then the count of the
    # fork's, upstream's own and unsorted findings by lint and by file, the most of the fork's first.
    for title, key in ROWS:
        for r in verdicts.get(key, ("", []))[1]:
            b = r.get("breakdown")
            if not b:
                continue
            lines.append(f"### {title}: `{r['unit']}` read {r['status']}")
            lines.append("")
            lines.append(r["note"] or "-")
            lines.append("")
            for what, counts in (("Lint", b.get("by_lint", {})), ("File", b.get("by_file", {}))):
                if not counts:
                    continue
                ordered = sorted(counts.items(), key=lambda kv: (-kv[1][0], -kv[1][1], -kv[1][2], kv[0]))
                lines.append(f"| {what} | FAIL (the fork's) | KNOWN (upstream's own) | UNSORTED |")
                lines.append("|---|---|---|---|")
                lines.extend(f"| `{k}` | {v[0]} | {v[1]} | {v[2]} |" for k, v in ordered[:BREAKDOWN_LISTED])
                if len(ordered) > BREAKDOWN_LISTED:
                    rest = [sum(v[i] for _, v in ordered[BREAKDOWN_LISTED:]) for i in range(3)]
                    lines.append(f"| {len(ordered) - BREAKDOWN_LISTED} more | {rest[0]} | {rest[1]} | {rest[2]} |")
                lines.append("")
    # The memory bench: its exit and every line it printed (each number, each PASS and MISS), as read.
    for title, key in ROWS:
        for r in verdicts.get(key, ("", []))[1]:
            if "bench_lines" in r:
                lines.append(f"### {title}: `{r['unit']}` read {r['status']}, exit {r['exit']}")
                lines.append("")
                lines.append(r["note"] or "-")
                lines.append("")
                lines.extend(f"- `{line}`" for line in r["bench_lines"])
                if r.get("bench_stderr"):
                    lines.append("")
                    lines.append("Its stderr:")
                    lines.append("")
                    lines.extend(f"- `{line}`" for line in r["bench_stderr"])
                lines.append("")
    slow = []
    for r in results:
        for n, t in r["tests"]:
            slow.append((t, n, r["row"], r["unit"], r["who"]))
    slow.sort(reverse=True)
    lines.append("### The 20 slowest tests")
    lines.append("")
    lines.append("| Seconds | Test | Unit | User |")
    lines.append("|---|---|---|---|")
    for t, n, row, unit, who in slow[:20]:
        lines.append(f"| {t:.1f} | `{n}` | {row} `{unit}` | {who} |")
    lines.append("")
    lines.append("### Units by time")
    lines.append("")
    lines.append("| Row | Unit | User | Verdict | Seconds | Exit |")
    lines.append("|---|---|---|---|---|---|")
    for r in sorted(results, key=lambda r: -r["seconds"])[:60]:
        lines.append(f"| {r['row']} | `{r['unit']}` | {r['who']} | {r['status']} | {r['seconds']:.0f} | {r['exit']} |")
    # The verdict over the rows that ran (KNOWN counts as a pass, as the run's colour does), in one JSON
    # line that a reader can parse: the step summary's line here, and the file SC_VERDICT names, which
    # sami-checks.yml gives as the summary job's output `verdict`, a notice and sc-report's verdict.json.
    # A planted run is a control, so it fails whether or not its control caught the plant (plant_caught
    # says which). A subset run says so: only a run of every row is a pass of the cut checks. A fault
    # outranks a row that could not be read: FAIL, then UNKNOWN, then PASS, and the exit says which
    # (SUMMARY_EXIT), so that a run that could not look never exits as one that found a fault.
    not_run = [k for k in ROW_KEYS if k not in run_rows]
    shown = [v for v in row_verdicts.values() if v != "NOT RUN"]
    verdict = "FAIL" if "FAIL" in shown or stale or plant else "UNKNOWN" if "UNKNOWN" in shown else "PASS"
    record = {"commit": commit, "verdict": verdict, "subset": bool(not_run),
              "rows_run": [k for k in ROW_KEYS if k in run_rows], "rows_not_run": not_run,
              "rows": {k: row_verdicts[k] for k in ROW_KEYS if k in row_verdicts},
              "plant": plant or None, "plant_caught": caught,
              # First seen at this cut: the list of entries, or the string UNKNOWN (never an empty list)
              # when the previous cut's report could not be read, first_seen_why saying why.
              "first_seen": seen_record, "first_seen_against": prev_from, "first_seen_why": prev_why,
              "first_seen_not_compared": blind, "plant_first_seen": plant_seen,
              # The tests that read ABSENT (the section "Absent here" names each): neither passed nor failed.
              "absent": len(absent_listed)}
    line = json.dumps(record, separators=(",", ":"))
    title_of = {k: t for t, k in ROWS + RUST_JOBS}

    def named(v):
        return ", ".join(f"{title_of[k]} (`{k}`)" for k in ROW_KEYS if row_verdicts.get(k) == v)

    # The verdict is reached here. A verdict file or a summary that cannot be written does not undo a
    # fault the summary found (still FAIL, 1), and a pass that nobody can read is no pass (UNKNOWN, 2).
    unwritten = ""
    if os.environ.get("SC_VERDICT"):
        try:
            with open(os.environ["SC_VERDICT"], "w", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError as e:
            unwritten = f"the verdict file {os.environ['SC_VERDICT']} could not be written ({e})"
            if verdict == "PASS":
                verdict = record["verdict"] = "UNKNOWN"
                line = json.dumps(record, separators=(",", ":"))
            print(f"::error title=sami-checks summary::{'UNKNOWN: ' if verdict == 'UNKNOWN' else ''}{unwritten}; "
                  f"the summary exits {SUMMARY_EXIT[verdict]}", file=sys.stderr)
    code = SUMMARY_EXIT[verdict]
    if verdict == "PASS":
        said = "every row that ran passed (a KNOWN row, whose only failures are on the known-failure list, passes)."
    elif verdict == "FAIL":
        found = ([f"these rows read FAIL: {named('FAIL')}"] if "FAIL" in shown else []) \
            + ([f"{len(stale)} known-failure entr{'y is' if len(stale) == 1 else 'ies are'} to be removed"] if stale else []) \
            + (["the run is planted, and a planted run is a control, which always fails"] if plant else [])
        said = "it found a fault: " + "; ".join(found) + "." + (
            f" These rows could not be read either and read UNKNOWN: {named('UNKNOWN')}. A fault outranks a row that "
            "could not be read, so the exit is 1, not 2." if "UNKNOWN" in shown else "")
    elif "UNKNOWN" in shown:
        said = (f"it found no fault, but these rows could not be read and read UNKNOWN: {named('UNKNOWN')}." if not held else
                f"these rows could not be read and read UNKNOWN: {named('UNKNOWN')}. They list {len(held)} failure(s) "
                "beside what could not be read, each named in the list below with its reading: a fault may be among "
                "them.")
        said += (" This run did not look at everything it was to check; each reason is in the list below. 2 is not "
                 "the failure code.")
    else:
        said = f"every row that ran passed, but {unwritten}, so no reader can see this pass. 2 is not the failure code."
    top[:0] = [f"**Exit {code} ({verdict})**: {said}", ""]
    if absent_listed:
        top += [f"**Absent**: {len(absent_listed)} test(s) read ABSENT: each one's run-time probe recorded the line its "
                "`absent:` entry names, so its cases that need what the probe found missing did not run here; each is "
                "named under \"Absent here\".", ""]
    if not_run:
        top += [f"**A subset of the rows**: {len(run_rows)} of {len(ROW_KEYS)} rows ran ({', '.join(record['rows_run'])}); "
                f"the other {len(not_run)} read NOT RUN. The verdict covers only the rows that ran: this run is no pass "
                "of the cut checks, which only a run of every row gives (the push of release-candidate, or a dispatch "
                "with rows=all).", ""]
    lines[2:2] = [f"sami-checks verdict: `{line}`", ""] + top
    try:
        print("\n".join(lines))
        sys.stdout.flush()
    except OSError as e:
        if verdict == "PASS":
            verdict = record["verdict"] = "UNKNOWN"
            if os.environ.get("SC_VERDICT") and not unwritten:
                try:
                    with open(os.environ["SC_VERDICT"], "w", encoding="utf-8") as f:
                        f.write(json.dumps(record, separators=(",", ":")) + "\n")
                except OSError:
                    pass
        code = SUMMARY_EXIT[verdict]
        print(f"::error title=sami-checks summary::{'UNKNOWN: ' if verdict == 'UNKNOWN' else ''}the summary could not be "
              f"written ({e}), so the verdict reads {verdict}; the summary exits {code}", file=sys.stderr)
    return code


def summary_main(args):
    """`sc.py summary`: cmd_summary's exit. A summary that stops before its verdict (an input it
    cannot read, a result that does not parse, a fault of its own) judged no row: it says so on
    stderr and exits 2, so that 1 always means a fault it found."""
    try:
        return cmd_summary(*args)
    except SystemExit as e:
        if isinstance(e.code, str):
            print(e.code, file=sys.stderr)
        why = e.code if isinstance(e.code, str) else f"it exited {e.code}"
    except Exception as e:
        import traceback
        traceback.print_exc()
        why = f"{type(e).__name__}: {e}"
    print(f"::error title=sami-checks summary::UNKNOWN: the summary stopped before its verdict ({why}), so it judged no row",
          file=sys.stderr)
    return SUMMARY_EXIT["UNKNOWN"]


def cmd_unreadable_pass(summary_md, verdict_path, why):
    """A summary that passed, but part of whose report could not be written after it (sami-checks.yml's
    Summary step: the step summary, the job's output, results.json): no reader can rely on that pass,
    so, as cmd_summary does for its own outputs, the verdict file and summary.md read UNKNOWN. Prints
    the new exit line. A file it cannot rewrite is left as it is; the step still ends 2."""
    said = f"**Exit 2 (UNKNOWN)**: every row that ran passed, but {why}, so no reader can see this pass. 2 is not the failure code."
    line = None
    try:
        record = json.load(open(verdict_path, encoding="utf-8"))
        if record.get("verdict") == "PASS":
            record["verdict"] = "UNKNOWN"
        line = json.dumps(record, separators=(",", ":"))
        with open(verdict_path, "w", encoding="utf-8") as f:
            f.write(line + "\n")
    except (OSError, ValueError, AttributeError) as e:
        print(f"::error title=sami-checks summary::the verdict file {verdict_path} could not be made UNKNOWN ({e})", file=sys.stderr)
    try:
        lines = open(summary_md, encoding="utf-8").read().split("\n")
        lines = [said if ln.startswith("**Exit 0 (PASS)**") else
                 f"sami-checks verdict: `{line}`" if line and ln.startswith("sami-checks verdict: ") else ln for ln in lines]
        with open(summary_md, "w", encoding="utf-8") as f:
            f.write("\n".join(lines))
    except OSError as e:
        print(f"::error title=sami-checks summary::{summary_md} could not be made UNKNOWN ({e})", file=sys.stderr)
    print(said)


def selftest_in_temp(body):
    """Runs BODY in a temporary directory of its own and removes that directory however BODY ends:
    a pass, a failure (`sys.exit`), an error, or SIGTERM or SIGHUP (a cancelled CI job, `timeout`, a
    closed terminal), which for the run raise SystemExit(128 + the signal) so the removal runs; the
    old handlers come back after it. Every file the selftest writes goes under that one directory
    (each of its own `mkdtemp` calls passes `dir=`), so the one removal takes them all. A run that
    kept its directory left about 31 MB of fixtures in $TMPDIR each time. SIGKILL cannot be caught."""
    import shutil
    import signal
    import tempfile

    def stop(signum, frame):
        # A second signal while the directory is removed is ignored, so the removal finishes.
        for s in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(s, signal.SIG_IGN)
        raise SystemExit(128 + signum)

    kept = {s: signal.signal(s, stop) for s in (signal.SIGTERM, signal.SIGHUP)}
    d = None
    try:
        d = tempfile.mkdtemp(prefix="sc-selftest-")
        return body(d)
    finally:
        if d is not None:
            shutil.rmtree(d, ignore_errors=True)
        for s, h in kept.items():
            signal.signal(s, h)


def selftest():
    return selftest_in_temp(selftest_body)


def selftest_body(d):
    import contextlib
    import io
    import shutil
    import tempfile

    fails = []
    # The tested commit of the checks below that read a list by default (tree_list) is the
    # repository this script runs from: the plan job has no tree/ checkout.
    tool_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    os.environ["SC_TREE"] = tool_root

    def check(label, got, want):
        if got != want:
            fails.append(f"{label}: got {got!r}, want {want!r}")

    def lt(events, exit_code, extra=""):
        p = os.path.join(d, "lt.log")
        with open(p, "w") as f:
            f.write(extra)
            for e in events:
                f.write(json.dumps(e) + "\n")
        return parse_libtest(p, str(exit_code), 1, "set-runner", "x", "runner")

    s0 = {"type": "suite", "event": "started", "test_count": 2}
    a_s = {"type": "test", "event": "started", "name": "a"}
    a_ok = {"type": "test", "event": "ok", "name": "a", "exec_time": 0.5}
    a_slow = {"type": "test", "event": "timeout", "name": "a"}
    a_skip = {"type": "test", "event": "ok", "name": "a", "exec_time": 0.1, "stdout": "skipped: no zsh\n"}
    b_s = {"type": "test", "event": "started", "name": "b"}
    b_f = {"type": "test", "event": "failed", "name": "b", "exec_time": 2.0}
    end_ok = {"type": "suite", "event": "ok", "passed": 1, "failed": 0}
    end_f = {"type": "suite", "event": "failed", "passed": 1, "failed": 1}
    check("libtest pass", lt([s0, a_s, a_ok, end_ok], 0)["status"], "PASS")
    check("libtest pass with raw lines", lt([s0, a_s, a_ok, end_ok], 0, "a child's line\n{not json\n")["status"], "PASS")
    r = lt([s0, a_s, a_slow, a_ok, end_ok], 0)
    check("libtest 60 s warning then ok", (r["status"], r["failed"], "a" in r["note"]), ("PASS", 0, True))
    r = lt([s0, a_s, a_ok, b_s, b_f, end_f], 101)
    check("libtest fail", (r["status"], r["failures"]), ("FAIL", ["b"]))
    r = lt([s0, a_s, a_ok, b_s, {"type": "test", "event": "timeout", "name": "b"}], 124)
    check("libtest hang bound", r["status"], "UNKNOWN")
    check("libtest hang names the test past its warning", "never ended: b" in r["note"], True)
    check("libtest killed", lt([s0, a_s, a_ok, end_ok], 137)["status"], "UNKNOWN")
    check("libtest no suite end", lt([s0, a_s, a_ok], 0)["status"], "UNKNOWN")
    check("libtest nothing read", lt([], 0)["status"], "UNKNOWN")
    check("libtest exit 0 with a failure", lt([s0, a_s, a_ok, b_s, b_f, end_f], 0)["status"], "UNKNOWN")
    check("libtest no log", parse_libtest(os.path.join(d, "absent"), "0", 1, "r", "u", "w")["status"], "UNKNOWN")
    r = lt([s0, a_s, a_skip, end_ok], 0)
    check("libtest self-skip", (r["status"], r["passed"], r["self_skipped"]), ("UNKNOWN", 0, ["a"]))
    # `printed_absent` names each test whose output held an absence line, in whatever shape. A line the
    # skip reading selects makes the test a self-skip as well; one with text before the marker does not,
    # and the field is then the only reading of it (the summary makes such a unit UNKNOWN).
    ab_out = "ABSENT: core dumps: it left no core"
    r = lt([s0, a_s, dict(a_ok, stdout=ab_out), end_ok], 0)
    check("a printed absence line is in printed_absent, and is a self-skip too",
          (r["printed_absent"], r["self_skipped"]), (["a"], ["a"]))
    # A NOT-RUN line (the test's own line on stderr, past libtest's capture) that holds the absence
    # mark puts its test in printed_absent too: the test said it left something out, and nothing
    # recorded it. The control: a NOT-RUN line without the mark leaves printed_absent empty and
    # reads as it does today, a self-skip and UNKNOWN.
    nr_ab_t = "sys::spawn::unix::tests::a_probe_finds_no_core_dumps"
    nr_ab_events = [{"type": "suite", "event": "started", "test_count": 1},
                    {"type": "test", "event": "started", "name": nr_ab_t},
                    {"type": "test", "event": "ok", "name": nr_ab_t, "exec_time": 0.1},
                    {"type": "suite", "event": "ok", "passed": 1, "failed": 0}]
    nr_ab_got = {}
    for nr_ab_label, nr_ab_line in (
            ("with the mark", "NOT-RUN a_probe_finds_no_core_dumps: ABSENT: core dumps: the control left no core\n"),
            ("without it (the control)", "NOT-RUN a_probe_finds_no_core_dumps: this kernel writes no core here\n")):
        r = lt(nr_ab_events, 0, nr_ab_line)
        nr_ab_got[nr_ab_label] = (r["status"], r["self_skipped"], r["printed_absent"])
    check("a NOT-RUN line that holds the absence mark puts its test in printed_absent; one without it does not",
          nr_ab_got, {"with the mark": ("UNKNOWN", [nr_ab_t], [nr_ab_t]),
                      "without it (the control)": ("UNKNOWN", [nr_ab_t], [])})
    r = lt([s0, a_s, dict(a_ok, stdout="the probe said " + ab_out), end_ok], 0)
    check("a printed absence line with text before it is in printed_absent, and is no self-skip",
          (r["printed_absent"], r["self_skipped"], r["status"]), (["a"], [], "PASS"))
    busy_t = "sys::spawn::unix::tests::a_busy_program_runs_once_its_holder_lets_go"
    nr_s = {"type": "test", "event": "started", "name": busy_t}
    nr_ok = {"type": "test", "event": "ok", "name": busy_t, "exec_time": 0.1}
    nr_end = {"type": "suite", "event": "ok", "passed": 2, "failed": 0}
    nr_line = "NOT-RUN a_busy_program_runs_once_its_holder_lets_go: this kernel runs a program held open for writing\n"
    r = lt([s0, a_s, a_ok, nr_s, nr_ok, nr_end], 0, nr_line)
    check("a NOT-RUN line on stderr is that test's self-skip", (r["status"], r["self_skipped"]), ("UNKNOWN", [busy_t]))
    r = lt([s0, a_s, a_ok, nr_s, nr_ok, nr_end], 0, "NOT-RUN no_such_test: why\n")
    check("a NOT-RUN line that names no test is UNKNOWN", (r["status"], "no_such_test" in r["note"]), ("UNKNOWN", True))
    r = lt([s0, a_s, a_ok, nr_s, nr_ok, nr_end], 0, nr_line)
    check("a NOT-RUN line is kept as that test's skip line", r["skip_lines"].get(busy_t), [nr_line.strip()])
    # A child that shares the binary's stdout left `test x ... ` unfinished, and the next event came
    # after it on the same line (run 45287678343, pi-shell lib). The line is no line of the report
    # format, so the event is not read: the suite's own counts then say a result is missing, and
    # the unit reads UNKNOWN rather than passing on the events it could read.
    p = os.path.join(d, "glued.log")
    with open(p, "w") as f:
        f.write(json.dumps(s0) + "\n" + json.dumps(a_s) + "\n" + json.dumps(b_s) + "\nrunning 1 test\nTerminated\n"
                "test shell::tests::process_control::kill_builtin_signals_only_the_shell_at_its_own_pid ... "
                '{ "type": "test", "name": "a", "event": "ok", "exec_time": 0.013708871 }\nok\n'
                + json.dumps({"type": "test", "event": "ok", "name": "b", "exec_time": 0.1}) + "\n"
                + json.dumps({"type": "suite", "event": "ok", "passed": 2, "failed": 0}) + "\n")
    r = parse_libtest(p, "0", 1, "set-runner", "x", "runner")
    check("libtest event after a child's unfinished line is not read, and the suite counts say so",
          (r["status"], r["passed"], "the events 1" in r["note"]), ("UNKNOWN", 1, True))
    # libtest-bound.py ends the record after a stall and counts the tests libtest never reported.
    # They ran no verdict, so the unit is UNKNOWN by that count, whatever its failures say; the
    # control is the same record with none left to run.
    stall_end = {"type": "suite", "event": "failed", "passed": 1, "failed": 1, "not_run": 7}
    r = lt([s0, a_s, a_ok, b_s, b_f, stall_end], 101)
    check("a stall record that never ran 7 tests", (r["status"], "not_run=7" in r["note"]), ("UNKNOWN", True))
    r = lt([s0, a_s, a_ok, b_s, b_f, dict(stall_end, not_run=0)], 101)
    check("the same record with nothing left to run", (r["status"], r["failures"]), ("FAIL", ["b"]))
    check("a stall record whose not_run is no integer 0 (falsy values included)",
          {repr(v): (lambda r: (r["status"], f"not_run={v!r}" in r["note"]))(lt([s0, a_s, a_ok, b_s, b_f, dict(stall_end, not_run=v)], 101))
           for v in (None, False, 0.0, "", -1)},
          {repr(v): ("UNKNOWN", True) for v in (None, False, 0.0, "", -1)})
    # The suite's own end closes the record. An event after it was written by something the run
    # that wrote that end did not write with (a child replaying a record of its own, two runs'
    # logs in one file), so it is no result of this run and the unit is UNKNOWN by name. The
    # control is the same events with the unit's end last.
    end_f = {"type": "suite", "event": "failed", "passed": 1, "failed": 1}
    r = lt([s0, a_s, a_ok, b_s, b_f, end_f, {"type": "test", "event": "ok", "name": "b", "exec_time": 0.1}], 101)
    check("a test event after this unit's own end",
          (r["status"], "after this unit's own end" in r["note"], r["note"].endswith("b")), ("UNKNOWN", True, True))
    r = lt([s0, a_s, a_ok, b_s, b_f, end_f, {"type": "suite", "event": "ok", "passed": 2, "failed": 0}], 101)
    check("a second suite end after this unit's own",
          (r["status"], "a second suite end" in r["note"]), ("UNKNOWN", True))
    r = lt([s0, a_s, a_ok, b_s, b_f, end_f], 101)
    check("the same events with the unit's end last", (r["status"], r["failures"]), ("FAIL", ["b"]))

    ju = os.path.join(d, "j.xml")
    with open(ju, "w") as f:
        f.write('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="t1" time="1.5"/>'
                '<testcase classname="pi-builtins" name="t2" time="3"><failure message="x"/></testcase>'
                '<testcase name="t3" time="0"><skipped/></testcase></testsuite></testsuites>')
    r = parse_junit(ju, "100", 1, "builtins", "u", "runner", (0,), (100,))
    check("nextest fail", (r["status"], r["passed"], r["failed"], r["ignored"]), ("FAIL", 1, 1, 1))
    check("nextest error exit", parse_junit(ju, "101", 1, "b", "u", "r", (0,), (100,))["status"], "UNKNOWN")
    check("nextest no junit", parse_junit(os.path.join(d, "no.xml"), "0", 1, "b", "u", "r", (0,), (100,))["status"], "UNKNOWN")
    js = os.path.join(d, "s.xml")
    with open(js, "w") as f:
        f.write('<testsuites><testsuite name="p"><testcase classname="p" name="t1" time="1"><system-out>'
                'skipped: no reflink here\n</system-out></testcase></testsuite></testsuites>')
    r = parse_junit(js, "0", 1, "b", "u", "r", (0,), (100,))
    check("nextest self-skip", (r["status"], r["self_skipped"]), ("UNKNOWN", ["p::t1"]))
    # A row that could not check what it is for panics and says so in the payload's first line: it
    # is neither a pass nor a failure, and it keeps the self-skip's credit (the same test's pass as
    # the other user covers it). One genuine failed attempt makes the row a failure again.
    panic = "thread 'p::t1' (99) panicked at crates/pi-natives/src/ipc/unix.rs:751:29:"
    mark = f"{panic}\nUNKNOWN: as root the unlink does not fail; this row checked nothing\nstack backtrace:\n"
    late = f"{panic}\nassertion `left == right` failed\n  left: 1\n right: 2\nUNKNOWN: and this part was not checked\n"
    real = f"{panic}\nassertion failed\n"

    def nx(fn, *elements):
        p = os.path.join(d, fn)
        with open(p, "w") as f:
            f.write('<testsuites><testsuite name="p"><testcase classname="p" name="t1" time="1">'
                    + "".join(elements) + "</testcase></testsuite></testsuites>")
        return p

    def fe(text, tag="failure"):
        return f'<{tag} message="the test panicked">{text}</{tag}>'

    ju_un = nx("unchecked.xml", fe(mark))
    r = parse_junit(ju_un, "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest a row whose panic says it checked nothing",
          (r["status"], r["passed"], r["failed"], r["self_skipped"], r.get("skip_only")),
          ("UNKNOWN", 0, 0, ["p::t1"], True))
    check("  the row's own words are kept as its skip line", r["skip_lines"].get("p::t1"), [mark.splitlines()[1]])
    r = parse_junit(nx("later.xml", fe(late)), "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest a failure whose payload holds the marker on a later line",
          (r["status"], r["failed"], r["failures"], r["self_skipped"]), ("FAIL", 1, ["p::t1"], []))
    r = parse_junit(nx("mixed.xml", fe(mark), fe(real, "rerunFailure")), "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest a row that checked nothing and then failed on its retry",
          (r["status"], r["failures"], r["self_skipped"]), ("FAIL", ["p::t1"], []))
    r = parse_junit(nx("twice.xml", fe(mark), fe(mark, "rerunFailure")), "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest a row that checked nothing on every attempt",
          (r["status"], r["failed"], r["self_skipped"], [x["outcome"] for x in r["retries"]["p::t1"]]),
          ("UNKNOWN", 0, ["p::t1"], ["skip"]))
    check("nextest the exit code reads an unchecked row as the runner counted it, with both numbers",
          parse_junit(ju_un, "0", 1, "b", "u", "r", (0,), (100,))["note"],
          "exit 0 with 1 failed (1 of them checked nothing)")
    check("  a contradictory exit counts no pass for it",
          (lambda x: (x["status"], x["passed"]))(parse_junit(ju_un, "0", 1, "b", "u", "r", (0,), (100,))),
          ("UNKNOWN", 0))
    # An error raised while rerunning is an attempt that failed: the row is a failure.
    r = parse_junit(nx("rerun-error.xml", fe(mark), fe("could not complete retry", "rerunError")),
                    "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest an unchecked row whose retry raised an error",
          (r["status"], r["failures"], r["self_skipped"]), ("FAIL", ["p::t1"], []))
    # Each attempt is read on its own: a retry that checked nothing is a skip, even where an
    # earlier attempt failed and the row is a failure.
    r = parse_junit(nx("failed-then-unchecked.xml", fe(real), fe(mark, "rerunFailure")),
                    "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest a failed row records its unchecked retry as a skip",
          (r["status"], [x["outcome"] for x in r["retries"]["p::t1"]]), ("FAIL", ["skip"]))
    # The marker is read from the panic payload and from nowhere else: a line of the test's own
    # standard error that reads like one is not a reason it gave, and the known-skip entry that
    # names the real reason still matches.
    entry = {("b", "r", "u", "p::t1"): [(literal_pattern(mark.splitlines()[1]), "accepted root limit",
                                         mark.splitlines()[1])]}
    r = parse_junit(nx("noisy-unchecked.xml", fe(mark), "<system-err>UNKNOWN: an earlier diagnostic "
                       "from the child\n</system-err>"), "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest an unchecked row keeps only its payload lines as skip lines",
          r["skip_lines"].get("p::t1"), [mark.splitlines()[1]])
    check("  so its known-skip entry still matches",
          known_skip(entry, "b", "r", "u", "p::t1", r["skip_lines"].get("p::t1", [])), "accepted root limit")
    r = parse_junit(nx("repeated-marker.xml", fe(mark), f"<system-err>{mark.splitlines()[1]}\n</system-err>"),
                    "100", 1, "b", "u", "r", (0,), (100,))
    check("  a repeat of the payload line in the output is not a second skip line",
          r["skip_lines"].get("p::t1"), [mark.splitlines()[1]])
    # One table for every consumer of a test result (.github/sami/nextest_outcomes.py). Each shape
    # of it, carried by a case whose panic payload says it checked nothing: this reader reads the
    # case as the table reads the shape, so pc.py and this file cannot drift apart.
    def typed(tag, type_, text=mark):
        return f'<{tag} type="{type_}">{text}</{tag}>'

    def shaped(fn, tag, type_, text=mark, code="100"):
        els = [typed(tag, type_, text)]
        if tag.startswith("rerun"):
            els.insert(0, typed("failure", "test failure with exit code 101"))
        return parse_junit(nx(fn, *els), code, 1, "b", "u", "r", (0,), (100,))

    own_names, disagree = ("t1", "p::t1"), []
    for n, (tag, type_, _) in enumerate(OUTCOMES.SHAPES):
        got = shaped(f"shape-{n}.xml", tag, type_)
        want = OUTCOMES.reads(tag, type_, bool(unchecked_payload(tag, type_, mark, own_names)))
        reading = ("unchecked" if (got["status"], got["self_skipped"]) == ("UNKNOWN", ["p::t1"])
                   else "fail" if (got["status"], got["failures"]) == ("FAIL", ["p::t1"]) else f"{got['status']}: {got['note']}")
        if reading != ("unchecked" if want == "unchecked" else "fail"):
            disagree.append(f"<{tag}> type {type_!r}: the case reads {reading}, the table {want}")
        outcomes = [x["outcome"] for x in got["retries"].get("p::t1", [])]
        if tag.startswith("rerun") and outcomes != ["skip" if want == "unchecked" else "fail"]:
            disagree.append(f"<{tag}> type {type_!r}: the retry reads {outcomes}, the table {want}")
    check("nextest every shape of the shared table reads as the table says",
          "; ".join(disagree) or f"all {len(OUTCOMES.SHAPES)} shapes agree", f"all {len(OUTCOMES.SHAPES)} shapes agree")
    # An outcome that names a failure of its own — a timeout, a leak, a retry nextest could not run
    # to its end — is a failure whatever the panic in it says: only a plain failed attempt of the
    # test's own thread can say the test checked nothing.
    r = shaped("rerun-error-marked.xml", "rerunError", "execution failure")
    check("nextest an unchecked row whose retry raised an error that says the same",
          (r["status"], r["failures"], r["self_skipped"]), ("FAIL", ["p::t1"], []))
    r = shaped("leak-fail-marked.xml", "error", "test exited with code 0, but leaked handles so was marked failed")
    check("nextest a leak failure whose panic says it checked nothing is a failure",
          (r["status"], r["failures"], r["self_skipped"]), ("FAIL", ["p::t1"], []))
    r = shaped("timeout-marked.xml", "failure", "test timeout")
    check("nextest a timeout whose panic says it checked nothing is a failure",
          (r["status"], r["failures"], r["self_skipped"]), ("FAIL", ["p::t1"], []))
    r = shaped("retry-timeout-marked.xml", "rerunFailure", "test timeout")
    check("nextest a retry that timed out after the same payload is a failure",
          (r["status"], r["failures"], [x["outcome"] for x in r["retries"]["p::t1"]]), ("FAIL", ["p::t1"], ["fail"]))
    helper = ("thread '&lt;unnamed&gt;' (100) panicked at crates/pi-natives/src/ipc/unix.rs:10:5:\n"
              "UNKNOWN: the helper thread could not check\n")
    r = shaped("other-thread.xml", "failure", "test failure with exit code 101", helper)
    check("nextest a panic from another thread is not the test saying it checked nothing",
          (r["status"], r["failures"], r["self_skipped"]), ("FAIL", ["p::t1"], []))
    r = shaped("own-thread.xml", "failure", "test failure with exit code 101")
    check("  the control: the same payload from the test's own thread is a self-skip",
          (r["status"], r["failures"], r["self_skipped"]), ("UNKNOWN", [], ["p::t1"]))
    # The table is closed. A type no row of it names is a failure of the test — never a skip,
    # never a pass — and the unit reads UNKNOWN naming this file, the test and the type, so the
    # shape is never passed over. A type that holds a word of its own (`test infrastructure
    # failure`) is such a shape: only `test`, `benchmark` and `script` name the unit's kind.
    for type_, label in (("test fell over", "a type the table does not name"),
                         ("test infrastructure failure", "a type that reads like a plain failure")):
        r = shaped(f"unnamed-{type_.replace(' ', '-')}.xml", "failure", type_)
        check(f"nextest {label} is a failure, and the unit says UNKNOWN naming it",
              (r["status"], r["failures"], r["self_skipped"], r["passed"],
               r["note"].startswith(f"{os.path.basename(__file__)}: a result this reader has no row for: p::t1: "
                                    "nextest_outcomes.py:"), type_ in r["note"]),
              ("UNKNOWN", ["p::t1"], [], 0, True, True))
        # and keeps it against that test, so every reading published of the test says the same.
        check("  and the result keeps that shape against the test itself",
              (r["unreadable"].get("p::t1", "").startswith("nextest_outcomes.py:"), type_ in r["unreadable"].get("p::t1", "")),
              (True, True))
    # A failure the reader can read outranks a test it cannot: a unit with a failure of a named type
    # beside a test of a type no row names fails with that failure, names the other test with its
    # type, and keeps that shape against that test alone. Red before: the unit read UNKNOWN, and its
    # summary said that it found no fault. The control: the same test beside a pass alone reads UNKNOWN.
    def cases_xml(fn, cases):
        p = os.path.join(d, fn)
        with open(p, "w") as f:
            f.write('<testsuites><testsuite name="pi-builtins">' + "".join(
                f'<testcase classname="pi-builtins" name="{n}" time="1">' + "".join(
                    f"<{tag} type=\"{t}\">thread '{n}' (1) panicked at src/lib.rs:1:1:\nleft 1, right 2\n</{tag}>"
                    for tag, t in elements) + "</testcase>" for n, elements in cases) + "</testsuite></testsuites>")
        return p

    def cases_junit(fn, cases):
        return parse_junit(cases_xml(fn, cases), "100", 1, "builtins", "pi-builtins", "runner", (0,), (100,))

    named_fail, wat = [("failure", "test failure with exit code 101")], [("failure", "test wat")]
    r = cases_junit("readable-beside-unnamed.xml", [("x", named_fail), ("z", wat), ("a", [])])
    check("nextest a failure of a named type beside a test of a type no row names: the unit fails, naming that test",
          (r["status"], r["failures"], sorted(r["unreadable"]),
           r["note"].startswith(f"{os.path.basename(__file__)}: a result this reader has no row for: pi-builtins::z: "
                                "nextest_outcomes.py:") and "'test wat'" in r["note"]),
          ("FAIL", ["pi-builtins::x", "pi-builtins::z"], ["pi-builtins::z"], True))
    r = cases_junit("unnamed-beside-pass.xml", [("z", wat), ("a", [])])
    check("  the control: that test beside a pass alone reads UNKNOWN",
          (r["status"], r["failures"], sorted(r["unreadable"])), ("UNKNOWN", ["pi-builtins::z"], ["pi-builtins::z"]))
    # The unit's note names each test of a type no row names, however many. Red before: it named
    # the first six of seven. The control: six, each named.
    for n in (7, 6):
        r = cases_junit(f"unnamed-{n}.xml", [(f"t{i}", wat) for i in range(1, n + 1)] + [("a", [])])
        check("nextest the unit's note names each of seven tests of a type no row names" if n == 7
              else "  the control: six, each named",
              [i for i in range(1, n + 1) if f"pi-builtins::t{i}: nextest_outcomes.py:" in r["note"]], list(range(1, n + 1)))
    # The same closed table on the retry path: a retry whose type no row names is `unknown`, not a
    # failure the summary can lay at the test's door, and its record carries the type.
    r = shaped("unnamed-retry.xml", "rerunFailure", "test wat")
    rec = r["retries"]["p::t1"]
    check("nextest a retry of a type the table does not name reads unknown and keeps the type",
          (r["status"], [x["outcome"] for x in rec], rec[0].get("unnamed", "").startswith("nextest_outcomes.py:"),
           "no row names a <rerunFailure> of type 'test wat'" in rec[0].get("unnamed", "")),
          ("UNKNOWN", ["unknown"], True, True))
    # A test that checked nothing is no pass on any path out of the reader: the UNKNOWN paths
    # (a contradictory exit) report the same count as the normal one, and the summary's columns
    # (passed / … / skipped themselves) hold each test of the unit once.
    def mixed(fn, code):
        p = os.path.join(d, fn)
        with open(p, "w") as f:
            f.write('<testsuites><testsuite name="p"><testcase classname="p" name="t1" time="1">' + fe(mark)
                    + '</testcase><testcase classname="p" name="t2" time="1"/><testcase classname="p" name="t3" time="1"/>'
                    '<testcase classname="p" name="t4" time="1"><system-out>NOT-RUN p::t4: skipped\n</system-out>'
                    '</testcase></testsuite></testsuites>')
        return parse_junit(p, code, 1, "b", "u", "r", (0,), (100,))

    r = mixed("mixed-skips.xml", "100")
    check("nextest passed holds the plain passes alone", (r["status"], r["passed"], sorted(r["self_skipped"])),
          ("UNKNOWN", 2, ["p::t1", "p::t4"]))
    check("  and the summary's columns count each test of the unit once",
          (r["passed"] + r["failed"] + len(r["self_skipped"]), len(r["tests"])), (4, 4))
    r = mixed("mixed-skips-exit0.xml", "0")
    check("  and a contradictory exit reports the same count", (r["status"], r["passed"], r["note"]),
          ("UNKNOWN", 2, "exit 0 with 1 failed (1 of them checked nothing)"))
    r = parse_junit(nx("three-passes.xml"), "0", 1, "b", "u", "r", (0,), (100,))
    check("  the control: a report of plain passes alone counts them all", (r["status"], r["passed"], r["self_skipped"]),
          ("PASS", 1, []))
    lt_skip = os.path.join(d, "self-skip-passed.log")
    with open(lt_skip, "w") as f:
        f.write('{"type":"test","event":"started","name":"a"}\n'
                '{"type":"test","event":"ok","name":"a","stdout":"NOT-RUN a: skipped\\n"}\n'
                '{"type":"test","event":"started","name":"b"}\n{"type":"test","event":"ok","name":"b"}\n'
                '{"type":"suite","event":"ok","passed":2,"failed":0,"ignored":0,"measured":0,"filtered_out":0}\n')
    r = parse_libtest(lt_skip, "0", 1, "b", "u", "r")
    check("libtest a test that printed a skip marker and passed is no pass",
          (r["status"], r["passed"], r["self_skipped"]), ("UNKNOWN", 1, ["a"]))
    check("  and its unit's columns count each of its two tests once", r["passed"] + len(r["self_skipped"]), 2)
    r = parse_libtest(lt_skip, "101", 1, "b", "u", "r")
    check("  and a contradictory exit reports the same count", (r["status"], r["passed"], r["self_skipped"], r["note"]),
          ("UNKNOWN", 1, ["a"], "exit 101 with 0 failed"))
    lt_pass = os.path.join(d, "two-passes.log")
    with open(lt_pass, "w") as f:
        f.write('{"type":"test","event":"started","name":"a"}\n{"type":"test","event":"ok","name":"a"}\n'
                '{"type":"test","event":"started","name":"b"}\n{"type":"test","event":"ok","name":"b"}\n'
                '{"type":"suite","event":"ok","passed":2,"failed":0,"ignored":0,"measured":0,"filtered_out":0}\n')
    r = parse_libtest(lt_pass, "0", 1, "b", "u", "r")
    check("  the control: a log of plain passes alone counts them all", (r["status"], r["passed"], r["self_skipped"]),
          ("PASS", 2, []))
    # The order of the two readings inside each parser, which the blocks of this step join: a test's
    # absence record is read BEFORE the skip count leaves `passed`, so a recorded test is counted once
    # and not as a pass as well; and a case's printed absence line is read BEFORE a case that checked
    # nothing leaves the loop, so a case that panicked and printed the line is in printed_absent too.
    ab_order = os.path.join(d, "order-absent")
    os.makedirs(ab_order, exist_ok=True)
    with open(os.path.join(ab_order, "t1"), "w") as f:
        f.write("ABSENT: the capability this test needs is not on this row\n")
    r = parse_junit(nx("absent-pass.xml"), "0", 1, "b", "u", "r", (0,), (100,), absent_dir=ab_order)
    check("nextest a passing case with an absence record is counted once, not as a pass as well",
          (r["passed"], r["self_skipped"]), (0, ["p::t1"]))
    r = parse_junit(nx("absent-pass-control.xml"), "0", 1, "b", "u", "r", (0,), (100,))
    check("  the control: the same case with no record of its own is a pass", (r["passed"], r["self_skipped"]),
          (1, []))
    r = parse_junit(nx("absent-unchecked.xml", fe(mark),
                       "<system-err>ABSENT: nothing of the kind is here</system-err>"),
                    "100", 1, "b", "u", "r", (0,), (100,))
    check("nextest a case that checked nothing and printed an absence line is in printed_absent",
          (r["printed_absent"], r["self_skipped"]), (["p::t1"], ["p::t1"]))
    r = parse_junit(nx("printed-control.xml", fe(mark)), "100", 1, "b", "u", "r", (0,), (100,))
    check("  the control: the same case printing nothing is in none of it", r["printed_absent"], [])
    lt_absent = os.path.join(d, "order-absent.log")
    with open(lt_absent, "w") as f:
        f.write('{"type":"test","event":"started","name":"t1"}\n'
                '{"type":"test","event":"ok","name":"t1"}\n'
                '{"type":"suite","event":"ok","passed":1,"failed":0,"ignored":0,"measured":0,"filtered_out":0}\n')
    r = parse_libtest(lt_absent, "0", 1, "b", "u", "r", absent_dir=ab_order)
    check("libtest a passing test with an absence record is counted once, not as a pass as well",
          (r["passed"], r["self_skipped"]), (0, ["t1"]))
    r = parse_libtest(lt_absent, "0", 1, "b", "u", "r")
    check("  the control: the same log with no records named is a pass", (r["passed"], r["self_skipped"]),
          (1, []))
    jn = os.path.join(d, "n.xml")
    with open(jn, "w") as f:
        f.write('<testsuites><testsuite name="file.test.ts"><testsuite name="outer"><testcase classname="outer" '
                'name="a" time="1"><failure/></testcase><testsuite name="inner"><testcase classname="outer inner" '
                'name="b" time="1"/></testsuite></testsuite></testsuite></testsuites>')
    r = parse_junit(jn, "100", 1, "b", "u", "r", (0,), (100,))
    check("JUnit nested suites count each case once", (r["passed"], r["failed"], r["failures"]), (1, 1, ["outer::a"]))
    # nextest.sh's two passes: one report of both, and none when a pass left no report.
    jm = os.path.join(d, "merged.xml")
    r = parse_junit(jm, "100", 1, "b", "u", "r", (0,), (100,)) if junit_merge(jm, [ju, js]) == 4 else {}
    check("JUnit merge of two passes", (r.get("failures"), r.get("ignored"), r.get("self_skipped")),
          (["pi-builtins::t2"], 1, ["p::t1"]))
    try:
        junit_merge(jm, [ju, os.path.join(d, "no-pass2.xml")])
    except OSError:
        pass
    check("JUnit merge with a missing pass writes nothing", os.path.exists(jm), False)
    # A nextest unit that ran no test of its filterset (nextest_ran_nothing): the log of a workspace unit
    # of run 52560986878, a release-candidate workflow that names omp-* packages on a tree of pi-* ones.
    # It must read UNKNOWN and name what matched nothing; exit 0 and 100 with tests read as before.
    lost = ("  Extracting 112 binaries (including 3 non-test binaries), 4 build script output directories\n"
            "  error: operator didn't match any packages\n   ╭────\n"
            " 1 │ not (package(omp-shell) | package(omp-builtins))\n   ·              ────┬────\n"
            "   ·                  ╰── no packages matched this\n   ╰────\n\n"
            "  error: operator didn't match any packages\n   ╭────\n"
            " 1 │ not (package(omp-shell) | package(omp-builtins))\n"
            "   ·                                   ──────┬─────\n"
            "   ·                                         ╰── no packages matched this\n   ╰────\n\n"
            "error: failed to parse filterset\n")
    nlog = os.path.join(d, "ws.log")
    open(nlog, "w", encoding="utf-8").write(lost)

    def sc_main(*argv):
        """`sc.py ARGV...` as nextest.sh and gvisor-run.sh call it (main): its stdout."""
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            main([str(x) for x in argv])
        return buf.getvalue()

    def nextest_unit(junit, exit_code, secs, row, unit, who, log=None, then=True):
        """One nextest unit as nextest.sh and gvisor-run.sh leave it: `sc.py nextest` on JUNIT and EXIT_CODE, then
        (with THEN) `sc.py ran-nothing RESULT 0 EXIT_CODE LOG` for its run; LOG by default JUNIT's name with .log for
        .junit.xml, as both scripts name them."""
        out = tempfile.mkstemp(prefix="unit-", suffix=".json", dir=d)[1]
        open(out, "w").write(sc_main("nextest", junit, exit_code, secs, row, unit, who))
        if then:
            sc_main("ran-nothing", out, 0, exit_code, log or re.sub(r"\.junit\.xml$", ".log", junit))
        return json.load(open(out))

    r = nextest_unit(os.path.join(d, "ws-absent.junit.xml"), "94", 32, "workspace", "part 1/2", "root", nlog)
    check("nextest ran nothing: exit 94 with 0 tests reads UNKNOWN and names the filter and each package", (
        r["status"], r["passed"], "`not (package(omp-shell) | package(omp-builtins))`" in r["note"],
        "`omp-shell`, `omp-builtins`" in r["note"], r["note"].startswith("nextest exit 94 (INVALID_FILTERSET): ")),
        ("UNKNOWN", 0, True, True, True))
    # nextest.sh's own line names the filterset when nextest quotes none; the log beside the report by default.
    open(os.path.join(d, "fold.log"), "w").write(
        f"{NEXTEST_FILTERSET}(package(pi-builtins)) - (test(/x/))\n     Summary [ 1.0s] 3 tests run: 3 passed\n"
        f"{NEXTEST_FILTERSET}(package(pi-builtins)) & (test(/x/))\n     Summary [ 0.0s] 0 tests run\n"
        "error: no tests to run\n(hint: use `--no-tests` to customize)\n")
    r = nextest_unit(os.path.join(d, "fold.junit.xml"), "4", 1, "builtins", "pi-builtins", "runner")
    check("nextest ran nothing: exit 4 names the pass whose filterset matched no test, and only that pass",
          (r["status"], r["note"].count("the filterset"), "`(package(pi-builtins)) & (test(/x/))` matched no test" in r["note"]),
          ("UNKNOWN", 1, True))
    # A report beside exit 94 is not that run's (nextest 0.9.151 writes none on exit 94): the unit is no pass
    # whatever the report holds, and none of its tests counts here or covers another user's self-skip.
    jp = os.path.join(d, "p.xml")
    with open(jp, "w") as f:
        f.write('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="t1" time="1.5"/>'
                '</testsuite></testsuites>')
    r = nextest_unit(jp, "94", 1, "builtins", "pi-builtins", "runner", nlog)
    check("nextest ran nothing: exit 94 beside a passing report reads UNKNOWN and lends no test",
          (r["status"], "`omp-shell`" in r["note"], r["passed"], r["tests"], r.get("skip_only"),
           "its report lists 1 test(s), and none counts as a pass" in r["note"]), ("UNKNOWN", True, 0, [], False, True))
    check("nextest ran nothing control: exit 0 with a passing test reads PASS",
          (lambda x: (x["status"], x["passed"], x["note"]))(nextest_unit(jp, "0", 1, "builtins", "pi-builtins", "runner", nlog)),
          ("PASS", 1, ""))
    check("nextest ran nothing control: exit 100 with a failure reads FAIL",
          (lambda x: (x["status"], x["failures"]))(nextest_unit(ju, "100", 1, "builtins", "pi-builtins", "runner", nlog)),
          ("FAIL", ["pi-builtins::t2"]))
    r = nextest_unit(os.path.join(d, "none.junit.xml"), "94", 1, "builtins", "pi-builtins", "runner",
                     os.path.join(d, "no-such.log"))
    check("nextest ran nothing: an unreadable log still reads UNKNOWN and says so",
          (r["status"], "its log cannot be read" in r["note"]), ("UNKNOWN", True))
    # A retry that ran nothing (`sc.py ran-nothing RESULT N EXIT LOG` after retry N): the unit is UNKNOWN whatever
    # report it left, keeps the run's failure and its reading, and names the retry; a retry that ended is no change.
    rf = os.path.join(d, "retry-rule.json")
    for retry_exit, want in (("94", ("UNKNOWN", ["pi-builtins::t2"], 0, [], True, True)),
                             ("100", ("FAIL", ["pi-builtins::t2"], 1, ["pi-builtins::t1", "pi-builtins::t2"], False, False))):
        json.dump(nextest_unit(ju, "100", 1, "builtins", "pi-builtins", "runner", nlog), open(rf, "w"))
        said = sc_main("ran-nothing", rf, 1, retry_exit, nlog).strip()
        x = json.load(open(rf))
        check(f"nextest ran nothing: a retry that exited {retry_exit} after a run that failed",
              (said, x["failures"], x["passed"], [n for n, _ in x["tests"]], x["note"].startswith("retry 1: nextest exit 94 "),
               "`omp-shell`, `omp-builtins`" in x["note"]), want)
    # gvisor-run.sh writes the run and each retry to one log, each after its line `sami-checks attempt: REPORT`,
    # and reads the run after its retries. Each attempt's entry names only the diagnostics its own passes wrote:
    # one written by every attempt is in each entry once, and one written by retry 1 alone is only in its entry.
    glog = os.path.join(d, "gv-shared.log")
    gj = [os.path.join(d, f"gv-shared{s}.xml") for s in ("", ".retry1", ".retry2")]
    for p in gj:
        with open(p, "w") as f:
            f.write('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="a_test" time="1">'
                    '<failure message="boom"/></testcase></testsuite></testsuites>')
    shared = "`package(pi-builtins) & (test(folded_case))` matched no test"
    alone = "`package(pi-builtins) - (test(folded_case))` matched no test"
    with open(glog, "w") as f:
        for i, p in enumerate(gj):
            f.write(f"sami-checks attempt: {p}\n{NEXTEST_FILTERSET}package(pi-builtins) - (test(folded_case))\n"
                    + ("     Summary [ 0.0s] 0 tests run\nerror: no tests to run\n" if i == 1 else
                       "     Summary [ 1.0s] 1 test run: 0 passed, 1 failed\n")
                    + f"{NEXTEST_FILTERSET}package(pi-builtins) & (test(folded_case))\n     Summary [ 0.0s] 0 tests run\n"
                    "error: no tests to run\n(hint: use `--no-tests` to customize)\n")
    gr = os.path.join(d, "gv-shared.json")
    json.dump(nextest_unit(gj[0], "4", 1, "gv-builtins-runner", "pi-builtins", "runner", then=False), open(gr, "w"))
    for attempt in (1, 2, 0):
        sc_main("ran-nothing", gr, attempt, 4, glog, gj[attempt])
    x = json.load(open(gr))
    entries = x.get("ran_nothing", [])
    check("nextest ran nothing: attempts that share one log each name only their own diagnostics, each once",
          ([a for a, _ in entries], [s.count(shared) for _, s in entries], [s.count(alone) for _, s in entries],
           x.get("note", "").count(alone), x["status"]),
          ([0, 1, 2], [1, 1, 1], [0, 1, 0], 1, "UNKNOWN"))
    # An archive of a tree whose crates have other names: the set rows expect no unit, so each names why.
    bd = os.path.join(d, "build-omp")
    os.makedirs(bd, exist_ok=True)
    json.dump({"rust-binaries": {i: {"binary-id": i, "binary-path": f"/t/{i}"} for i in ("omp-shell", "omp-shell::obash")}},
              open(os.path.join(bd, "binaries-metadata.json"), "w"))
    exp_o, notes_o = expected_units(bd)
    check("an archive with no pi-shell binary: no set unit is expected, and each set row names what it holds",
          ([e for e in exp_o if e[0] in SET_ROWS], sorted({notes_o.get(k, "") for k in SET_ROWS})),
          ([], [f"the test archive holds no binary of package {PI_SHELL}; it holds 2 binary(s): "
                "omp-shell, omp-shell::obash, so the set could not run"]))
    dlog = os.path.join(d, "docs-nopkg.log")
    open(dlog, "w").write("error: package ID specification `pi-shell` did not match any packages\n")
    open(os.path.join(d, "docs-nopkg.jsonl"), "w").write("")
    r = parse_docs("public", os.path.join(d, "docs-nopkg.jsonl"), dlog, "101", 1)
    check("docs: a tree with no such package reads UNKNOWN and names it",
          (r["status"], r["note"].startswith("the tree has no package pi-shell, so nothing was documented")), ("UNKNOWN", True))
    open(os.path.join(d, "mb-nopkg.log"), "w").write("error: package ID specification `pi-shell` did not match any packages\n")
    r = parse_membench(MEMBENCH_UNIT, os.path.join(d, "mb-nopkg.out"), os.path.join(d, "mb-nopkg.err"), "-", 1, "101",
                       os.path.join(d, "mb-nopkg.log"))
    check("membench: a tree with no such package reads UNKNOWN and names it",
          (r["status"], r["note"].startswith("the tree has no package pi-shell, so the bench did not build")), ("UNKNOWN", True))
    blog = os.path.join(d, "b.log")
    with open(blog, "w") as f:
        f.write("(pass) x\n")
    check("bun without its summary line", parse_bun(ju, blog, "1", 1, "ts-small", "u")["status"], "UNKNOWN")
    with open(blog, "a") as f:
        f.write(" 1 pass\n 1 skip\n 1 fail\nRan 3 tests across 1 file. [2.00s]\n")
    check("bun fail", parse_bun(ju, blog, "1", 1, "ts-small", "u")["status"], "FAIL")
    blog2 = os.path.join(d, "b2.log")
    with open(blog2, "w") as f:
        f.write(" 2 pass\n 1 fail\nRan 3 tests across 1 file. [2.00s]\n")
    check("bun counts that differ from the JUnit report", parse_bun(ju, blog2, "1", 1, "ts-small", "u")["status"], "UNKNOWN")
    jw = os.path.join(d, "windows-skip.xml")
    with open(jw, "w") as f:
        f.write('<testsuites><testsuite name="temp-remove.test.ts"><testcase classname="d" name="a" time="0"><skipped/>'
                '</testcase><testcase classname="d" name="b" time="0"><skipped/></testcase></testsuite></testsuites>')
    wlog = os.path.join(d, "windows-skip.log")
    with open(wlog, "w") as f:
        f.write(" 0 pass\n 2 skip\n 0 fail\nRan 2 tests across 1 file. [0.10s]\n")
    check("bun on its only platform, every case skipped", parse_bun_only_here(jw, wlog, "0", 1, "windows", "u")["status"],
          "UNKNOWN")
    with open(jw, "w") as f:
        f.write('<testsuites><testsuite name="temp-remove.test.ts"><testcase classname="d" name="a" time="1"/>'
                '<testcase classname="d" name="b" time="1"/></testsuite></testsuites>')
    with open(wlog, "w") as f:
        f.write(" 2 pass\n 0 fail\nRan 2 tests across 1 file. [2.00s]\n")
    check("bun on its only platform, both cases passed", parse_bun_only_here(jw, wlog, "0", 1, "windows", "u")["status"],
          "PASS")
    # `retried` reads every case of the retry report, not the selected test alone: that retry ran
    # the whole unit, so a shape no row of the table names anywhere in it is a result of this unit
    # the reader cannot read, and the unit names that case and its type. The unit's failure of the
    # selected test, which the reader did read, outranks that case: the unit still fails, and the
    # summary reads it UNKNOWN when no failure of it reads NEW. The selected test keeps its own
    # record: a pass of its attempt is still a pass of that attempt.
    whole = os.path.join(d, "whole-unit-retry.xml")
    for type_, want in (("test wat", "UNKNOWN"), ("test failure with exit code 101", "FAIL")):
        with open(whole, "w") as f:
            f.write('<testsuites><testsuite name="pi-builtins">'
                    '<testcase classname="pi-builtins" name="t2" time="1"/>'
                    f'<testcase classname="pi-builtins" name="t1" time="1"><failure type="{type_}">'
                    "thread 't1' (1) panicked at src/lib.rs:1:1:\nleft 1, right 2\n</failure></testcase>"
                    "</testsuite></testsuites>")
        rjw = os.path.join(d, f"retry-whole-{type_.replace(' ', '-')}.json")
        json.dump(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, passed=1, failed=1,
                         failures=["pi-builtins::t2"], tests=[("pi-builtins::t1", 1.0), ("pi-builtins::t2", 1.0)]),
                  open(rjw, "w"))
        got = record_retry(rjw, "pi-builtins::t2", whole, "the whole unit again")
        back = json.load(open(rjw))
        check(f"record_retry of a whole-unit retry holding a {type_!r} on another case",
              (got, back["retries"]["pi-builtins::t2"][-1]["outcome"], back["status"],
               "pi-builtins::t1" in back["note"] and type_ in back["note"],
               type_ in back.get("unreadable", {}).get("pi-builtins::t1", "")),
              ("pass", "pass", "FAIL", want == "UNKNOWN", want == "UNKNOWN"))
    # The note names each case of the retry that the reader has no row for, however many. Red
    # before: it stopped at 400 characters, in the fourth of eight. The control: three, each named.
    for n in (8, 3):
        many = os.path.join(d, f"retry-{n}-unnamed.xml")
        with open(many, "w") as f:
            f.write('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="t2" time="1"/>' + "".join(
                f'<testcase classname="pi-builtins" name="u{i}" time="1"><failure type="test wat">no</failure></testcase>'
                for i in range(1, n + 1)) + "</testsuite></testsuites>")
        rjm = os.path.join(d, f"retry-{n}-unnamed.json")
        json.dump(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, passed=0, failed=1,
                         failures=["pi-builtins::t2"], tests=[("pi-builtins::t2", 1.0)]), open(rjm, "w"))
        record_retry(rjm, "pi-builtins::t2", many, "the whole unit again")
        back = json.load(open(rjm))
        check("record_retry names each of eight cases of a retry the reader has no row for" if n == 8
              else "  the control: three, each named",
              [i for i in range(1, n + 1) if f"pi-builtins::u{i}: nextest_outcomes.py:" in back["note"]], list(range(1, n + 1)))
    # A retry element alone, with no <failure> or <error> on its case: nextest writes a retry only
    # beside the failure it retried, so no row reads one alone, whatever its type. The case is a
    # failure, never a pass, and its unit reads UNKNOWN naming the shape; a whole-unit retry that
    # holds it on another case names it too, beside the failure of the unit it read. Red before: the
    # reader left the element out, the case read as a pass and the unit's row read KNOWN, for a
    # named type as for another.
    for type_ in ("test wat", "test failure with exit code 101"):
        with open(whole, "w") as f:
            f.write('<testsuites><testsuite name="pi-builtins">'
                    '<testcase classname="pi-builtins" name="t2" time="1"/>'
                    f'<testcase classname="pi-builtins" name="t1" time="1"><rerunFailure type="{type_}">'
                    "thread 't1' (1) panicked at src/lib.rs:1:1:\nleft 1, right 2\n</rerunFailure></testcase>"
                    "</testsuite></testsuites>")
        alone = parse_junit(whole, "100", 1, "builtins", "pi-builtins", "runner", (0,), (100,))
        check(f"nextest a <rerunFailure> of type {type_!r} alone on its case is a failure, and the unit says UNKNOWN",
              (alone["status"], alone["failures"], alone["passed"],
               "pi-builtins::t1: nextest_outcomes.py: <rerunFailure> with no <failure> or <error>" in alone["note"],
               "with no <failure> or <error>" in alone["unreadable"].get("pi-builtins::t1", "")),
              ("UNKNOWN", ["pi-builtins::t1"], 1, True, True))
        rjw = os.path.join(d, f"retry-alone-{type_.replace(' ', '-')}.json")
        json.dump(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, passed=1, failed=1,
                         failures=["pi-builtins::t2"], tests=[("pi-builtins::t1", 1.0), ("pi-builtins::t2", 1.0)]),
                  open(rjw, "w"))
        got = record_retry(rjw, "pi-builtins::t2", whole, "the whole unit again")
        back = json.load(open(rjw))
        check(f"record_retry of a whole-unit retry holding a lone <rerunFailure> of type {type_!r} on another case",
              (got, back["status"], "pi-builtins::t1" in back["note"] and "with no <failure> or <error>" in back["note"],
               "with no <failure> or <error>" in back.get("unreadable", {}).get("pi-builtins::t1", "")),
              ("pass", "FAIL", True, True))
    # The shared outcome table is cargo-nextest's vocabulary. bun writes the class of the exception
    # its test raised in `type` (AssertionError, RangeError, a driver's error class), which says
    # nothing in that vocabulary: in its report a typed <failure> is the test failing, with its
    # counts, and no type there makes a unit UNKNOWN. The control: the same element in a nextest
    # report is a type no row names, so that unit reads UNKNOWN and names it.
    bun_typed = os.path.join(d, "bun-typed.xml")
    with open(bun_typed, "w") as f:
        f.write('<testsuites name="bun test" tests="2" failures="1"><testsuite name="s" tests="2" failures="1">'
                '<testcase classname="s" name="t1" time="1"><failure type="AssertionError" '
                'message="expect(received).toBe(expected)">AssertionError: expect(received).toBe(expected)\n'
                'Expected: 1\nReceived: 0\n</failure></testcase>'
                '<testcase classname="s" name="t2" time="1"/></testsuite></testsuites>')
    blog3 = os.path.join(d, "b3.log")
    with open(blog3, "w") as f:
        f.write(" 1 pass\n 1 fail\nRan 2 tests across 1 file. [2.00s]\n")
    r = parse_bun(bun_typed, blog3, "1", 1, "ts-ca", "shard 1/10")
    check("bun names the exception class in the type: the test failed, and the counts stand",
          (r["status"], r["passed"], r["failed"], r["failures"], r["note"]), ("FAIL", 1, 1, ["s::t1"], ""))
    rn = parse_junit(bun_typed, "100", 1, "b", "u", "r", (0,), (100,))
    check("  the control: the same type in a nextest report is a shape no row names",
          (rn["status"], "AssertionError" in rn["note"]), ("UNKNOWN", True))
    # The same, for the retry the script ran itself: `sc.py retried ... other` is bun's, and the
    # default is nextest's.
    for runner, want in (("other", ("fail", "FAIL", None)), ("nextest", ("unknown", "UNKNOWN", True))):
        rjt = os.path.join(d, f"retry-bun-{runner}.json")
        json.dump(result("ts-ca", "shard 1/10", "runner", "FAIL", 1, 1, passed=1, failed=1, failures=["s::t1"],
                         tests=[("s::t1", 1.0), ("s::t2", 1.0)]), open(rjt, "w"))
        got = record_retry(rjt, "s::t1", bun_typed, "the unit again", "whole-unit", runner)
        back = json.load(open(rjt))
        last = back["retries"]["s::t1"][-1]
        check(f"record_retry of the same report as {runner}'s",
              (got, back["status"], ("AssertionError" in last["unnamed"]) if "unnamed" in last else None), want)
    check("check:ts timed out", parse_plain("124", 1, "checkts", "check:ts", blog)["status"], "UNKNOWN")
    check("check:ts could not run", parse_plain("127", 1, "checkts", "check:ts", blog)["status"], "UNKNOWN")
    check("check:ts failed", parse_plain("2", 1, "checkts", "check:ts", blog)["status"], "FAIL")
    for line, want in (("t: not run: this process cannot give a file to uid 65534", True),
                       ("fifo-case: skipped: no FIFO", True), ("skipped: bare", True),
                       ("cp --reflink=always: the host half is skipped: no reflink", True),
                       ("running 1 test", False), ("test result: ok. 1 passed", False)):
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line + "\n")), want)
    # The tree's real skip lines at run time (run 45272140047 on 509a2d77): pi-iso cow.rs:928, whose
    # case name holds ": ", and pi-shell zsh_mod_zftp.rs:352's give-up; and lines that are no marker.
    cow = [f"/dev/shm: {n}, the clone into the emptied file{w} failing: skipped, this filesystem does not clone"
           for n in ("3 bytes onto 5", "4101 bytes onto 8192") for w in ("", " and the clone back", " and both ways back")]
    zftp = "no free /etc/services port: nothing to test"
    for line in cow + [zftp, "a: b: c: d: e: f: g: h: skipped, eight prefixes"]:
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line + "\n")), True)
    for line in ("cp --reflink=always: the host half is skipped: names do not fold in /mnt/sc/tmp-root/.tmp5Dxs0i",
                 "mv: the host half is skipped: names do not fold in /mnt/sc/tmp-runner/.tmpsbHh4I",
                 "this system carries no TCP urgent data: the mark is not checked", "x: the rows are skipped"):
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line + "\n")), True)
    for line in ("the temporary directory: FICLONE says yes", "/dev/shm: FICLONE says Operation not supported (os error 95)",
                 "a: b: c: d: e: f: g: h: i: skipped, nine prefixes", "x: the test passed, it skipped nothing",
                 "x: the run was not skipped"):
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line + "\n")), False)
    # The partial-skip list: cow.rs's test passes as partial only with its witness and only those lines.
    from xml.sax.saxutils import escape
    pf = os.path.join(d, "partial.txt")
    open(pf, "w").write("p::cow\t{case}: skipped, this filesystem does not clone\t^the temporary directory: FICLONE says yes$\ttmpfs rows\n"
                        "cow\t{case}: skipped, this filesystem does not clone\t^the temporary directory: FICLONE says yes$\ttmpfs rows\n")
    witness = "the temporary directory: FICLONE says yes\n/dev/shm: FICLONE says Operation not supported (os error 95)\n"
    cow_err = witness + "\n".join(cow) + "\n"

    def jx(name, err):
        p = os.path.join(d, "cow.xml")
        with open(p, "w") as f:
            f.write(f'<testsuites><testsuite name="p"><testcase classname="p" name="{name}" time="1"><system-out>\n'
                    f'running 1 test\n\n</system-out><system-err>{escape(err)}</system-err></testcase></testsuite></testsuites>')
        r = parse_junit(p, "0", 1, "workspace", "u", "r", (0,), (100,), pf)
        return r["status"], r["self_skipped"], r["partial"]

    def lx(name, out):
        p = os.path.join(d, "cow.log")
        with open(p, "w") as f:
            for e in (s0, {"type": "test", "event": "started", "name": name},
                      {"type": "test", "event": "ok", "name": name, "exec_time": 0.1, "stdout": out}, end_ok):
                f.write(json.dumps(e) + "\n")
        r = parse_libtest(p, "0", 1, "set-runner", "u", "runner", pf)
        return r["status"], r["self_skipped"], r["partial"]

    check("JUnit: cow.rs's lines with the witness", jx("cow", cow_err), ("PASS", [], [["p::cow", 6, "tmpfs rows"]]))
    check("JUnit: cow.rs's lines without the witness", jx("cow", "\n".join(cow) + "\n"), ("UNKNOWN", ["p::cow"], []))
    check("JUnit: cow.rs's lines and one more skip line", jx("cow", cow_err + "skipped: no FIFO\n"), ("UNKNOWN", ["p::cow"], []))
    check("JUnit: cow.rs's lines in a test the list does not name", jx("other", cow_err), ("UNKNOWN", ["p::other"], []))
    check("JUnit: zftp's give-up", jx("zftp", zftp + "\n"), ("UNKNOWN", ["p::zftp"], []))
    check("libtest: cow.rs's lines with the witness", lx("cow", cow_err), ("PASS", [], [["cow", 6, "tmpfs rows"]]))
    check("libtest: cow.rs's lines without the witness", lx("cow", "\n".join(cow) + "\n"), ("UNKNOWN", ["cow"], []))
    check("libtest: zftp's give-up", lx("zftp", zftp + "\n"), ("UNKNOWN", ["zftp"], []))
    # The row jobs run `sc.py libtest` (set.sh, gvisor-run.sh) and `sc.py nextest` (nextest.sh) with no
    # list: the partial-skip list they read is the tested commit's (SC_TREE), not the dispatch branch's
    # beside this script. The same log reads a partial pass under a tree whose list names cow.rs's
    # lines, and a self-skip under one whose list does not.
    cow_cli_log = os.path.join(d, "cow-cli.log")
    with open(cow_cli_log, "w") as f:
        for e in (s0, {"type": "test", "event": "started", "name": "cow"},
                  {"type": "test", "event": "ok", "name": "cow", "exec_time": 0.1, "stdout": cow_err}, end_ok):
            f.write(json.dumps(e) + "\n")
    cow_cli = {}
    for label, partial_text in (("the tree's list names them", open(pf).read()), ("the tree's list does not", "# none\n")):
        partial_tree = tempfile.mkdtemp(prefix="partial-tree-", dir=d)
        os.makedirs(os.path.join(partial_tree, ".github", "sami-checks"))
        open(os.path.join(partial_tree, PARTIAL_SKIPS), "w").write(partial_text)
        cp = subprocess.run([sys.executable, os.path.abspath(__file__), "libtest", cow_cli_log, "0", "1", "set-runner", "u", "runner"],
                            env=dict(os.environ, SC_TREE=partial_tree), capture_output=True, text=True)
        cr = json.loads(cp.stdout) if cp.returncode == 0 else {}
        cow_cli[label] = (cr.get("status"), cr.get("partial"))
    check("libtest: the row jobs' partial-skip list is the tested commit's (SC_TREE), not the dispatch branch's", cow_cli,
          {"the tree's list names them": ("PASS", [["cow", 6, "tmpfs rows"]]), "the tree's list does not": ("UNKNOWN", [])})

    check("assign is longest-first", assign(["a", "b", "c", "d"], {"a": 100, "b": 60, "c": 50, "d": 10}, 2),
          {"a": 1, "b": 2, "c": 2, "d": 1})
    wf = os.path.join(d, "w.txt")
    with open(wf, "w") as f:
        f.write("# c\n10 x\n600 x root\n")
    check("weights per user", (read_weights(wf, "runner")["x"], read_weights(wf, "root")["x"]), (10.0, 600.0))

    # clippy, by the cut's rule against the checked-in baseline: a crate's own findings beyond the
    # baseline fail it (a new key, or a key with more places), findings within it read KNOWN, a key
    # with fewer places is listed for removal; a clean or known result needs its control caught.
    def write(name, text):
        p = os.path.join(d, name)
        with open(p, "w") as f:
            f.write(text)
        return p

    def diag(f, line, code, msg, level="error"):
        return json.dumps({"reason": "compiler-message", "message": {"message": msg, "level": level, "code": {"code": code},
                           "spans": [{"file_name": f, "line_start": line, "column_start": 5, "is_primary": True}]}}) + "\n"

    hashes = "unnecessary hashes around raw string literal"
    own_a = diag("crates/pi-vfs/src/a.rs", 3, "clippy::needless_raw_string_hashes", hashes)
    own_b = diag("crates/pi-vfs/src/a.rs", 9, "clippy::needless_raw_string_hashes", hashes)
    cast = diag("crates/pi-vfs/src/b.rs", 86, "function_casts_as_integer", "direct cast of function item into an integer")
    dep_f = diag("crates/pi-shell/src/b.rs", 1, "unused_variables", "unused variable: `x`", "warning")
    # The same place twice (a module two targets build) is one finding.
    again = own_a
    noise = '    Checking pi-vfs v0.1.0\n{"reason":"compiler-artifact"}\n' + json.dumps(
        {"reason": "compiler-message", "message": {"message": "aborting due to 2 previous errors", "code": None, "spans": []}}) + "\n"
    ctl = write("ctl.log", diag("crates/pi-vfs/src/lib.rs", 90, "unused_imports",
                                f"unused import: `std::collections::BTreeMap as {CLIPPY_CONTROL}`"))
    noctl = write("noctl.log", "    Checking pi-vfs v0.1.0\n")
    bl = write("baseline.txt", "# a comment\n"
               f"pi-vfs\tcrates/pi-vfs/src/a.rs\tclippy::needless_raw_string_hashes\t1\t{hashes}\n"
               f"pi-vfs\tcrates/pi-vfs/src/c.rs\tclippy::doc_markdown\t2\titem in documentation is missing backticks\n"
               f"pi-shell\tcrates/pi-shell/src/b.rs\tunused_variables\t1\tunused variable: `x`\n")

    # The crate's targets, as `cargo metadata --no-deps` gives them: a lib, a bin and two tests that
    # cargo tests, a bench it does not (`test` false), and a build script. An artifact or a "could
    # not compile" line of a log names one of its units; the forms below are the ones the tree's
    # pinned nightly-2026-11-08 printed for a scratch crate of these targets.
    vfs_manifest = "/t/crates/pi-vfs/Cargo.toml"

    def tgt(kind, name, test):
        return {"kind": [kind], "name": name, "src_path": f"/t/crates/pi-vfs/{name}.rs", "test": test}

    cmeta = write("clippy-metadata.json", json.dumps({"workspace_root": "/t", "packages": [{
        "name": "pi-vfs", "manifest_path": vfs_manifest, "targets": [
            tgt("lib", "pi_vfs", True), tgt("bin", "vb", True), tgt("test", "ta", True), tgt("test", "tb", True),
            tgt("bench", "bb", False), tgt("custom-build", "build-script-build", False)]}]}))

    def art(kind, name, test, manifest=vfs_manifest):
        return json.dumps({"reason": "compiler-artifact", "manifest_path": manifest, "target": {"kind": [kind], "name": name},
                           "profile": {"test": test}, "fresh": False}) + "\n"

    build_script = art("custom-build", "build-script-build", False)
    whole = (build_script + art("lib", "pi_vfs", False) + art("lib", "pi_vfs", True) + art("bin", "vb", True)
             + art("test", "ta", True) + art("test", "tb", True))

    def cl(text, ex, c=ctl, base=bl, arts=whole):
        return parse_clippy(write("c.log", arts + text), str(ex), 1, "pi-vfs", "crates/pi-vfs", c, "crates/pi-vfs/src/lib.rs", cmeta, base)

    # The baseline the clippy row judges a crate by is the tested commit's (SC_TREE: clippy.sh's
    # `sc.py clippy` names none), so a commit that adds a finding together with its baseline line
    # reads KNOWN, whatever the dispatch branch's baseline says.
    def cl_tree(baseline_text):
        t = tempfile.mkdtemp(prefix="clippy-tree-", dir=d)
        os.makedirs(os.path.join(t, ".github", "sami-checks"))
        open(os.path.join(t, CLIPPY_BASELINE), "w").write(baseline_text)
        kept = os.environ["SC_TREE"]
        os.environ["SC_TREE"] = t
        try:
            return cl(own_a, 101, base=None)["status"]
        finally:
            os.environ["SC_TREE"] = kept

    check("clippy: the baseline is the tested commit's (SC_TREE), not the dispatch branch's",
          {"its line in the tree's baseline": cl_tree(open(bl).read()), "no line in the tree's baseline": cl_tree("# none\n")},
          {"its line in the tree's baseline": "KNOWN", "no line in the tree's baseline": "FAIL"})

    r = cl(noise + dep_f + own_a + again + cast, 101)
    check("clippy: a key the baseline lacks fails, named by place and lint",
          (r["status"], r["failures"], r["baseline_fell"]),
          ("FAIL", ["crates/pi-vfs/src/b.rs:86: function_casts_as_integer: direct cast of function item into an integer"],
           [f"crates/pi-vfs/src/c.rs: clippy::doc_markdown: item in documentation is missing backticks (0 here, 2 in the baseline): delete its line"]))
    r = cl(own_a + own_b, 101)
    check("clippy: a key with more places than the baseline fails, each place named",
          (r["status"], r["failures"]),
          ("FAIL", [f"crates/pi-vfs/src/a.rs:3: clippy::needless_raw_string_hashes: {hashes} (2 here, 1 in the baseline)",
                    f"crates/pi-vfs/src/a.rs:9: clippy::needless_raw_string_hashes: {hashes} (2 here, 1 in the baseline)"]))
    r = cl(dep_f + own_a, 101)
    check("clippy: findings within the baseline read KNOWN, a fallen key listed for removal",
          (r["status"], r["failed"], len(r["baseline_fell"]), "planted control read" in r["note"]), ("KNOWN", 0, 1, True))
    check("clippy: clean with its control caught", cl(dep_f, 0)["status"], "PASS")
    check("clippy: findings within the baseline, control not caught", cl(own_a, 101, noctl)["status"], "UNKNOWN")
    check("clippy: clean with no control log", cl("", 0, os.path.join(d, "absent"))["status"], "UNKNOWN")
    check("clippy: a new finding fails even with the control not caught", cl(cast, 101, noctl)["status"], "FAIL")
    check("clippy: killed", cl(own_a, 137)["status"], "UNKNOWN")
    check("clippy: ended by its bound", "time bound" in cl("", 124)["note"], True)
    check("clippy: 101 with no finding of its own", cl(dep_f + "error: failed to run custom build command for `x`\n", 101)["status"], "UNKNOWN")
    check("clippy: a finding at exit 0 (every lint a warning) is read", cl(own_a, 0)["status"], "KNOWN")
    r = cl(diag("crates/pi-vfs/tests/ta.rs", 4, "clippy::len_zero", "length comparison to zero", "warning"), 0)
    check("clippy: a test target's finding at warn, at exit 0: FAIL, the place named",
          (r["status"], r["failures"]), ("FAIL", ["crates/pi-vfs/tests/ta.rs:4: clippy::len_zero: length comparison to zero"]))
    # A missing log is UNKNOWN by itself, at exit 0 as at 101 (at 101 another branch also gives UNKNOWN).
    for ex in ("0", "101"):
        r = parse_clippy(os.path.join(d, "absent"), ex, 1, "pi-vfs", "crates/pi-vfs", ctl, "crates/pi-vfs/src/lib.rs", cmeta, bl)
        check(f"clippy: no log, exit {ex}", (r["status"], r["note"]), ("UNKNOWN", "no log"))
    check("clippy: a crate the tree lacks", parse_clippy(ctl, "0", 1, "pi-x", "-", ctl, "-", cmeta, bl)["status"], "UNKNOWN")
    check("clippy: the short format names no lint code, so it reads nothing",
          clippy_diagnostics(write("short.log", "crates/pi-vfs/src/a.rs:3:5: error: unnecessary hashes around raw string literal\n")), ({}, []))
    # A compile error with no code (rustc gives a syntax error code=null) is a finding no baseline
    # line holds: its target was never linted, so the crate fails beside findings within the baseline.
    broken = json.dumps({"reason": "compiler-message", "message": {
        "message": "expected expression, found `;`", "level": "error", "code": None,
        "spans": [{"file_name": "crates/pi-vfs/tests/broken.rs", "line_start": 3, "column_start": 13, "is_primary": True}]}}) + "\n"
    uncoded = "crates/pi-vfs/tests/broken.rs:3: error: expected expression, found `;`"
    r = cl(noise + own_a + broken, 101)
    check("clippy: a compile error with no code fails beside findings within the baseline",
          (r["status"], r["failures"]), ("FAIL", [uncoded]))
    in_base = write("baseline-error.txt", f"pi-vfs\tcrates/pi-vfs/tests/broken.rs\terror\t1\texpected expression, found `;`\n")
    check("clippy: a compile error with no code fails even when a baseline line names it",
          cl(broken, 101, base=in_base)["failures"], [uncoded])
    warned = broken.replace('"level": "error"', '"level": "warning"')
    check("clippy: a warning with no code is no finding", clippy_diagnostics(write("w.log", warned)), ({}, []))
    # A line that looks like a cargo message and does not parse hides its finding: UNKNOWN, named.
    cut = noise + own_a + broken[:60] + "\n"
    r = cl(cut, 101)
    check("clippy: a cargo message line that does not parse", (r["status"], r["note"]),
          ("UNKNOWN", "log line(s) 11 look like cargo messages and do not parse, so their findings are unread"))
    # A fallen count names the line that replaces it.
    r = cl(own_a, 101, base=write("baseline-3.txt", f"pi-vfs\tcrates/pi-vfs/src/a.rs\tclippy::needless_raw_string_hashes\t3\t{hashes}\n"))
    check("clippy: a fallen count names its replacement line", (r["status"], r["baseline_fell"]),
          ("KNOWN", [f"crates/pi-vfs/src/a.rs: clippy::needless_raw_string_hashes: {hashes} (1 here, 3 in the baseline): its line becomes "
                     f"`pi-vfs\tcrates/pi-vfs/src/a.rs\tclippy::needless_raw_string_hashes\t1\t{hashes}` (tab-separated)"]))
    # The baseline lines a log gives (the regeneration step), read back as the same baseline.
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        clippy_baseline_lines(write("c.log", whole + noise + dep_f + own_a + own_b + again + cast + broken), "pi-vfs", "crates/pi-vfs", cmeta, bl)
    check("clippy: a regenerated baseline names a compile error in a comment, not a line",
          "# pi-vfs: a compile error, not a baseline line: crates/pi-vfs/tests/broken.rs:3: expected expression, found `;`" in buf.getvalue(), True)
    regen = write("regen.txt", buf.getvalue())
    check("clippy: regenerated baseline lines", read_clippy_baseline(regen),
          {("pi-vfs", "crates/pi-vfs/src/a.rs", "clippy::needless_raw_string_hashes", hashes): 2,
           ("pi-vfs", "crates/pi-vfs/src/b.rs", "function_casts_as_integer", "direct cast of function item into an integer"): 1})
    check("clippy: against its own regenerated baseline, a log reads KNOWN",
          cl(noise + own_a + own_b + cast, 101, base=regen)["status"], "KNOWN")
    # The units a crate's log shows linted (clippy_not_linted). cargo builds no unit whose dependency
    # did not compile: at Cut17 (run 45948734940) pi-shell's lib stopped on one lint under -D
    # warnings, cargo built none of its 71 tests nor obash, and the crate read FAIL on that one
    # finding while it listed 16 baseline lines of those tests for deletion.
    check("clippy units: the build script, the lib its tests and bin need, each target cargo tests, in cargo's words",
          clippy_units(cmeta, "pi-vfs"), (vfs_manifest, ["lib", "lib test", 'bin "vb" test', 'test "ta"', 'test "tb"', "build script"]))
    natives = write("clippy-metadata-natives.json", json.dumps({"packages": [{
        "name": "pi-natives", "manifest_path": "/t/crates/pi-natives/Cargo.toml",
        "targets": [dict(tgt("lib", "pi_natives", True), kind=["cdylib"]), tgt("example", "ex", False)]}]}))
    check("clippy units: a cdylib-only crate is its lib test; an example cargo does not test is none",
          clippy_units(natives, "pi-natives"), ("/t/crates/pi-natives/Cargo.toml", ["lib test"]))
    no_units = write("clippy-metadata-none.json", json.dumps({"packages": [
        {"name": "pi-vfs", "manifest_path": vfs_manifest, "targets": []},
        {"name": "pi-walker", "manifest_path": "/t/crates/pi-walker/Cargo.toml", "targets": [tgt("lib", "pi_walker", False)]}]}))
    check("clippy units: a package the metadata lacks, no metadata, and a package with no unit `--tests` builds",
          (clippy_units(cmeta, "pi-x"), clippy_units(os.path.join(d, "absent.json"), "pi-vfs"), clippy_units(no_units, "pi-vfs"),
           clippy_units(no_units, "pi-walker")), (None, None, None, None))
    r = parse_clippy(write("c.log", ""), "0", 1, "pi-vfs", "crates/pi-vfs", ctl, "crates/pi-vfs/src/lib.rs", no_units, bl)
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        clippy_baseline_lines(write("c.log", ""), "pi-vfs", "crates/pi-vfs", no_units, bl)
    check("clippy: a crate whose metadata names no unit reads UNKNOWN, lists no line for removal, and keeps its baseline lines",
          (r["status"], r["baseline_fell"], read_clippy_baseline(write("regen-none.txt", buf.getvalue()))),
          ("UNKNOWN", [], {k: v for k, v in read_clippy_baseline(bl).items() if k[0] == "pi-vfs"}))

    def cmsg(f, line, code, msg, kind="lib", name="pi_vfs"):
        """An error of a unit of pi-vfs as cargo gives it, with its manifest and target."""
        m = json.loads(diag(f, line, code, msg))
        m["message"]["code"] = {"code": code} if code else None
        return json.dumps(dict(m, manifest_path=vfs_manifest, target={"kind": [kind], "name": name})) + "\n"

    def stopped(unit):
        return f"error: could not compile `pi-vfs` ({unit}) due to 1 previous error\n"

    long_doc = "first doc comment paragraph is too long"
    lib_lint = cmsg("crates/pi-vfs/src/lib.rs", 12, "clippy::too_long_first_doc_paragraph", long_doc)
    skipped = "cargo did not build it: `lib` did not compile"
    bl_t = write("baseline-tests.txt", open(bl).read()
                 + "pi-vfs\tcrates/pi-vfs/tests/ta.rs\tclippy::doc_markdown\t9\titem in documentation is missing backticks\n")
    # Cut17's shape: the lib and its test stop on a lint (-D warnings); cargo builds the build script only.
    cut17 = lib_lint + stopped("lib") + "warning: build failed, waiting for other jobs to finish...\n" + lib_lint + stopped("lib test")
    lib_stopped = cl(cut17, 101, base=bl_t, arts=build_script)
    check("clippy: a lib that stops on a lint: each unit cargo skipped is named UNKNOWN, its finding still fails, no line is listed for removal",
          (lib_stopped["status"], lib_stopped["failures"], lib_stopped["not_linted"], lib_stopped["baseline_fell"],
           lib_stopped["note"].split("; ")[-2:]),
          ("FAIL", [f"crates/pi-vfs/src/lib.rs:12: clippy::too_long_first_doc_paragraph: {long_doc}"],
           [['bin "vb" test', skipped], ['test "ta"', skipped], ['test "tb"', skipped]], [],
           ["3 of 6 unit(s) of pi-vfs were not linted, each named UNKNOWN",
            "3 baseline line(s) with fewer places here are not listed for removal, as a unit not linted may hold them"]))
    mismatched = cmsg("crates/pi-vfs/src/lib.rs", 7, "E0308", "mismatched types")
    no_lints = "it did not compile (error: mismatched types), so rustc did not run all its lints"
    r = cl(mismatched + stopped("lib") + mismatched + stopped("lib test"), 101, arts=build_script)
    check("clippy: a lib that does not compile: it and each unit cargo skipped are named UNKNOWN, its error fails, no line is listed for removal",
          (r["status"], r["failures"], r["not_linted"], r["baseline_fell"]),
          ("FAIL", ["crates/pi-vfs/src/lib.rs:7: E0308: mismatched types"],
           [["lib", no_lints], ["lib test", no_lints], ['bin "vb" test', skipped], ['test "ta"', skipped], ['test "tb"', skipped]], []))
    # Another crate's artifacts (a dependency's, or a crate with the same target names) count for none of its units.
    foreign = "".join(art(k, n, t, "/t/crates/pi-walker/Cargo.toml") for k, n, t in (
        ("lib", "pi_vfs", False), ("lib", "pi_vfs", True), ("bin", "vb", True), ("test", "ta", True), ("test", "tb", True)))
    r = cl(foreign + mismatched + stopped("lib") + mismatched + stopped("lib test"), 101, arts=build_script)
    check("clippy: another crate's artifacts of the same names count for none of the crate's units",
          [u for u, _ in r["not_linted"]], ["lib", "lib test", 'bin "vb" test', 'test "ta"', 'test "tb"'])
    a_lint = cmsg("crates/pi-vfs/src/a.rs", 3, "clippy::needless_raw_string_hashes", hashes)
    r = cl(a_lint + stopped("lib") + a_lint + stopped("lib test"), 101, arts=build_script)
    check("clippy: findings within the baseline beside units not linted read UNKNOWN, not KNOWN, and list no line for removal",
          (r["status"], r["failed"], len(r["not_linted"]), r["baseline_fell"], r["note"].startswith("3 of 6 unit(s) of pi-vfs were not linted")),
          ("UNKNOWN", 0, 3, [], True))
    r = cl("error: could not compile `pi-walker` (lib) due to 2 previous errors\n", 101, arts="")
    check("clippy: a dependency that does not compile leaves every unit not linted, each named",
          (r["status"], [u for u, _ in r["not_linted"]], {w for _, w in r["not_linted"]}),
          ("UNKNOWN", ["lib", "lib test", 'bin "vb" test', 'test "ta"', 'test "tb"', "build script"],
           {"cargo did not build it: `pi-walker` (lib) did not compile"}))
    ta_lint = cmsg("crates/pi-vfs/tests/ta.rs", 4, "clippy::len_zero", "length comparison to zero", "test", "ta")
    r = cl(ta_lint + stopped('test "ta"'), 101, arts=whole.replace(art("test", "ta", True), ""))
    check("clippy: a lib that compiles with a finding in a test target: FAIL, the place named; that test, stopped on a lint, was linted",
          (r["status"], r["failures"], r["not_linted"], len(r["baseline_fell"])),
          ("FAIL", ["crates/pi-vfs/tests/ta.rs:4: clippy::len_zero: length comparison to zero"], [], 2))
    r = cl(dep_f, 0)
    check("clippy: a clean crate whose every unit was linted reads PASS and names no unit UNKNOWN", (r["status"], r["not_linted"]), ("PASS", []))
    r = cl(dep_f, 0, arts=whole.replace(art("test", "tb", True), ""))
    check("clippy: a unit the metadata names that cargo neither built nor reported is named UNKNOWN",
          (r["status"], r["not_linted"]), ("UNKNOWN", [['test "tb"', "cargo neither built it nor said that it failed"]]))
    r = cl(stopped('test "tb"'), 101, arts=whole.replace(art("test", "tb", True), ""))
    check("clippy: a unit that stopped with no error message was not linted",
          (r["status"], r["not_linted"]), ("UNKNOWN", [['test "tb"', "it did not compile (no error message), so rustc did not run all its lints"]]))
    r = parse_clippy(write("c.log", whole + dep_f), "0", 1, "pi-vfs", "crates/pi-vfs", ctl, "crates/pi-vfs/src/lib.rs", os.path.join(d, "absent.json"), bl)
    check("clippy: no metadata of the crate", (r["status"], r["note"].endswith("so what clippy linted is not known")), ("UNKNOWN", True))
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        clippy_baseline_lines(write("c.log", build_script + cut17), "pi-vfs", "crates/pi-vfs", cmeta, bl_t)
    check("clippy: a regenerated baseline of a crate not linted whole keeps its baseline lines, after a comment naming its units",
          (buf.getvalue().splitlines()[0], read_clippy_baseline(write("regen-partial.txt", buf.getvalue()))),
          ('# pi-vfs: not linted whole (3 unit(s) were not linted: bin "vb" test, test "ta", test "tb"), so its lines are the baseline\'s, unchanged',
           {k: v for k, v in read_clippy_baseline(bl_t).items() if k[0] == "pi-vfs"}))
    # Every lint is a warning (clippy.sh: --cap-lints warn), so clippy's exit no longer says that it
    # found something. Under -D warnings any lint of the crate made it exit 101, and exit 101 with no
    # finding of its own read UNKNOWN; clippy_dropped is that cross-check, message by message (coverage
    # audit, INFRA-5336, F-cut18-11). A real log gives each message its unit's manifest_path; a message
    # with none (the forms above) is the crate's by its span, and another crate's manifest is not.
    def wmsg(spans, code="clippy::needless_raw_string_hashes", text=hashes, manifest=vfs_manifest):
        return json.dumps({"reason": "compiler-message", "manifest_path": manifest, "target": {"kind": ["lib"], "name": "pi_vfs"},
                           "message": {"message": text, "level": "warning", "code": {"code": code} if code else None,
                                       "spans": spans}}) + "\n"

    def span(f, line, primary=True):
        return [{"file_name": f, "line_start": line, "column_start": 5, "is_primary": primary}]

    for what, text in (("no primary span", wmsg(span("crates/pi-vfs/src/a.rs", 3, primary=False))),
                       ("no code", wmsg(span("crates/pi-vfs/src/a.rs", 7), code=None, text="a lint whose code the log does not give")),
                       ("its place outside the crate's directory", wmsg(span("/t/target/debug/build/pi-vfs-0/out/gen.rs", 7))),
                       ("a code and no span", wmsg([], code="clippy::multiple_crate_versions", text="multiple versions for dependency `x`: 0.1.0, 0.2.0")),
                       ("no code, in a message that names no manifest", warned)):
        r = cl(text, 0)
        check(f"clippy: a warning of the crate that gives no finding ({what}), at exit 0, reads UNKNOWN",
              (r["status"], "give no finding the reader can place" in r["note"]), ("UNKNOWN", True))
    r = cl(wmsg(span("crates/pi-shell/src/b.rs", 1), code="unused_variables", text="unused variable: `x`",
                manifest="/t/crates/pi-shell/Cargo.toml"), 0)
    check("clippy: another crate's warning, by its manifest, is not the crate's: PASS with its control caught", r["status"], "PASS")

    # The platform rows: the platform checks' own report, read per platform.
    commit = "c" * 40
    pc = os.path.join(d, "pc")
    rep = os.path.join(pc, "pc-report")
    leg = os.path.join(pc, "pc-results-macos-head-user-1")
    os.makedirs(rep)
    os.makedirs(leg)

    def pc_report(head, verdicts):
        write("pc/pc-report/summary.md", f"| what | commit |\n|---|---|\n| head | `{head}` |\n| base | `-` |\n")
        write("pc/pc-report/verdicts.tsv", "platform\ttree\tuser\tverdict\n" + "".join(f"{p}\thead\tuser\t{v}\n" for p, v in verdicts))

    write("pc/pc-report/tests.tsv", "platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n"
          "macos\thead\tuser\tpi-shell\ta::x\tPASS\t1/1\t0\t0\t0\t0\nmacos\thead\tuser\tpi-shell\ta::y\tTIMEOUT\t0/1\t0\t0\t1\t0\n")
    write("pc/pc-results-macos-head-user-1/meta.env", "platform=macos\ntree=head\nwho=user\nleg=1\nrun_exit=100\nrun_seconds=2220\n")
    pc_report(commit, [("macos", "TIMEOUT (1 past the time bound: pi-shell a::y) run=2 ignored=1")])
    got = {r["row"]: r for r in platform_results(pc, commit)}
    check("platform timeout reads FAIL with its test named",
          (got["macos"]["status"], got["macos"]["failures"], got["macos"]["passed"], got["macos"]["ignored"], got["macos"]["seconds"]),
          ("FAIL", ["pi-shell::a::y (TIMEOUT)"], 1, 1, 2220.0))
    check("platform the report gives no verdict for", got["windows"]["status"], "UNKNOWN")
    # A platform whose head build failed: its UNKNOWN names the first compiler error.
    os.makedirs(os.path.join(pc, "pc-build-windows-head"))
    write("pc/pc-build-windows-head/build.env", "sha=x\nexit=101\nseconds=898\n")
    write("pc/pc-build-windows-head/build-head.log", "   Compiling pi-shell v1.0.0\r\nerror[E0063]: missing field `on_busy`\r\n"
          "   --> crates\\pi-shell\\src\\sys\\spawn\\windows\\tests.rs:688:11\r\nerror: could not compile `pi-shell`\r\n")
    note = {r["row"]: r for r in platform_results(pc, commit)}["windows"]["note"]
    check("platform build failure named", "failed (exit 101): error[E0063]: missing field `on_busy` at crates\\pi-shell\\src\\sys\\spawn\\windows\\tests.rs:688:11" in note, True)
    pc_report(commit, [("macos", "UNKNOWN (no test list: no archive) run=? ignored=?")])
    check("platform UNKNOWN verdict", platform_results(pc, commit)[0]["status"], "UNKNOWN")
    pc_report(commit, [("macos", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0")])
    check("platform PASS beside a test that did not pass", platform_results(pc, commit)[0]["status"], "UNKNOWN")
    pc_report("d" * 40, [("macos", "TIMEOUT (1 past the time bound: pi-shell a::y) run=2 ignored=1")])
    check("platform report of another commit", {r["status"] for r in platform_results(pc, commit)}, {"UNKNOWN"})
    check("no platform report", {r["status"] for r in platform_results(os.path.join(d, "nopc"), commit)}, {"UNKNOWN"})
    # The platform's clippy verdict (the read-limit gate linted for that platform) beside its tests.
    def pc_clippy(name, test_line, test_verdict, clippy_line, findings=None):
        for sub in ("pc-report", "pc-build-macos-head"):
            os.makedirs(os.path.join(d, name, sub), exist_ok=True)
        write(f"{name}/pc-report/summary.md", f"| what | commit |\n|---|---|\n| head | `{commit}` |\n")
        write(f"{name}/pc-report/verdicts.tsv", f"platform\ttree\tuser\tverdict\nmacos\thead\tuser\t{test_line}\n"
              + (f"macos\thead\tclippy\t{clippy_line}\n" if clippy_line else ""))
        write(f"{name}/pc-report/tests.tsv", "platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n"
              f"macos\thead\tuser\tpi-shell\ta::x\tPASS\t1/1\t0\t0\t0\t0\nmacos\thead\tuser\tpi-shell\ta::y\t{test_verdict}\t1/1\t0\t0\t0\t0\n")
        if findings is not None:
            write(f"{name}/pc-build-macos-head/clippy-head.txt", "".join(f + "\n" for f in findings))
        r = {x["row"]: x for x in platform_results(os.path.join(d, name), commit)}["macos"]
        return r["status"], r["failures"], r["passed"], r["note"]

    tests_pass, tests_fail = "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0"
    clippy_pass = "PASS (no clippy::disallowed_methods; linted: pi-builtins lib; pi-shell lib)"
    clippy_fail = "FAIL (1 clippy::disallowed_methods: crates/pi-shell/src/sys/w.rs:12:5: ...)"
    finding = "crates/pi-shell/src/sys/w.rs:12:5: clippy::disallowed_methods: use of a disallowed method `std::fs::read`"
    named = "crates/pi-shell/src/sys/w.rs:12: clippy::disallowed_methods: use of a disallowed method `std::fs::read`"
    check("platform: tests and clippy pass", pc_clippy("pcc1", tests_pass, "PASS", clippy_pass)[:3], ("PASS", [], 2))
    check("platform: a clippy finding beside passing tests fails it, named as the clippy row names one",
          pc_clippy("pcc2", tests_pass, "PASS", clippy_fail, [finding])[:3], ("FAIL", [named], 2))
    got = pc_clippy("pcc3", tests_pass, "PASS", None)
    check("platform: no clippy verdict beside passing tests", (got[0], "gives 0 clippy verdicts for the head on macos" in got[3]), ("UNKNOWN", True))
    got = pc_clippy("pcc4", tests_pass, "PASS", "UNKNOWN (not linted: pi-shell lib (stopped by an error))")
    check("platform: a clippy that did not lint beside passing tests", (got[0], "clippy: UNKNOWN (not linted: pi-shell lib" in got[3]), ("UNKNOWN", True))
    got = pc_clippy("pcc5", tests_pass, "PASS", clippy_fail, [])
    check("platform: a clippy FAIL that names no finding", (got[0], "names no finding" in got[3]), ("UNKNOWN", True))
    check("platform: a test failure beside a clippy that did not lint stays FAIL",
          pc_clippy("pcc6", tests_fail, "FAIL", "UNKNOWN (no clippy record: clippy did not run)")[:3], ("FAIL", ["pi-shell::a::y"], 1))
    check("platform: a test failure and a clippy finding are both named",
          pc_clippy("pcc7", tests_fail, "FAIL", clippy_fail, [finding])[:3], ("FAIL", ["pi-shell::a::y", named], 1))
    write("pcc7/pc-report/verdicts.tsv", f"platform\ttree\tuser\tverdict\nmacos\thead\tclippy\t{clippy_fail}\n")
    r = {x["row"]: x for x in platform_results(os.path.join(d, "pcc7"), commit)}["macos"]
    check("platform: a clippy finding where the tests gave no verdict", (r["status"], r["failures"]), ("FAIL", [named]))

    # The rustfmt row: one workspace's `cargo fmt --all --check -v`, in the shape cargo prints it (the
    # target roots, the rustfmt command, then `Diff in` and the lines of each place).
    ftree = os.path.join(d, "ftree")
    os.makedirs(os.path.join(ftree, "sdk", "w"))
    for m in ("Cargo.toml", "sdk/w/Cargo.toml"):
        open(os.path.join(ftree, m), "w").write("[workspace]\n")
    roots = f'[lib (2024)] "{ftree}/sdk/w/src/lib.rs"\n[test (2024)] "{ftree}/sdk/w/tests/t.rs"\n'
    roots += f"rustfmt --edition 2024 --check {ftree}/sdk/w/src/lib.rs {ftree}/sdk/w/tests/t.rs\n"
    wrap = (f"Diff in {ftree}/sdk/w/src/a.rs:476:\n \t\t}},\n-\t\t// A comment past eighty columns, which `rustfmt` wraps.\n"
            "+\t\t// A comment past eighty columns, which `rustfmt`\n+\t\t// wraps.\n \t\tx();\n")
    added = f"Diff in {ftree}/sdk/w/tests/t.rs:9:\n fn a() {{}}\n+\n fn b() {{}}\n"
    blank = f"Diff in {ftree}/sdk/w/tests/t.rs:20:\n fn c() {{}}\n-\n-\n fn d() {{}}\n"
    unclosed = "error: this file contains an unclosed delimiter\n --> sdk/w/src/b.rs:1:12\n"
    unresolved = f"Error writing files: failed to resolve mod `gone`: {ftree}/sdk/w/src/gone.rs does not exist\n"
    # Two changes with fewer than three unchanged lines between them: one block, two places, each at
    # its own line of the file as it is (the block's number is that of its first line).
    two = (f"Diff in {ftree}/sdk/w/src/lib.rs:1:\n-// a comment past eighty columns\n+// a comment past\n+// eighty columns\n"
           " fn x() {}\n-fn sc_rustfmt_plant(){}\n+fn sc_rustfmt_plant() {}\n")
    crlf = f"Incorrect newline style in {ftree}/sdk/w/src/c.rs\n"

    # The same check at the upstream base runs under a tree of its own and names each file it checked
    # (rustfmt's own -v); the fork's diff from the base maps the tree's lines to the base's. By default
    # the base checked only lib.rs, which it has, and is formatted, and the fork changed nothing: a
    # place in a file the base lacks is then a fork change's.
    fbase = os.path.join(d, "fbase")
    os.makedirs(os.path.join(fbase, "sdk", "w", "src"))
    for m in ("Cargo.toml", "sdk/w/Cargo.toml", "sdk/w/src/lib.rs"):
        open(os.path.join(fbase, m), "w").write("[workspace]\n")
    bsha = "e" * 40
    at_b = "the upstream base `eeeeeeeeeeee`"

    def checked(*paths, config=None):
        """rustfmt's -v for the files it checked, after the config it took for their target root."""
        used = f"Using rustfmt config file {ftree}/{config} for {ftree}/sdk/w/src/lib.rs\n" if config else ""
        return used + "".join(f"Formatting {ftree}/{p}\n" for p in paths)

    def diff(*files, only=False):
        """rustfmt.sh's record of the fork's changes: a `### <path>` line and its hunk headers per file.
        Every file the tests use is in it, with no hunk (the fork left it) unless given here; ONLY
        names just the files given."""
        given = dict(files)
        every = list(given) if only else ["sdk/w/src/a.rs", "sdk/w/src/lib.rs", "sdk/w/src/c.rs", "sdk/w/tests/t.rs"]
        return "".join(f"### {p}\n" + "".join(f"{h}\n" for h in given.get(p, [])) for p in every)

    def fr(text, ex, unit="sdk/w/Cargo.toml", base=roots + checked("sdk/w/src/lib.rs"), bex="0", sha=bsha, fork=None, nofork=False):
        fork_path = os.path.join(d, "absent.diff") if nofork else write("fork.diff", diff() if fork is None else fork)
        return parse_rustfmt(unit, write("fmt.log", text), str(ex), 2, ftree, write("fmt-base.log", base.replace(ftree, fbase)),
                             str(bex), fbase, sha, fork_path)

    def fm(text, ex, unit="sdk/w/Cargo.toml", **kw):
        r = fr(text, ex, unit, **kw)
        return r["status"], r["failures"], r["note"]

    def told(fork, upstream, unsorted=0):
        return (f"{fork} a fork change's, {upstream} upstream's own (the same run fails at {at_b} on the lines the fork left as "
                "they are)" + (f", {unsorted} unsorted" if unsorted else ""))

    wrapped = "sdk/w/src/a.rs:477: // A comment past eighty columns, which 'rustfmt' wraps."
    check("rustfmt: formatted", fm(roots, 0), ("PASS", [], "2 target root(s), formatted"))
    check("rustfmt: formatted needs no read of the upstream base",
          parse_rustfmt("sdk/w/Cargo.toml", write("fmt.log", roots), "0", 2, ftree)["status"], "PASS")
    check("rustfmt: each place named by path, line and the first line it rewrites, once",
          fm(roots + wrap + added + blank + wrap, 1),
          ("FAIL", [wrapped, "sdk/w/tests/t.rs:10: adds a blank line", "sdk/w/tests/t.rs:21: removes a blank line"],
           f"3 place(s) in 2 file(s) rustfmt would change, from 2 target root(s): {told(3, 0)}"))
    # The line mapping: a hunk that adds lines shifts the lines after it; one that only removes
    # lines sits after its line; a changed or added line maps to none.
    check("rustfmt: the fork's lines mapped to the base's",
          [base_line([(10, 0, 11, 176), (300, 3, 475, 0), (500, 1, 673, 2)], n) for n in (10, 11, 186, 187, 475, 476, 672, 673, 675)],
          [10, None, None, 11, 299, 303, 499, None, 501])
    open(os.path.join(fbase, "sdk", "w", "src", "a.rs"), "w").write("x\n")
    shifted = diff(("sdk/w/src/a.rs", ["@@ -10,0 +11,176 @@"]))
    moved = wrap.replace("a.rs:476:", "a.rs:300:")
    at_base = roots + checked("sdk/w/src/a.rs", "sdk/w/src/lib.rs") + moved
    r = fr(roots + wrap, 1, base=at_base, bex="1", fork=shifted)
    check("rustfmt: a run on lines the fork left as they are, failing at their line in the base, is upstream's own (KNOWN)",
          (r["status"], r["failures"], r["upstream_places"], r["upstream_base"], r["note"]),
          ("KNOWN", [], [wrapped], bsha, f"1 place(s) in 1 file(s) rustfmt would change, from 2 target root(s), each upstream's "
                                         f"own: the same run fails at {at_b} on the lines the fork left as they are"))
    r = fr(roots + wrap + two, 1, base=at_base, bex="1", fork=shifted)
    check("rustfmt: a run the base does not fail on lines the fork left is a fork change's (its config or context), beside upstream's own",
          (r["status"], r["failures"], r["upstream_places"]),
          ("FAIL", ["sdk/w/src/lib.rs:1: // a comment past eighty columns", "sdk/w/src/lib.rs:3: fn sc_rustfmt_plant(){}"], [wrapped]))
    copy = wrap.replace("a.rs:476:", "a.rs:899:")
    r = fr(roots + wrap + copy, 1, base=at_base, bex="1", fork=diff(("sdk/w/src/a.rs", ["@@ -10,0 +11,176 @@", "@@ -700,0 +877,30 @@"])))
    check("rustfmt: a copy of upstream's run on lines the fork added is a fork change's",
          (r["status"], r["failures"], r["upstream_places"]),
          ("FAIL", ["sdk/w/src/a.rs:900: // A comment past eighty columns, which 'rustfmt' wraps."], [wrapped]))
    # The fork fixed upstream's run (base line 477) and wrote the same run on a line it added: no
    # count may let the second hide behind the first.
    r = fr(roots + wrap.replace("a.rs:476:", "a.rs:599:"), 1, base=roots + checked("sdk/w/src/a.rs") + wrap, bex="1",
           fork=diff(("sdk/w/src/a.rs", ["@@ -477 +477,2 @@", "@@ -598,0 +600 @@"])))
    check("rustfmt: upstream's run fixed and the same run written on a fork line is a fork change's",
          (r["status"], r["failures"], r["upstream_places"]),
          ("FAIL", ["sdk/w/src/a.rs:600: // A comment past eighty columns, which 'rustfmt' wraps."], []))
    r = fr(roots + wrap, 1, base=roots + checked("sdk/w/src/a.rs") + wrap.replace("eighty columns", "eighty-one columns"), bex="1")
    check("rustfmt: another run at the base's line is no match", (r["status"], r["upstream_places"]), ("FAIL", []))
    r = fr(roots + wrap, 1, base=roots + checked("sdk/w/src/lib.rs"), bex="0")
    check("rustfmt: a place in a file the base has but did not check is unsorted (UNKNOWN)",
          (r["status"], r["failures"], r["unsorted_places"], r["note"]),
          ("UNKNOWN", [], [wrapped + " (the upstream base's run did not check sdk/w/src/a.rs)"],
           f"1 place(s) in 1 file(s) rustfmt would change, from 2 target root(s): {told(0, 0, 1)}"))
    r = fr(roots + wrap + two, 1, base=roots + checked("sdk/w/src/lib.rs"), bex="0")
    check("rustfmt: a fork change's place fails beside an unsorted one, each listed",
          (r["status"], len(r["failures"]), len(r["unsorted_places"])), ("FAIL", 2, 1))
    # Forbidden line endings: upstream's own only when each line that has them maps to a base line
    # that has them, each side's lines read by the newline_style of the config its run reported for
    # the file's target root (none here: rustfmt's default, Auto).
    def crlf_run(config=None):
        return roots + checked("sdk/w/src/c.rs", config=config) + crlf

    for root, body in ((ftree, b"a\nb\r\nc\n"), (fbase, b"a\nb\r\nc\n")):
        os.makedirs(os.path.join(root, "sdk", "w", "src"), exist_ok=True)
        open(os.path.join(root, "sdk", "w", "src", "c.rs"), "wb").write(body)
    at_base_crlf = crlf_run()
    r = fr(crlf_run(), 1, base=at_base_crlf, bex="1")
    check("rustfmt: forbidden line endings on lines the fork left, as at the base", (r["status"], r["upstream_places"]),
          ("KNOWN", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style)"]))
    open(os.path.join(fbase, "sdk", "w", "src", "c.rs"), "wb").write(b"a\r\nb\nc\n")
    r = fr(crlf_run(), 1, base=at_base_crlf, bex="1", fork=diff(("sdk/w/src/c.rs", ["@@ -1 +1 @@", "@@ -2 +2 @@"])))
    check("rustfmt: upstream's forbidden line ending fixed and another written: a fork change's", (r["status"], r["failures"]),
          ("FAIL", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style)"]))
    r = fr(roots + crlf, 1, base=at_base_crlf, bex="1")
    check("rustfmt: line endings in a file the tree's run named no config for are unsorted", (r["status"], r["unsorted_places"]),
          ("UNKNOWN", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style) (the tree's run named no config for "
                       "sdk/w/src/c.rs)"]))
    # The fork's newline_style differs from the base's: the tree's forbidden endings are read by the
    # tree's style (Windows: a bare LF), the base's by its own (Auto: the first line's).
    open(os.path.join(ftree, "sdk", "w", "rustfmt.toml"), "w").write('newline_style = "Windows"\n')
    open(os.path.join(ftree, "sdk", "w", "src", "c.rs"), "wb").write(b"a\nb\n")
    open(os.path.join(fbase, "sdk", "w", "src", "c.rs"), "wb").write(b"a\r\nb\n")
    r = fr(crlf_run("sdk/w/rustfmt.toml"), 1, base=at_base_crlf, bex="1", fork=diff(("sdk/w/src/c.rs", ["@@ -1 +1 @@"])))
    check("rustfmt: line endings the fork's newline_style forbids on a line it changed: a fork change's", (r["status"], r["failures"]),
          ("FAIL", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style)"]))
    os.remove(os.path.join(ftree, "sdk", "w", "rustfmt.toml"))
    # The source is unchanged and mixed; the base's config says Unix, so its forbidden line is the
    # CR LF one (2). A fork config read as TOML (single-quoted) saying Windows forbids the bare LF one
    # (1), which the base allows: a fork change's. A config nearer the file than the one rustfmt
    # reported for its target root is not rustfmt's, so the root's Unix reads as the base's: KNOWN.
    open(os.path.join(fbase, "sdk", "w", "rustfmt.toml"), "w").write('newline_style = "Unix"\n')
    for root in (ftree, fbase):
        open(os.path.join(root, "sdk", "w", "src", "c.rs"), "wb").write(b"a\nb\r\n")
    unix_base = crlf_run("sdk/w/rustfmt.toml")
    open(os.path.join(ftree, "sdk", "w", "rustfmt.toml"), "w").write("newline_style = 'Windows'\n")
    r = fr(crlf_run("sdk/w/rustfmt.toml"), 1, base=unix_base, bex="1")
    check("rustfmt: the fork's newline_style read as TOML (single-quoted): a fork change's", (r["status"], r["failures"]),
          ("FAIL", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style)"]))
    open(os.path.join(ftree, "sdk", "w", "rustfmt.toml"), "w").write('newline_style = "Unix"\n')
    open(os.path.join(ftree, "sdk", "w", "src", "rustfmt.toml"), "w").write('newline_style = "Windows"\n')
    r = fr(crlf_run("sdk/w/rustfmt.toml"), 1, base=unix_base, bex="1")
    check("rustfmt: the config rustfmt reported for the target root, not one nearer the file", (r["status"], r["upstream_places"]),
          ("KNOWN", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style)"]))
    os.remove(os.path.join(ftree, "sdk", "w", "src", "rustfmt.toml"))
    open(os.path.join(ftree, "sdk", "w", "rustfmt.toml"), "w").write("newline_style = Windows\n")
    r = fr(crlf_run("sdk/w/rustfmt.toml"), 1, base=unix_base, bex="1")
    check("rustfmt: a config that is no TOML leaves line endings unsorted",
          (r["status"], len(r["unsorted_places"]), "rustfmt.toml could not be read as TOML" in "".join(r["unsorted_places"])),
          ("UNKNOWN", 1, True))
    os.remove(os.path.join(ftree, "sdk", "w", "rustfmt.toml"))
    os.remove(os.path.join(fbase, "sdk", "w", "rustfmt.toml"))
    open(os.path.join(ftree, "sdk", "w", "src", "c.rs"), "wb").write(b"a\nb\n")
    r = fr(crlf_run(), 1, base=at_base_crlf, bex="1")
    check("rustfmt: a line-ending report with no line of the file it can place is unsorted",
          (r["status"], r["unsorted_places"]),
          ("UNKNOWN", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style) (no line of sdk/w/src/c.rs has an ending its "
                       "newline_style (Auto) forbids)"]))
    two_runs = (f"rustfmt --edition 2024 -v --check {ftree}/sdk/w/src/lib.rs\nUsing rustfmt config file {ftree}/x.toml for "
                f"{ftree}/sdk/w/src/lib.rs\nFormatting {ftree}/sdk/w/src/a.rs\nrustfmt --edition 2021 -v --check {ftree}/sdk/w/src/b.rs\n"
                f"Formatting {ftree}/sdk/w/src/b.rs\n")
    check("rustfmt: each file's config is its own invocation's, none when that one named none",
          read_rustfmt(write("fmt-two.log", two_runs), ftree)[3], {"sdk/w/src/a.rs": f"{ftree}/x.toml", "sdk/w/src/b.rs": None})
    open(os.path.join(ftree, "sdk", "w", "src", "c.rs"), "wb").write(b"a\nb\r\nc\n")
    r = fr(roots + wrap, 1, base=at_base, bex="1", fork=diff(("sdk/w/src/lib.rs", []), only=True))
    check("rustfmt: a place in a file the fork's diff does not name is unsorted",
          (r["status"], r["unsorted_places"]), ("UNKNOWN", [wrapped + " (no diff of sdk/w/src/a.rs from the upstream base)"]))
    # A run the base passes on lines the fork left, in a file with items rustfmt skips there: the
    # base's check did not read those items, so the run is unsorted, not the fork's.
    open(os.path.join(fbase, "sdk", "w", "src", "a.rs"), "w").write("#[rustfmt::skip]\nfn x() {}\n")
    r = fr(roots + wrap, 1, base=roots + checked("sdk/w/src/a.rs"), bex="0")
    check("rustfmt: a run on unchanged lines in a base file with skipped items is unsorted",
          (r["status"], r["unsorted_places"]),
          ("UNKNOWN", [wrapped + " (the upstream base's sdk/w/src/a.rs has items rustfmt skips, which its check did not read)"]))
    open(os.path.join(fbase, "sdk", "w", "src", "a.rs"), "w").write("x\n")
    open(os.path.join(fbase, "sdk", "w", "src", "a.rs"), "w").write("#[rustfmt :: skip]\nfn x() {}\n")
    r = fr(roots + wrap, 1, base=roots + checked("sdk/w/src/a.rs"), bex="0")
    check("rustfmt: a skip attribute spelled with spaces is a skip", r["status"], "UNKNOWN")
    open(os.path.join(fbase, "sdk", "w", "src", "a.rs"), "w").write("x\n")
    marked = "".join(line + ("⏎" if line[:1] in " -+" else "") + "\n" for line in wrap.splitlines())
    check("rustfmt: the ⏎ rustfmt's -v ends each diff line with is read away",
          fm(roots + marked, 1, base=roots + checked("sdk/w/src/a.rs"))[1], [wrapped])
    check("rustfmt: a workspace the upstream base lacks", fm(roots + wrap, 1, bex="absent"),
          ("FAIL", [wrapped], f"1 place(s) in 1 file(s) rustfmt would change, from 2 target root(s), each a fork change's: "
                              f"{at_b} has no sdk/w/Cargo.toml"))
    unsorted = f"1 place(s) in 1 file(s) rustfmt would change, from 2 target root(s), none sorted into upstream's own or the fork's: "
    r = parse_rustfmt("sdk/w/Cargo.toml", write("fmt.log", roots + wrap), "1", 2, ftree,
                      write("setup.log", "Cloning\nfatal: unable to access 'https://github.com/can1357/oh-my-pi.git/'\n"), "-", "-", "-")
    check("rustfmt: places with no upstream base set up", (r["status"], r["failures"], len(r["unsorted_places"]), r["note"]),
          ("UNKNOWN", [], 1, unsorted + "the upstream base could not be read (it was not set up: fatal: unable to access "
                                       "'https://github.com/can1357/oh-my-pi.git/')"))
    for label, base, bex, nofork, why in (
            ("killed", at_base, "137", False, "exit 137: the time bound or a signal ended it"),
            ("an error line", roots + checked("sdk/w/src/a.rs") + unclosed, "1", False,
             "rustfmt could not read every file there: error: this file contains an unclosed delimiter"),
            ("no target root", "", "0", False, "cargo fmt listed no target root there"),
            ("no file named as checked", roots, "0", False, "its run named no file it checked (rustfmt's own -v)"),
            ("exit 1 with no place", roots + checked("sdk/w/src/a.rs"), "1", False, "exit 1 with 0 place(s) there"),
            ("exit 0 with a place", at_base, "0", False, "exit 0 with 1 place(s) there"),
            ("no diff of the fork's changes", at_base, "1", True, "no diff of the fork's changes from it")):
        check(f"rustfmt: the upstream base's run, {label}", fm(roots + wrap, 1, base=base, bex=bex, nofork=nofork),
              ("UNKNOWN", [], unsorted + f"{at_b} could not be read ({why})"))
    r = parse_rustfmt("sdk/w/Cargo.toml", write("fmt.log", roots + wrap), "1", 2, ftree, os.path.join(d, "absent-base.log"), "1", fbase, bsha,
                      write("fork.diff", ""))
    check("rustfmt: no log of the upstream base's run", r["note"], unsorted + f"{at_b} could not be read (no log)")
    check("rustfmt: each run of changed lines in one block is a place, at its own line", fm(roots + two, 1)[:2],
          ("FAIL", ["sdk/w/src/lib.rs:1: // a comment past eighty columns", "sdk/w/src/lib.rs:3: fn sc_rustfmt_plant(){}"]))
    check("rustfmt: a file with forbidden line endings",
          fm(roots + checked("sdk/w/src/c.rs") + crlf, 1, base=roots + checked("sdk/w/src/c.rs"))[:2],
          ("FAIL", ["sdk/w/src/c.rs: newline style (rustfmt.toml's newline_style)"]))
    check("rustfmt: a module rustfmt could not resolve, beside places it read", fm(roots + wrap + unresolved, 1),
          ("UNKNOWN", [wrapped], f"rustfmt could not read every file: {unresolved.strip()}; 1 place(s) in 1 file(s) rustfmt would change"))
    check("rustfmt: a file rustfmt could not read", fm(roots + unclosed, 1),
          ("UNKNOWN", [], "rustfmt could not read every file: error: this file contains an unclosed delimiter"))
    check("rustfmt: a file rustfmt could not read, beside places it read", fm(roots + wrap + unclosed, 1),
          ("UNKNOWN", [wrapped], "rustfmt could not read every file: error: this file contains an unclosed delimiter; "
                                 "1 place(s) in 1 file(s) rustfmt would change"))
    # rustfmt's error[internal] with a `-->` line is one line it read and could not format cleanly (run
    # 45915095510: pi-builtins tail.rs, `left behind trailing whitespace`, at the tree and the base
    # alike): a place sorted like any other, not a file it could not read. One with no `-->` line
    # stays an error.
    internal = (f"error[internal]: left behind trailing whitespace\n    --> {ftree}/sdk/w/src/lib.rs:5:5:1\n     |\n"
                "5 |         \n     | ^^^^^^^^\n     |\n\nwarning: rustfmt has failed to format. See previous 1 errors.\n")
    trailing = "sdk/w/src/lib.rs:5: left behind trailing whitespace (rustfmt's error[internal], output line 5)"
    check("rustfmt: a placed error[internal] the base does not have is a fork change's", fm(roots + internal, 1)[:2], ("FAIL", [trailing]))
    r = fr(roots + internal, 1, base=roots + checked("sdk/w/src/lib.rs") + internal, bex="1")
    check("rustfmt: a placed error[internal] the base has at the same line is upstream's own",
          (r["status"], r["upstream_places"]), ("KNOWN", [trailing]))
    check("rustfmt: an error[internal] with no place is a file rustfmt could not read",
          fm(roots + "error[internal]: something went wrong\n", 1)[0::2],
          ("UNKNOWN", "rustfmt could not read every file: error[internal]: something went wrong"))
    # A diff run and a placed error on one line, at the tree and at the base: both upstream's own (a
    # map from line to one run kept only one of them, and the other read as a fork change's).
    run5 = f"Diff in {ftree}/sdk/w/src/lib.rs:5:\n-fn x() {{ }}\n+fn x() {{}}\n"
    r = fr(roots + run5 + internal, 1, base=roots + checked("sdk/w/src/lib.rs") + run5 + internal, bex="1")
    check("rustfmt: a diff run and a placed error on one line, both at the base", (r["status"], len(r["upstream_places"])), ("KNOWN", 2))
    # An error[internal]'s line is a line of rustfmt's output (CiReview at b792893c: one source line the
    # fork adds, which rustfmt writes as four, moves tail.rs's four errors by four). The fork added a
    # line at its line 3, which rustfmt writes as four: the base's error at its output line 10 is the
    # tree's at output line 14, source line 11, the base's 10: upstream's own. One inside the run is
    # that run's (its first removed line), on the fork's line: a fork change's.
    grow = (f"Diff in {ftree}/sdk/w/src/lib.rs:3:\n-fn before() {{ let _x = 1; let _y = 2; }}\n+fn before() {{\n"
            "+\tlet _x = 1;\n+\tlet _y = 2;\n+}\n")
    at_out = {n: internal.replace("lib.rs:5:5:1", f"lib.rs:{n}:{n}:1") for n in (4, 10, 14)}
    r = fr(roots + grow + at_out[14] + at_out[4], 1, base=roots + checked("sdk/w/src/lib.rs") + at_out[10], bex="1",
           fork=diff(("sdk/w/src/lib.rs", ["@@ -2,0 +3 @@"])))
    check("rustfmt: an error[internal] mapped from rustfmt's output to the file, past a run and inside one",
          (r["status"], r["failures"], r["upstream_places"]),
          ("FAIL", ["sdk/w/src/lib.rs:3: fn before() { let _x = 1; let _y = 2; }",
                    "sdk/w/src/lib.rs:3: left behind trailing whitespace (rustfmt's error[internal], output line 4)"],
           ["sdk/w/src/lib.rs:11: left behind trailing whitespace (rustfmt's error[internal], output line 14)"]))
    # Two errors inside one run stay two, by their lines in it: the base has only the first.
    run3 = f"Diff in {ftree}/sdk/w/src/lib.rs:5:\n-fn x() {{ a(); }}\n+fn x() {{\n+\ta();\n+}}\n"
    r = fr(roots + run3 + at_out[10].replace(":10:10:", ":5:5:") + at_out[10].replace(":10:10:", ":6:6:"), 1,
           base=roots + checked("sdk/w/src/lib.rs") + run3 + at_out[10].replace(":10:10:", ":5:5:"), bex="1")
    check("rustfmt: two errors inside one run, the base with one of them", (r["status"], r["upstream_places"], r["failures"]),
          ("FAIL", ["sdk/w/src/lib.rs:5: fn x() { a(); }", "sdk/w/src/lib.rs:5: left behind trailing whitespace (rustfmt's error[internal], output line 5)"],
           ["sdk/w/src/lib.rs:5: left behind trailing whitespace (rustfmt's error[internal], output line 6)"]))
    check("rustfmt: no target root listed", fm("rustfmt --edition 2024 --check\n", 0)[0::2],
          ("UNKNOWN", "exit 0, and cargo fmt listed no target root, so it checked nothing: rustfmt --edition 2024 --check"))
    check("rustfmt: exit 0 with a place", fm(roots + wrap, 0), ("UNKNOWN", [wrapped], "exit 0 with 1 place(s) in 1 file(s) rustfmt would change"))
    check("rustfmt: exit 1 with no place", fm(roots, 1)[0], "UNKNOWN")
    check("rustfmt: killed", fm(roots + wrap, 137)[0::2], ("UNKNOWN", "exit 137: the time bound or a signal ended it"))
    check("rustfmt: no log", parse_rustfmt("sdk/w/Cargo.toml", os.path.join(d, "absent.log"), "0", 1, ftree)["note"], "no log")
    check("rustfmt: a workspace the tree lacks", fm(roots, 0, "sdk/gone/Cargo.toml")[0::2], ("UNKNOWN", "the tree has no sdk/gone/Cargo.toml"))
    check("rustfmt: the workspaces, the root's first, from the list's entry lines",
          rustfmt_workspaces(write("ws.txt", "# a comment\nsdk/a/Cargo.toml  why\n\nsdk/b/Cargo.toml  why\nsdk/a/Cargo.toml  again\n")),
          ["Cargo.toml", "sdk/a/Cargo.toml", "sdk/b/Cargo.toml"])
    check("rustfmt: the gate's list names a workspace beside the root's", len(rustfmt_workspaces()) > 1, True)
    # The rustfmt row's workspaces are the tested commit's list (SC_TREE): rustfmt.sh's `sc.py
    # rustfmt-workspaces` names a workspace the tested commit adds, which the dispatch branch's list
    # lacks, and so does the summary's plan of the row's units.
    ws_tree = tempfile.mkdtemp(prefix="rustfmt-tree-", dir=d)
    os.makedirs(os.path.join(ws_tree, ".github", "sami"))
    open(os.path.join(ws_tree, RUSTFMT_WORKSPACES_LIST), "w").write("# the tested commit's\nsdk/rust/new-ws/Cargo.toml  standalone\n")
    ws_cli = subprocess.run([sys.executable, os.path.abspath(__file__), "rustfmt-workspaces"], env=dict(os.environ, SC_TREE=ws_tree),
                            capture_output=True, text=True)
    check("rustfmt: the workspaces are the tested commit's list (SC_TREE), not the dispatch branch's",
          (ws_cli.returncode, ws_cli.stdout.split()), (0, ["Cargo.toml", "sdk/rust/new-ws/Cargo.toml"]))
    # The plant's place: the first library (else binary) root by manifest path.
    def pkg(manifest, *targets):
        return {"manifest_path": f"{ftree}/{manifest}", "targets": [{"kind": k, "src_path": f"{ftree}/{s}"} for k, s in targets]}
    check("rustfmt plant: a library first, by manifest path",
          rustfmt_plant_target({"packages": [pkg("crates/pi-vcs/Cargo.toml", (["lib"], "crates/pi-vcs/src/lib.rs")),
                                             pkg("crates/pi-ast/Cargo.toml", (["bin"], "crates/pi-ast/src/main.rs"),
                                                 (["test"], "crates/pi-ast/tests/a.rs"), (["cdylib", "rlib"], "crates/pi-ast/src/lib.rs"))]}, ftree),
          "crates/pi-ast/src/lib.rs")
    check("rustfmt plant: a binary when there is no library",
          rustfmt_plant_target({"packages": [pkg("Cargo.toml", (["bin"], "src/main.rs"), (["test"], "tests/a.rs"))]}, ftree), "src/main.rs")
    check("rustfmt plant: no library or binary", rustfmt_plant_target({"packages": [pkg("Cargo.toml", (["test"], "tests/a.rs"))]}, ftree), None)

    # The builtins-lint row's lift: the crate's own [lints] becomes the workspace's, every other key
    # kept; a manifest whose result would not read so stops the job (None).
    own_lints = ('[package]\nname = "b"\n\n[dependencies]\nx = "1"\n\n# Deliberately NOT the workspace\'s.\n[lints.clippy]\n'
                 'all = { level = "allow", priority = -1 }\npedantic = { level = "allow", priority = -1 }\n\n[lints.rust]\n'
                 'unfulfilled_lint_expectations = { level = "allow", priority = -1 }\n\n[[bin]]\nname = "b"\npath = "src/main.rs"\n')
    lifted = builtins_lint_lift_manifest(own_lints)
    check("builtins-lint lift: the crate's [lints] become the workspace's, every other key kept",
          (lifted is not None and tomllib.loads(lifted).get("lints"), lifted is not None and tomllib.loads(lifted).get("bin"),
           lifted is not None and tomllib.loads(lifted).get("dependencies")),
          ({"workspace": True}, [{"name": "b", "path": "src/main.rs"}], {"x": "1"}))
    check("builtins-lint lift: lints as a dotted key it cannot leave out stops it",
          builtins_lint_lift_manifest('lints.clippy.all = "allow"\n[package]\nname = "b"\n'), None)
    # A table header the filter cannot read (a quoted key with a bracket) would be left out with the
    # lints before it: the comparison of every other key stops the lift.
    check("builtins-lint lift: a table it would drop beside the lints stops it",
          builtins_lint_lift_manifest('[package]\nname = "b"\n\n[lints.clippy]\nall = "allow"\n\n[target."cfg[x]".dependencies]\ny = "1"\n'),
          None)
    fmt_cfg = 'max_width = 100\nignore = [\n\t"crates/b/**",\n\t"vendor/**",\n]\nhard_tabs = true\n'
    check("builtins-lint lift: rustfmt.toml's ignore loses the patterns that hold the crate, keeps the others",
          builtins_lint_lift_rustfmt(fmt_cfg, ["crates/b/src/lib.rs"]),
          ('max_width = 100\nignore = ["vendor/**"]\nhard_tabs = true\n', ["crates/b/**"]))
    check("builtins-lint lift: a pattern naming the crate's directory holds it; the key goes when none is left",
          builtins_lint_lift_rustfmt('ignore = ["crates/b"]\nmax_width = 100\n', ["crates/b/src/x/y.rs"]),
          ("max_width = 100\n", ["crates/b"]))
    check("builtins-lint lift: no pattern holds the crate", builtins_lint_lift_rustfmt(fmt_cfg, ["crates/c/src/lib.rs"]), (fmt_cfg, []))

    # The builtins-lint row's clippy unit: cargo's own JSON lines, cut to the fields lint_read reads,
    # with the dep-info file rustc writes beside each .rmeta (its prerequisites: the files it read).
    # The fork added five lines after the base's line 10 of lib.rs (the tree's 11 to 15), and two at
    # its end (a blank line and the plant), and a file new.rs; other.rs is the base's, unlinted there.
    btree, bbase, btgt = os.path.join(d, "btree"), os.path.join(d, "bbase"), os.path.join(d, "btarget")
    base_src = [f"base {i}" for i in range(1, 26)]
    tree_src = base_src[:10] + [f"fork {i}" for i in range(1, 6)] + base_src[10:] + ["", BUILTINS_LINT_PLANT_LINES[0]]
    for root, src in ((btree, tree_src), (bbase, base_src)):
        os.makedirs(os.path.join(root, "crates", "b", "src"))
        open(os.path.join(root, "crates", "b", "Cargo.toml"), "w").write('[package]\nname = "b"\n')
        open(os.path.join(root, "crates", "b", "src", "lib.rs"), "w").write("\n".join(src) + "\n")
        open(os.path.join(root, "crates", "b", "src", "other.rs"), "w").write("o 1\no 2\n")
    open(os.path.join(btree, "crates", "b", "src", "new.rs"), "w").write("n 1\n")
    bfork = write("b-fork.diff", "### crates/b/src/lib.rs\n@@ -10,0 +11,5 @@\n@@ -25,0 +31,2 @@\n### crates/b/src/other.rs\n"
                                 "### crates/b/src/new.rs\n@@ -0,0 +1 @@\n")

    def bmsg(path, line, code, msg, col=1, end=None, level="warning"):
        span = {"file_name": path, "line_start": line, "line_end": end or line, "column_start": col, "is_primary": True}
        return json.dumps({"reason": "compiler-message", "message": {"level": level, "code": {"code": code} if code else None,
                                                                     "message": msg, "spans": [span], "rendered": f"{level}: {msg}"}})

    def bart(root, side, files, test=False):
        """A compiler-artifact of crate b under ROOT, and its dep-info naming FILES."""
        out = os.path.join(btgt, side + ("-test" if test else ""))
        os.makedirs(out, exist_ok=True)
        rmeta = os.path.join(out, "libb-1.rmeta")
        open(os.path.join(out, "b-1.d"), "w").write(f"{out}/b-1.d: {' '.join(files)}\n\n{rmeta}: {' '.join(files)} Cargo.toml\n\n"
                                                    + "".join(f"{f}:\n" for f in files) + "\n# env-dep:CLIPPY_CONF_DIR\n")
        return json.dumps({"reason": "compiler-artifact", "manifest_path": f"{root}/crates/b/Cargo.toml",
                           "target": {"kind": ["lib"], "name": "b"}, "profile": {"test": test}, "filenames": [rmeta], "fresh": False})

    every = ["crates/b/src/lib.rs", "crates/b/src/other.rs", "crates/b/src/new.rs"]
    f_up = bmsg("crates/b/src/lib.rs", 20, "clippy::doc_markdown", "item in documentation is missing backticks", 3)
    f_added = bmsg("crates/b/src/lib.rs", 12, "clippy::needless_return", "unneeded `return` statement")
    f_new_here = bmsg("crates/b/src/lib.rs", 5, "clippy::eq_op", "equal expressions as operands to `==`")
    f_across = bmsg("crates/b/src/lib.rs", 9, "clippy::too_many_lines", "this function has too many lines", end=12)
    f_moved_col = bmsg("crates/b/src/lib.rs", 21, "clippy::x", "m2", 5)
    f_newfile = bmsg("crates/b/src/new.rs", 1, "clippy::x", "m3")
    f_other = bmsg("crates/b/src/other.rs", 2, "clippy::x", "m4")
    f_plant = bmsg("crates/b/src/lib.rs", 32, "clippy::redundant_static_lifetimes", "constants have by default a `'static` lifetime", 43)
    noise_b = [bmsg("crates/c/src/lib.rs", 1, "clippy::x", "another crate's"),
               bmsg("crates/b/src/lib.rs", 2, "clippy::x", "a message at another level is no finding", level="note"),
               json.dumps({"reason": "compiler-message", "message": {"level": "warning", "code": None, "message": "8 warnings emitted", "spans": []}}),
               json.dumps({"reason": "compiler-message", "message": {"level": "warning", "code": {"code": "E0602"},
                                                                     "message": "unknown lint: `clippy::assert_is_empty`", "spans": []}}),
               "    Checking b v0.1.0", json.dumps({"reason": "build-finished", "success": True})]
    tree_log = [bart(btree, "tree", every), bart(btree, "tree", every, True), f_up, f_added, f_new_here, f_across, f_moved_col,
                f_newfile, f_other, f_plant, f_up] + noise_b
    base_ok = [bart(bbase, "base", ["crates/b/src/lib.rs"]), bmsg("crates/b/src/lib.rs", 15, "clippy::doc_markdown",
               "item in documentation is missing backticks", 3), bmsg("crates/b/src/lib.rs", 9, "clippy::too_many_lines",
               "this function has too many lines", end=10), bmsg("crates/b/src/lib.rs", 16, "clippy::x", "m2", 9)]
    bsha = "9058ab9d229663e229e2867824ba6df6f21e9e59"

    def bc(tree_lines, ex="0", base_lines=None, bex="0", fork=bfork, crate="crates/b"):
        """parse_builtins_clippy of these log lines, the base's (None: base_ok) under bbase."""
        blog = write("bc-base.log", "\n".join(base_ok if base_lines is None else base_lines) + "\n")
        return parse_builtins_clippy(write("bc.log", "\n".join(tree_lines) + "\n"), ex, 7, btree, crate, blog, bex, bbase, bsha, fork)

    def bn(line, code, msg, col=1, text=None):
        src = tree_src[line - 1] if text is None else text
        return f"crates/b/src/lib.rs:{line}:{col}: {code}: {msg} ({src})".replace("`", "'")

    r = bc(tree_log)
    check("builtins-lint clippy: each finding sorted by the same run at the upstream base",
          (r["row"], r["unit"], r["status"], r["failures"], r["upstream_places"], r["unsorted_places"], r["upstream_base"]),
          ("builtins-lint", "clippy", "FAIL",
           [bn(12, "clippy::needless_return", "unneeded `return` statement"),
            bn(5, "clippy::eq_op", "equal expressions as operands to `==`"),
            bn(9, "clippy::too_many_lines", "this function has too many lines"),
            bn(21, "clippy::x", "m2", 5),
            "crates/b/src/new.rs:1:1: clippy::x: m3 (n 1)",
            bn(32, "clippy::redundant_static_lifetimes", "constants have by default a `'static` lifetime", 43)],
           [bn(20, "clippy::doc_markdown", "item in documentation is missing backticks", 3)],
           ["crates/b/src/other.rs:2:1: clippy::x: m4 (o 2) (the upstream base's run did not lint crates/b/src/other.rs)"], bsha))
    check("builtins-lint clippy: the note counts each kind",
          r["note"], "8 finding(s) in 3 file(s), 3 file(s) linted: 6 a fork change's, 1 upstream's own (the same finding at the "
                     "upstream base `9058ab9d2296` on the lines the fork left as they are), 1 unsorted")
    check("builtins-lint clippy: the findings counted by lint and by file",
          (r["breakdown"]["by_lint"]["clippy::x"], r["breakdown"]["by_lint"]["clippy::doc_markdown"],
           r["breakdown"]["by_file"]["crates/b/src/lib.rs"], r["breakdown"]["by_file"]["crates/b/src/other.rs"]),
          ([2, 0, 1], [0, 1, 0], [5, 1, 0], [0, 0, 1]))
    check("builtins-lint clippy: the plant's finding names the plant", any(BUILTINS_LINT_PLANT in f for f in r["failures"]), True)
    check("builtins-lint clippy: every finding upstream's own reads KNOWN", bc(tree_log[:3] + noise_b)["status"], "KNOWN")
    check("builtins-lint clippy: upstream's own beside an unsorted one reads UNKNOWN", bc(tree_log[:3] + [f_other])["status"], "UNKNOWN")
    r = bc(tree_log[:2] + noise_b, base_lines=[])
    check("builtins-lint clippy: no finding needs no base", (r["status"], r["note"]),
          ("PASS", "3 file(s) linted at the workspace's lint levels, no finding"))
    r = bc(tree_log[:3] + [f_added], bex="absent")
    check("builtins-lint clippy: a base without the crate makes each finding the fork's", (r["status"], len(r["failures"])), ("FAIL", 2))
    r = parse_builtins_clippy(write("bc.log", "\n".join(tree_log) + "\n"), "0", 7, btree, "crates/b",
                              write("setup.log", "Cloning\nfatal: unable to access 'https://github.com/can1357/oh-my-pi.git/'\n"), "-", "-", "-")
    check("builtins-lint clippy: no upstream base set up", (r["status"], r["failures"], len(r["unsorted_places"]), r["note"].split(" (")[-1]),
          ("UNKNOWN", [], 8, "it was not set up: fatal: unable to access 'https://github.com/can1357/oh-my-pi.git/')"))
    for label, base_lines, bex, fork, why in (
            ("an error there", base_ok + [bmsg("crates/b/src/lib.rs", 3, "E0425", "cannot find value `y`", level="error")], "101", bfork,
             "exit 101 with 1 error(s) there: error: cannot find value `y`"),
            ("no compiled target there", base_ok[1:], "0", bfork, "no compiled target of the crate there has a dep-info file that can be read"),
            ("no diff of the fork's", base_ok, "0", os.path.join(d, "absent.diff"), "no diff of the fork's changes from it"),
            ("the time bound there", base_ok, "124", bfork, "exit 124: the time bound or a signal ended it")):
        r = bc(tree_log, base_lines=base_lines, bex=bex, fork=fork)
        check(f"builtins-lint clippy: {label}", (r["status"], r["failures"], r["note"].endswith(f"could not be read ({why})")),
              ("UNKNOWN", [], True))
    r = bc(tree_log + [bmsg("crates/b/src/lib.rs", 3, None, "expected expression, found `;`", level="error")], "101")
    check("builtins-lint clippy: a compile error leaves the crate not linted whole",
          (r["status"], r["failures"], r["note"].startswith("exit 101 with 1 error(s), so the crate's targets were not all linted")),
          ("UNKNOWN", [], True))
    check("builtins-lint clippy: exit 101 with no error message", bc(tree_log, "101")["status"], "UNKNOWN")
    check("builtins-lint clippy: no dep-info of a compiled target", bc(tree_log[2:])["note"].startswith("exit 0, but no compiled target"), True)
    os.rename(os.path.join(btgt, "tree-test", "b-1.d"), os.path.join(btgt, "tree-test", "b-1.d.gone"))
    check("builtins-lint clippy: a compiled target whose dep-info is gone", bc(tree_log)["status"], "UNKNOWN")
    os.rename(os.path.join(btgt, "tree-test", "b-1.d.gone"), os.path.join(btgt, "tree-test", "b-1.d"))
    check("builtins-lint clippy: a log line that does not parse", bc(tree_log + [f_up[:40]])["note"].startswith("log line(s) 18 look like"), True)
    check("builtins-lint clippy: the time bound", bc(tree_log, "124")["note"], "exit 124: the time bound or a signal ended it")
    check("builtins-lint clippy: no log", parse_builtins_clippy(os.path.join(d, "absent.log"), "0", 1, btree, "crates/b")["note"], "no log")
    check("builtins-lint clippy: no package", bc(tree_log, crate="-")["note"], f"the tree has no package {BUILTINS_LINT_CRATE}")
    # The control of the line mapping: with the fork's hunks read as none, the fork-added line maps to
    # upstream's line 12, which has no finding: still the fork's; and upstream's own at 20 maps to
    # base 20, where the base has none: the fork's too, so the mapping is what makes it KNOWN.
    r = bc(tree_log[:4], fork=write("b-fork-none.diff", "### crates/b/src/lib.rs\n"))
    check("builtins-lint clippy: without the fork's hunks upstream's own is not found", (r["status"], r["upstream_places"]), ("FAIL", []))
    # A lint can mark more than one place (CiReview at b792893c: twenty such in Cut15's run, among them
    # clippy::set_contains_or_insert at hostname.rs:208 and :216). Every primary span is read: one on a
    # fork-added line makes the finding the fork's, though its first is upstream's.
    def bmulti(*lines, code="clippy::set_contains_or_insert", msg="usage of 'HashSet::insert' after 'HashSet::contains'"):
        spans = [{"file_name": "crates/b/src/lib.rs", "line_start": n, "line_end": n, "column_start": 5, "is_primary": True} for n in lines]
        return json.dumps({"reason": "compiler-message", "message": {"level": "warning", "code": {"code": code}, "message": msg, "spans": spans}})

    base_multi = base_ok + [bmulti(15, 18)]
    r = bc(tree_log[:2] + [bmulti(20, 23)], base_lines=base_multi)
    check("builtins-lint clippy: a finding with two primary spans, both upstream's", (r["status"], len(r["upstream_places"])), ("KNOWN", 1))
    r = bc(tree_log[:2] + [bmulti(20, 12)], base_lines=base_multi)
    check("builtins-lint clippy: a finding whose second primary span is on a fork line", (r["status"], len(r["failures"])), ("FAIL", 1))
    r = bc(tree_log[:2] + [bmulti(20, 24)], base_lines=base_multi)
    check("builtins-lint clippy: a finding whose second primary span the base has elsewhere", r["status"], "FAIL")
    # A primary span can end before it starts (clippy::too_long_first_doc_paragraph at
    # crates/pi-builtins/src/lib.rs: line_start 18, line_end 5, in sami checks run 52438944073, where the
    # unit crashed and read UNKNOWN): it is read as its first line, the line the base's findings are
    # keyed by.
    def binv(start, end, code="clippy::too_long_first_doc_paragraph", msg="first doc comment paragraph is too long"):
        span = {"file_name": "crates/b/src/lib.rs", "line_start": start, "line_end": end, "column_start": 1, "is_primary": True}
        return json.dumps({"reason": "compiler-message", "message": {"level": "warning", "code": {"code": code}, "message": msg, "spans": [span]}})

    r = bc(tree_log[:2] + [binv(20, 5)], base_lines=base_ok + [binv(15, 3)])
    check("builtins-lint clippy: a primary span that ends before it starts, upstream's", (r["status"], len(r["upstream_places"])), ("KNOWN", 1))
    r = bc(tree_log[:2] + [binv(12, 5)], base_lines=base_ok)
    check("builtins-lint clippy: a primary span that ends before it starts, on a fork line", (r["status"], len(r["failures"])), ("FAIL", 1))
    # A compiled target whose dep-info names no file of the crate: nothing is known to be linted.
    empty = [bart(btree, "empty", ["src/other/lib.rs"])]
    r = bc(empty)
    check("builtins-lint clippy: dep-info that names no file of the crate", (r["status"], r["note"].startswith("exit 0, but no compiled")),
          ("UNKNOWN", True))
    # The lift reaches each rustfmt config rustfmt could take for the crate: `.rustfmt.toml` beside
    # `rustfmt.toml` (rustfmt reads it first; CiReview at b792893c: lifting rustfmt.toml alone left the
    # crate ignored, and the unit read PASS), and one above the crate, its patterns relative to it.
    ltree = os.path.join(d, "ltree")
    os.makedirs(os.path.join(ltree, "crates", "b", "src"))
    open(os.path.join(ltree, "crates", "b", "Cargo.toml"), "w").write(own_lints)
    open(os.path.join(ltree, "crates", "b", "src", "lib.rs"), "w").write("pub fn b() {}\n")
    for cfg, body in (("rustfmt.toml", 'ignore = ["crates/b/**"]\n'), (".rustfmt.toml", 'max_width = 90\nignore = ["crates/b/**", "x/**"]\n'),
                      ("crates/.rustfmt.toml", 'ignore = ["b/src"]\n')):
        open(os.path.join(ltree, cfg), "w").write(body)
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_builtins_lint_lift(ltree, "crates/b")
    check("builtins-lint lift: every config at or above the crate, each read from its own directory",
          [open(os.path.join(ltree, c)).read() for c in ("rustfmt.toml", ".rustfmt.toml", "crates/.rustfmt.toml")],
          ["", 'max_width = 90\nignore = ["x/**"]\n', ""])
    # The rustfmt unit's own check that the lift worked: cargo listed the target root, rustfmt never
    # named it as checked (an ignore still holds it) and exited 0: UNKNOWN, not PASS.
    r = parse_builtins_rustfmt(write("bf.log", f'[lib (2024)] "{btree}/crates/b/src/lib.rs"\nrustfmt --check {btree}/crates/b/src/lib.rs\n'),
                               "0", 3, btree, "crates/b")
    check("builtins-lint rustfmt: a target root rustfmt did not check", (r["status"], r["note"].startswith("rustfmt did not check the target")),
          ("UNKNOWN", True))
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_builtins_lint_files(btree, "crates/b", write("bc.log", "\n".join(tree_log) + "\n"),
                                write("bf.log", f'[lib (2024)] "{btree}/crates/b/src/lib.rs"\nDiff in {btree}/crates/b/src/lib.rs:32:\n-x\n+y\n'))
    check("builtins-lint files: each file with a finding, by tool", buf.getvalue().splitlines(),
          ["clippy\tcrates/b/src/lib.rs", "clippy\tcrates/b/src/new.rs", "clippy\tcrates/b/src/other.rs", "rustfmt\tcrates/b/src/lib.rs"])
    # A finding whose second primary span is in another file of the crate (CiReview at e3119a58): that
    # file is selected too, so its diff is recorded and the finding is sorted, not left without one.
    cross = json.dumps({"reason": "compiler-message", "message": {"level": "warning", "code": {"code": "clippy::x"}, "message": "m6", "spans": [
        {"file_name": "crates/b/src/lib.rs", "line_start": 1, "line_end": 1, "column_start": 1, "is_primary": True},
        {"file_name": "crates/b/src/other.rs", "line_start": 2, "line_end": 2, "column_start": 1, "is_primary": True}]}})
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_builtins_lint_files(btree, "crates/b", write("bc.log", "\n".join(tree_log[:2] + [cross]) + "\n"), os.path.join(d, "absent.log"))
    check("builtins-lint files: each file a finding's primary spans name", buf.getvalue().splitlines(),
          ["clippy\tcrates/b/src/lib.rs", "clippy\tcrates/b/src/other.rs"])
    # The rustfmt unit is the rustfmt row's reading under the row's own names, counted by file.
    fmt_plant = BUILTINS_LINT_PLANT_LINES[1]
    r = parse_builtins_rustfmt(write("bf.log", f'[lib (2024)] "{btree}/crates/b/src/lib.rs"\nFormatting {btree}/crates/b/src/lib.rs\n'
                                               f"Diff in {btree}/crates/b/src/lib.rs:32:\n-{fmt_plant}\n+{fmt_plant.replace(':u8=0', ': u8 = 0')}\n"),
                               "1", 3, btree, "crates/b", write("bf-base.log", ""), "absent", bbase, bsha, bfork)
    check("builtins-lint rustfmt: the rustfmt row's reading under the row's names",
          (r["row"], r["unit"], r["status"], r["failures"], r["breakdown"]), ("builtins-lint", "rustfmt", "FAIL",
           [f"crates/b/src/lib.rs:32: {fmt_plant}"], {"by_lint": {}, "by_file": {"crates/b/src/lib.rs": [1, 0, 0]}}))
    r = parse_builtins_rustfmt(write("bf.log", f'[lib (2024)] "{btree}/crates/b/src/lib.rs"\nDiff in {btree}/crates/b/src/lib.rs:32:\n-x\n+y\n'
                                               f"Error writing files: failed to resolve mod `gone`: {btree}/crates/b/src/gone.rs does not exist\n"),
                               "1", 3, btree, "crates/b")
    check("builtins-lint rustfmt: an unread file's places count as unsorted",
          (r["status"], r["breakdown"]["by_file"]), ("UNKNOWN", {"crates/b/src/lib.rs": [0, 0, 1]}))
    check("builtins-lint rustfmt: no package", parse_builtins_rustfmt(os.path.join(d, "absent.log"), "-", 0, btree, "-")["status"], "UNKNOWN")

    # The memory bench row: one run of benches/memory.rs, read from what it printed and its exit, in
    # the shape Cut14's bench prints (two targets; exit 0 on a MISS) and in one with more targets that
    # exits 1 on a MISS.
    shell_ok = ("memory shell: 41234 bytes after create + `:` (target ≤ 65536) PASS; store +812 bytes; create + `:` "
                "310 allocs, 12 reallocs, 52011 bytes")
    shell_miss = shell_ok.replace("41234", "1090002").replace("PASS", "MISS")
    vproc_ok = "memory idle vprocs: 16 → 9000 bytes, 272 → 300000 bytes; 1136 bytes per vproc (target ≤ 2048) PASS"
    back_ok = "memory idle vprocs back to back: 16 → 9000 bytes, 272 → 300000 bytes; 1136 bytes per vproc (target ≤ 2048) PASS"
    loop_line = "memory idle vprocs: 16 → 9100 bytes, 272 → 560000 bytes; 2152 bytes per vproc in a loop writing `i` (this process's class)"
    retention_miss = ("memory idle vproc retention: 900 bytes per vproc (loop 2036 B, reached by at least 5 of 128 processes × 16 "
                      "names, less 1136 B back to back; largest 2100 B; 812 ms) (target ≤ 682) MISS")
    others = ["memory idle vproc allocations by size: 24-31 B ×1.00, 96-103 B ×1.00", "memory sizes: Vproc 512 B, Frame 128 B",
              "allocs loop NONE: 0.00 allocs/iter, 0.00 reallocs/iter, 0.0 bytes/iter; per run 12 allocs"]
    panic = ("thread 'main' panicked at crates/pi-shell/benches/memory.rs:249:2:\nassertion `left == right` failed: every idle vproc "
             "holds its task\n  left: 271\n right: 272\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n")
    panic_said = "thread 'main' panicked at crates/pi-shell/benches/memory.rs:249:2: assertion 'left == right' failed: every idle vproc holds its task"

    def mb(printed, ex, err="", bex="0", build="", built=True):
        out = write("mb.out", "".join(f"{line}\n" for line in printed)) if printed is not None else os.path.join(d, "absent-mb.out")
        r = parse_membench(MEMBENCH_UNIT, out, write("mb.err", err), str(ex) if built else "-", 61, bex, write("mb-build.log", build))
        return r["status"], r["failures"], r["note"], r["passed"], len(r["bench_lines"])

    check("membench: every target PASS, exit 0", mb([shell_ok, vproc_ok] + others, 0),
          ("PASS", [], "2 of 2 target(s) PASS, 0 MISS; exit 0", 2, 5))
    check("membench: a MISS with exit 0 (the bench prints its verdicts only): FAIL, the line named up to its verdict",
          mb([shell_miss, vproc_ok] + others, 0),
          ("FAIL", ["memory shell: 1090002 bytes after create + ':' (target ≤ 65536) MISS"], "1 of 2 target(s) PASS, 1 MISS; exit 0", 1, 5))
    check("membench: a MISS with exit 1 (a bench that exits non-zero on a MISS), among more targets",
          mb([shell_ok, back_ok, loop_line, retention_miss] + others, 1)[:3],
          ("FAIL", [retention_miss[:retention_miss.index("MISS") + 4]], "2 of 3 target(s) PASS, 1 MISS; exit 1"))
    check("membench: every line printed is kept, the line with no verdict too", mb([shell_ok, back_ok, loop_line] + others, 0)[4], 6)
    check("membench: exit 0 and no target line", mb(others, 0)[:3],
          ("UNKNOWN", [], "exit 0, and the bench printed no target ('(target …) PASS' or MISS)"))
    check("membench: a panic before any target line", mb([], 101, panic)[:3],
          ("UNKNOWN", [], f"exit 101, and the bench printed no target ('(target …) PASS' or MISS): {panic_said}"))
    # A PASS or MISS outside a `(target …)` is no target: it neither passes nor fails the row, nor
    # hides a target's MISS on the same line; two targets on one line are two.
    check("membench: PASS or MISS outside a target is no target",
          [mb(["diagnostic: the verdict word is PASS"], 0)[0], mb(["diagnostic: the verdict word is MISS"], 0)[0]], ["UNKNOWN", "UNKNOWN"])
    check("membench: a target's MISS after a PASS outside any target",
          mb(["memory note: PASS (target ≤ 10) MISS"], 0)[:2], ("FAIL", ["memory note: PASS (target ≤ 10) MISS"]))
    check("membench: two targets on one line", mb(["memory two: 5 (target ≤ 10) PASS, 20 (target ≤ 10) MISS; 3 more"], 0)[:3],
          ("FAIL", ["memory two: 5 (target ≤ 10) PASS, 20 (target ≤ 10) MISS"], "1 of 2 target(s) PASS, 1 MISS; exit 0"))
    pr = parse_membench(MEMBENCH_UNIT, write("mb.out", f"{shell_ok}\n"), write("mb.err", panic), "101", 61, "0", write("mb-build.log", ""))
    check("membench: the bench's stderr is kept whole, an assertion's values too",
          pr["bench_stderr"], ["thread 'main' panicked at crates/pi-shell/benches/memory.rs:249:2:",
                               "assertion 'left == right' failed: every idle vproc holds its task", "  left: 271", " right: 272",
                               "note: run with 'RUST_BACKTRACE=1' environment variable to display a backtrace"])
    long_err = "".join(f"line {i}\n" for i in range(300)) + "measured allocation: 987654321 bytes\n"
    check("membench: a long stderr is kept whole, to its last number",
          parse_membench(MEMBENCH_UNIT, write("mb.out", f"{shell_ok}\n"), write("mb.err", long_err), "0", 61, "0",
                         write("mb-build.log", ""))["bench_stderr"][-2:],
          ["line 299", "measured allocation: 987654321 bytes"])
    check("membench: a panic after its targets passed: FAIL, the panic named", mb([shell_ok, vproc_ok], 101, panic)[:3],
          ("FAIL", [f"exit 101: {panic_said}"], f"2 of 2 target(s) PASS, 0 MISS; exit 101 ({panic_said})"))
    check("membench: killed", mb([shell_ok], 137)[:3], ("UNKNOWN", [], "exit 137: the time bound or a signal ended the bench"))
    check("membench: the bench did not build",
          mb(None, "-", bex="101", build="   Compiling pi-shell\nerror[E0425]: cannot find value `y`\nerror: could not compile\n", built=False)[:3],
          ("UNKNOWN", [], "the bench did not build (cargo bench --no-run, exit 101): error[E0425]: cannot find value `y`"))
    check("membench: the build's time bound", mb(None, "-", bex="124", built=False)[2],
          "the bench did not build (cargo bench --no-run, exit 124): the time bound or a signal ended it")
    check("membench: no executable, nothing ran", mb(None, "-", built=False)[:3],
          ("UNKNOWN", [], "cargo named no executable of the memory bench, so nothing ran"))
    check("membench: no log of the run", mb(None, 0)[:3], ("UNKNOWN", [], "no log of the bench's run"))

    def art(name, kind, exe):
        return json.dumps({"reason": "compiler-artifact", "target": {"name": name, "kind": [kind]}, "executable": exe})

    check("membench: the bench's executable from cargo's messages",
          bench_executable(write("mb.json", "\n".join([art("memory", "lib", "/t/lib"), art("fork", "bench", "/t/fork"),
                                                     "not json", art("memory", "bench", "/t/release/deps/memory-1")]))),
          "/t/release/deps/memory-1")
    check("membench: no executable of that bench", bench_executable(write("mb.json", art("fork", "bench", "/t/fork"))), None)

    # The subagent memory row: parse_subagent_memory on what `bun test` of the test prints. A record lists
    # the processes its figures come from: the parent (which carries the resident sizes' excess over Pss)
    # and the kernels at the deciding sample, an other process when `others` is given, and the parent alone
    # at the baseline; EDIT then changes the record.
    def sm_record(edit=None, **changed):
        rec = {"metric": "Pss", "helpers": 100, "bash_calls": 20, "payload_bytes": 40960, "baseline": 412345678,
               "parent": 2000000000, "kernels": 1500000000, "others": 0, "growth": 3087654322, "bound": 4294967296,
               "barrier_samples": 3, "kernel_count": 100, "smaps_rollup": True, "verdict": "PASS"}
        rec.update(changed)

        def whole(key, otherwise):
            return rec[key] if isinstance(rec.get(key), int) and not isinstance(rec.get(key), bool) else otherwise

        parent, kernels, others = whole("parent", 2000000000), whole("kernels", 1500000000), whole("others", 0)
        baseline, count = whole("baseline", 412345678), whole("kernel_count", 100)
        rec.setdefault("pss_growth", parent + kernels + others - baseline)
        rec.setdefault("rss_growth", rec["pss_growth"] + 1012345678)
        excess = whole("rss_growth", 0) - whole("pss_growth", 0)

        def entry(pid, role, figure, rss=None, **more):
            return {"pid": pid, "start": 5000 + pid, "role": role, "measured": figure, "pss": figure,
                    "rss": figure if rss is None else rss, **more}

        each = kernels // count
        rec["processes"] = ([entry(100, "parent", parent, parent + excess)]
                            + [entry(200 + i, "kernel", each + (kernels - each * count if i == 0 else 0)) for i in range(count)]
                            + ([entry(900, "other", others, command="bun src/cli.ts __omp_worker_daemon")] if others else []))
        rec["baseline_processes"] = [entry(100, "parent", baseline)]
        if edit:
            edit(rec)
        return SUBAGENT_MEMORY_RESULT + json.dumps(rec)

    sm_sample = ("subagent memory: t=40s active=100 kernels=100 waiting=12 growth=2900000000 parent Pss=1900000000 "
                 "kernels Pss=1412345678")
    sm_run = ["subagent memory: barrier sample 1: t=96s waiting=100 kernels=100, the same pids and start times as the "
              "first; growth=3087654322 parent Pss=2000000000 kernels Pss=1500000000; Pss growth 3087654322, "
              "resident-sum growth 4100000000",
              "subagent memory: 100 helpers, each one Python eval then 20 bash calls of 40960 bytes, all on the main "
              "thread; Pss from /proc/<pid>/smaps_rollup",
              "subagent memory: baseline 412345678 bytes: the smallest of 10 samples of the parent ready and idle"]
    sm_pass = sm_run + [sm_record(), "subagent memory: PASS: growth 2.88 GiB <= 4.00 GiB (3087654322 <= 4294967296 bytes)"]
    sm_over = dict(parent=3647345678, growth=4735000000, pss_growth=4735000000, rss_growth=5800000000, verdict="FAIL")
    sm_fail = sm_run + [sm_record(**sm_over),
                        "subagent memory: FAIL: growth 4.41 GiB > 4.00 GiB (4735000000 > 4294967296 bytes)",
                        "error: expect(received).toBeLessThanOrEqual(expected)"]
    sm_passed = [" 1 pass", " 0 fail", " 1 expect() calls", "Ran 1 test across 1 file. [96.50s]"]
    sm_failed = [" 0 pass", " 1 fail", " 1 expect() calls", "Ran 1 test across 1 file. [96.50s]"]
    sm_skipped = [" 0 pass", " 1 skip", " 0 fail", "Ran 1 test across 1 file. [11.00ms]"]
    sm_of = ("the Pss of the parent, its 100 kernels and 0 other process(es) with the run's marker at the largest of 3 "
             "barrier samples less that of the 1 at the baseline; the sum of resident sizes grew")

    def sm(printed, ex, sweep=("0", None)):
        log = write("sm.log", "".join(f"{line}\n" for line in printed)) if printed is not None else os.path.join(d, "absent-sm.log")
        sweep_log = write("sm-sweep.log", sweep[1]) if sweep[1] is not None else os.path.join(d, "absent-sm-sweep.log")
        r = parse_subagent_memory(SUBAGENT_MEMORY_UNIT, log, str(ex), 96, sweep[0], sweep_log)
        return r["status"], r["failures"], r["note"], r["bench_lines"]

    sm_swept = ("SUBAGENT-MEMORY sweep: markers TMPDIR=/h; rounds finding 1, 0; 1 ended\n"
                "SUBAGENT-MEMORY sweep: error: 4242: [Errno 13] Permission denied\n")
    check("subagent-memory: a PASS record whose sweep failed: UNKNOWN, the sweep's error named",
          sm(sm_pass + sm_passed, 0, ("1", sm_swept))[:3],
          ("UNKNOWN", [], "the sweep of the run's processes failed (exit 1): SUBAGENT-MEMORY sweep: error: 4242: "
                          "[Errno 13] Permission denied"))
    check("subagent-memory: a FAIL record whose sweep failed", sm(sm_fail + sm_failed, 1, ("1", sm_swept))[0], "UNKNOWN")
    check("subagent-memory: a sweep that failed with no log", sm(sm_pass + sm_passed, 0, ("2", None))[:3],
          ("UNKNOWN", [], "the sweep of the run's processes failed (exit 2): no log of the sweep"))
    check("subagent-memory: a PASS record and a sweep that ended what was left",
          sm(sm_pass + sm_passed, 0, ("0", "SUBAGENT-MEMORY sweep: markers TMPDIR=/h; rounds finding 2, 0; 2 ended\n"))[0],
          "PASS")

    check("subagent-memory: its record under the bound with exit 0 and bun's summary of 1 pass: PASS, the run's lines "
          "kept and the samples not",
          sm([sm_sample] + sm_pass + sm_passed, 0),
          ("PASS", [], f"growth 2.88 GiB <= 4.00 GiB (3087654322 <= 4294967296 bytes), {sm_of} 4100000000 bytes", sm_pass))
    check("subagent-memory: its record over the bound with exit 1 and bun's summary of 1 fail: FAIL, the growth named",
          sm(sm_fail + sm_failed, 1)[:3],
          ("FAIL", [f"growth 4.41 GiB > 4.00 GiB (4735000000 > 4294967296 bytes), {sm_of} 5800000000 bytes"], "exit 1"))
    sm_at_bound = 2000000000 + 4294967296 - 3087654322
    check("subagent-memory: a growth of exactly 4 GiB passes",
          sm([sm_record(parent=sm_at_bound, growth=4294967296)] + sm_passed, 0)[0], "PASS")
    check("subagent-memory: a growth of 4 GiB and one byte fails",
          sm([sm_record(parent=sm_at_bound + 1, growth=4294967297, verdict="FAIL"), sm_fail[-1]] + sm_failed, 1)[0], "FAIL")
    check("subagent-memory: a PASS record with its test skipped (0 pass, 1 skip) and exit 0",
          sm(sm_pass + sm_skipped, 0)[:3],
          ("UNKNOWN", [], "PASS by the record, but bun's exit 0 and summary (1 test(s) across 1 file(s); 0 pass, 1 skip, "
                          "0 fail) are not exit 0 with one test in one file, 1 pass, 0 fail and no skip or todo"))
    sm_gate = f"the test was skipped: {SUBAGENT_MEMORY_GATE} did not reach it (bun: "
    check("subagent-memory: the test skipped, no record: UNKNOWN, the gate named", sm(sm_skipped, 0)[:3],
          ("UNKNOWN", [], sm_gate + "0 pass, 1 skip, 0 fail)"))
    # What bun printed for a run whose test preload cleared the gate: the test skipped itself.
    sm_candidate = ["(skip) subagent memory > the run's processes grow by at most 4 GiB with 100 helpers on the main "
                    "thread", " 0 pass", " 1 skip", " 0 fail", "Ran 1 test across 1 file. [51.00ms]"]
    check("subagent-memory: a candidate's run that skipped the test", sm(sm_candidate, 0)[:3],
          ("UNKNOWN", [], sm_gate + "0 pass, 1 skip, 0 fail)"))
    # What bun printed for a run at 100 helpers on a host without smaps_rollup (gVisor): the test skipped
    # itself before it ran, and said why.
    sm_rollup_why = ("no /proc/self/smaps_rollup, so Pss may not divide the kernels' shared pages and 100 helpers "
                     "could give no verdict")
    sm_no_rollup = ["bun test v1.4.4 (38afee6c8)", "", "test/subagent-memory.integration.test.ts:",
                    SUBAGENT_MEMORY_SKIPPED + sm_rollup_why] + sm_candidate
    check("subagent-memory: the test skipped on a host without smaps_rollup: UNKNOWN, that named and not the gate",
          sm(sm_no_rollup, 0)[:3],
          ("UNKNOWN", [], f"the test was skipped: {sm_rollup_why} (bun: 0 pass, 1 skip, 0 fail)"))
    check("subagent-memory: bun's `Ran 0 tests` and no record",
          sm([" 0 pass", " 0 fail", "Ran 0 tests across 1 file. [5.00ms]"], 0)[:3],
          ("UNKNOWN", [], sm_gate + "0 tests; 0 pass, 0 fail)"))
    check("subagent-memory: a FAIL record with exit 1 and no summary from bun", sm(sm_fail, 1)[:3],
          ("UNKNOWN", [], "FAIL by the record, with exit 1, but bun printed no finished summary (one `Ran N tests "
                          "across M files.` line): error: expect(received).toBeLessThanOrEqual(expected)"))
    check("subagent-memory: a PASS record and exit 0 with bun's `Ran 0 tests`",
          sm(sm_pass + [" 0 pass", " 0 fail", "Ran 0 tests across 1 file. [5.00ms]"], 0)[0], "UNKNOWN")
    check("subagent-memory: a PASS record and exit 0 with no summary from bun", sm(sm_pass, 0)[0], "UNKNOWN")
    check("subagent-memory: a PASS record and bun's summary of two tests",
          sm(sm_pass + [" 2 pass", " 0 fail", "Ran 2 tests across 1 file. [96.50s]"], 0)[0], "UNKNOWN")
    check("subagent-memory: a PASS record with a todo", sm(sm_pass + [" 1 pass", " 1 todo"] + sm_passed[1:], 0)[0], "UNKNOWN")
    check("subagent-memory: a PASS record with exit 1", sm(sm_pass + sm_failed, 1)[0], "UNKNOWN")
    check("subagent-memory: a FAIL record with exit 0", sm(sm_fail + sm_passed, 0)[0], "UNKNOWN")
    # The rss control's record carries the metric its plant writes, so the reader rejects it, over the bound or not.
    sm_planted = re.search(r'MEASURE = "(\w+)"', SUBAGENT_MEMORY_PLANTS["rss"][2]).group(1)
    check("subagent-memory: the rss control's record, over the bound by the sum of resident sizes and under it by Pss: "
          "UNKNOWN, the metric named",
          sm([sm_record(metric=sm_planted, parent=3647345678, growth=4735000000, pss_growth=3087654322,
                        rss_growth=4735000000, verdict="FAIL")]
             + sm_failed, 1)[:3],
          ("UNKNOWN", [], "the result's metric is 'Rss', not 'Pss' (growth 4735000000, pss_growth 3087654322, "
                          "rss_growth 4735000000, bound 4294967296)"))
    check("subagent-memory: the rss control's record under the bound",
          sm([sm_record(metric=sm_planted)] + sm_passed, 0)[0], "UNKNOWN")
    for changed, why in ((dict(helpers=10, kernel_count=10, verdict=None),
                          "helpers 10, not 100; kernel_count 10, not 100; verdict None, not PASS or FAIL"),
                         (dict(kernel_count=99), "kernel_count 99, not 100"),
                         (dict(barrier_samples=2), "barrier_samples 2, under 3"),
                         (dict(bash_calls=19), "bash_calls 19, under 20"),
                         (dict(payload_bytes=1024), "payload_bytes 1024, not 40960"),
                         (dict(bound=4294967297), "bound 4294967297, not 4294967296")):
        check(f"subagent-memory: a record with {changed}", sm([sm_record(**changed)] + sm_passed, 0)[:3],
              ("UNKNOWN", [], f"the result record is not the row's measurement: {why}"))
    check("subagent-memory: 30 bash calls of 40 KiB is the row's measurement",
          sm([sm_record(bash_calls=30)] + sm_passed, 0)[0], "PASS")
    sm_disagree = "the result record disagrees with the processes it lists (the deciding sample's less the baseline's): "
    check("subagent-memory: a growth that is not the listed processes' sum less the baseline's",
          sm([sm_record(growth=1)] + sm_passed, 0)[:3], ("UNKNOWN", [], sm_disagree + "growth 1, not 3087654322"))

    def sm_bump(rec):
        rec["processes"][1]["measured"] += 1
        rec["processes"][1]["pss"] += 1

    check("subagent-memory: a kernel listed with a byte more than the record's figures",
          sm([sm_record(edit=sm_bump)] + sm_passed, 0)[:3],
          ("UNKNOWN", [], sm_disagree + "growth 3087654322, not 3087654323; kernels 1500000000, not 1500000001; "
                          "pss_growth 3087654322, not 3087654323"))
    sm_daemon = dict(others=600000000, growth=3687654322)
    check("subagent-memory: an other process with the run's marker counts in the growth",
          sm([sm_record(**sm_daemon)] + sm_passed, 0)[:3],
          ("PASS", [], "growth 3.43 GiB <= 4.00 GiB (3687654322 <= 4294967296 bytes), the Pss of the parent, its 100 "
                       "kernels and 1 other process(es) with the run's marker at the largest of 3 barrier samples less "
                       "that of the 1 at the baseline; the sum of resident sizes grew 4700000000 bytes"))
    check("subagent-memory: a record that leaves out of its list the other process its figures count",
          sm([sm_record(edit=lambda rec: rec["processes"].pop(), **sm_daemon)] + sm_passed, 0)[:3],
          ("UNKNOWN", [], sm_disagree + "growth 3687654322, not 3087654322; others 600000000, not 0; "
                          "pss_growth 3687654322, not 3087654322; rss_growth 4700000000, not 4100000000"))
    sm_other = sm([sm_record(others=4831838208, growth=3087654322 + 4831838208, verdict="FAIL"), sm_fail[-1]]
                  + sm_failed, 1)
    check("subagent-memory: the other control's record, 4.5 GiB in a marked process that is no kernel: FAIL",
          (sm_other[0], "growth 7.38 GiB > 4.00 GiB" in sm_other[1][0], "1 other process(es)" in sm_other[1][0]),
          ("FAIL", True, True))
    sm_unlisted = ("is no list of counted processes, each with a whole pid, start, measured, pss and rss and a role of "
                   "parent, kernel or other")
    sm_unlike = "the result record's processes are not two samples of one run: "
    for edit, why in ((lambda rec: rec.pop("processes"), f"the result record's processes {sm_unlisted}"),
                      (lambda rec: rec["processes"][-1].update(role="daemon"), f"the result record's processes {sm_unlisted}"),
                      (lambda rec: rec["baseline_processes"][0].update(pss=True),
                       f"the result record's baseline_processes {sm_unlisted}"),
                      (lambda rec: rec["processes"][1].update(role="parent"), sm_unlike + "processes has 2 parents, not one"),
                      (lambda rec: rec["processes"].append(dict(rec["processes"][1])),
                       sm_unlike + "processes counts a pid twice"),
                      (lambda rec: [e.update(pid=200) for e in rec["processes"] if e["role"] == "kernel"],
                       sm_unlike + "processes counts a pid twice"),
                      (lambda rec: rec["processes"][0].update(measured=1), sm_unlike + "processes has a figure that is not its Pss"),
                      (lambda rec: rec["baseline_processes"].append(
                          {"pid": 200, "start": 5200, "role": "kernel", "measured": 1, "pss": 1, "rss": 1}),
                       sm_unlike + "baseline_processes counts a kernel"),
                      (lambda rec: rec["baseline_processes"][0].update(start=1),
                       sm_unlike + "the baseline's parent (pid, start) (100, 1) is not the deciding sample's (100, 5100)"),
                      (lambda rec: rec["baseline_processes"][0].update(pid=101),
                       sm_unlike + "the baseline's parent (pid, start) (101, 5100) is not the deciding sample's (100, 5100)")):
        check(f"subagent-memory: a record whose lists break a rule: {why}", sm([sm_record(edit=edit)] + sm_passed, 0)[:3],
              ("UNKNOWN", [], why))
    check("subagent-memory: a PASS verdict on a growth over the bound",
          sm([sm_record(parent=3647345678, growth=4735000000)] + sm_passed, 0)[0], "UNKNOWN")
    check("subagent-memory: no verdict at 100 helpers (no smaps_rollup)",
          sm([sm_record(verdict=None, smaps_rollup=False)] + sm_passed, 0)[:3],
          ("UNKNOWN", [], "the result record is not the row's measurement: smaps_rollup False, not true; verdict None, "
                          "not PASS or FAIL"))
    check("subagent-memory: a PASS record without smaps_rollup, which the test never writes",
          sm([sm_record(smaps_rollup=False)] + sm_passed, 0)[:3],
          ("UNKNOWN", [], "the result record is not the row's measurement: smaps_rollup False, not true"))
    check("subagent-memory: a record with no smaps_rollup", sm([sm_record(smaps_rollup=None)] + sm_passed, 0)[0], "UNKNOWN")
    check("subagent-memory: a figure as text", sm([sm_record(baseline="412345678")] + sm_passed, 0)[:3],
          ("UNKNOWN", [], "the result record has no whole number for baseline"))
    check("subagent-memory: a count as true", sm([sm_record(barrier_samples=True)] + sm_passed, 0)[0], "UNKNOWN")
    check("subagent-memory: a record that is no object", sm([SUBAGENT_MEMORY_RESULT + "[1, 2]"] + sm_passed, 0)[:3],
          ("UNKNOWN", [], "the test's result record is no JSON object"))
    check("subagent-memory: a record that is no JSON", sm([SUBAGENT_MEMORY_RESULT + "{"] + sm_passed, 0)[0], "UNKNOWN")
    check("subagent-memory: two records", sm(sm_pass + [sm_record()] + sm_passed, 0)[0], "UNKNOWN")
    sm_none = "error: barrier sample 2: kernel 4242 has exited"
    check("subagent-memory: no complete measurement at the barrier: UNKNOWN, the test's error named",
          sm([sm_run[0], sm_none] + sm_failed, 1)[:3],
          ("UNKNOWN", [], f"exit 1, and the test printed 0 result records, not one: {sm_none}"))
    # The test prints its record only after a verified teardown, so a teardown that fails leaves none.
    sm_teardown = "error: kernel(s) 4242 did not exit"
    check("subagent-memory: a teardown that failed: UNKNOWN, its error named",
          sm(sm_run + [sm_teardown] + sm_failed, 1)[:3],
          ("UNKNOWN", [], f"exit 1, and the test printed 0 result records, not one: {sm_teardown}"))
    check("subagent-memory: a record over the bound whose test failed in its teardown: UNKNOWN, not FAIL",
          sm(sm_run + [sm_record(**sm_over), sm_teardown] + sm_failed, 1)[:3],
          ("UNKNOWN", [], f"FAIL by the record, but the test's errors are not the bound's assertion alone: {sm_teardown}"))
    check("subagent-memory: a record over the bound with the bound's assertion and another error",
          sm(sm_fail + [sm_teardown] + sm_failed, 1)[0], "UNKNOWN")
    check("subagent-memory: the time bound", sm(sm_pass, 124)[:3],
          ("UNKNOWN", [], "exit 124: the time bound or a signal ended the test"))
    check("subagent-memory: no log", sm(None, 0)[:3], ("UNKNOWN", [], "no log of the test's run"))
    # Its controls: each lands after its anchor at the anchor's indent, or (rss) in the anchor's place.
    smtree = os.path.join(d, "sm-tree")
    sm_growth_of = "\tconst growthOf = (s: Sample): number => measured(s) - baseline;"
    for what, body in (("parent", "\t\tlet a;\n\t\t\tsessionCreatedAt = performance.now();\n\t\t\tb();\n"),
                       ("kernel", '"""doc"""\n\nfrom __future__ import annotations\n\nimport ast\n'),
                       ("rss", 'const BOUND = 1;\nconst MEASURE = "Pss";\nconst MODEL = "m";\n'),
                       ("other", f"\tconst baseline = measured(base);\n{sm_growth_of}\n\n\tchild.stdin.write(prompt);\n")):
        p = os.path.join(smtree, SUBAGENT_MEMORY_PLANTS[what][0])
        os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w").write(body)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            cmd_subagent_memory_plant(what, smtree)
        check(f"the subagent memory control {what}: where it lands",
              (open(p).read().split("\n")[1:4], buf.getvalue().split(": ")[1]),
              {"parent": (["\t\t\tsessionCreatedAt = performance.now();", "\t\t\t" + SUBAGENT_MEMORY_PLANTS["parent"][2], "\t\t\tb();"],
                          f"{SUBAGENT_MEMORY_PLANTS['parent'][0]}:3"),
               "kernel": (["", "from __future__ import annotations", SUBAGENT_MEMORY_PLANTS["kernel"][2]],
                          f"{SUBAGENT_MEMORY_PLANTS['kernel'][0]}:4"),
               "rss": (['const MEASURE = "Rss";', 'const MODEL = "m";', ""], f"{SUBAGENT_MEMORY_UNIT}:2"),
               "other": ([sm_growth_of, "\t" + SUBAGENT_MEMORY_PLANTS["other"][2], ""], f"{SUBAGENT_MEMORY_UNIT}:3")}[what])
    check("the subagent memory control kernel is Python", compile(SUBAGENT_MEMORY_PLANTS["kernel"][2], "runner.py", "exec") is not None, True)
    sm_program = re.search(r'"-c", "(.*?)"\]', SUBAGENT_MEMORY_PLANTS["other"][2]).group(1).replace("\\n", "\n")
    check("the subagent memory control other: a Python process with the run's marker that fills and keeps 4.5 GiB",
          (compile(sm_program, "other.py", "exec") is not None, "b'x' * (4608 << 20)" in sm_program,
           4608 << 20 == 4.5 * 1024 ** 3, "TMPDIR: tmp }" in SUBAGENT_MEMORY_PLANTS["other"][2]),
          (True, True, True, True))
    for what, tree, said in (("rss", smtree, f"`{SUBAGENT_MEMORY_PLANTS['rss'][1]}`"), ("both", smtree, "'both'"),
                             ("parent", os.path.join(d, "sm-empty-tree"), f"{SUBAGENT_MEMORY_PLANTS['parent'][0]} for")):
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                cmd_subagent_memory_plant(what, tree)
            stopped_plant = None
        except SystemExit as e:
            stopped_plant = str(e.code)
        check(f"the subagent memory control {what} with no place for it, no such control or no such file, stops",
              stopped_plant is not None and said in stopped_plant, True)

    # The bazel-lock row: parse_bazel_lock on what gen-bazel-lock.ts --check prints, against a tree whose
    # MODULE.bazel.lock records three Cargo files, an environment variable and a repository mapping. The
    # stale line's words are Bazel 9.2.0's (SingleExtensionEvalFunction, RepoRecordedInput), as Job
    # infra-5336-bazel-lock-regenerate-f95t5 printed them at Cut17 d4db2228; several reasons are joined
    # by commas, and only the first recorded input that differs is named.
    ltree = os.path.join(d, "bazel-lock-tree")
    os.makedirs(os.path.join(ltree, "crates", "a"))
    lfiles = {"Cargo.lock": "# lock\n", "Cargo.toml": "[workspace]\n", "crates/a/Cargo.toml": "[package]\n"}
    for p, body in lfiles.items():
        open(os.path.join(ltree, p), "w").write(body)
    lsha = {p: hashlib.sha256(body.encode()).hexdigest() for p, body in lfiles.items()}
    lext = "@@rules_rust+//crate_universe:extensions.bzl%crate"

    def lock(recorded=None):
        """The tree's lock, recording each file as it is, or by the sha256 RECORDED gives for its path."""
        rec = dict(lsha, **(recorded or {}))
        inputs = ["ENV:CARGO_BAZEL_REPIN \\0"] + [f"FILE:@@//{p} {h}" for p, h in rec.items()] + ["REPO_MAPPING:,x y"]
        json.dump({"lockFileVersion": 28, "moduleExtensions": {lext: {"general": {"recordedInputs": inputs}}}},
                  open(os.path.join(ltree, "MODULE.bazel.lock"), "w"))

    up = ("Starting local Bazel server (9.2.0) and connecting to it...\nINFO: All requested repos fetched successfully.\n"
          "MODULE.bazel.lock is up to date.\n")
    hint = ("gen-bazel-lock: check failed. If bazel reported `MODULE.bazel.lock is no longer up-to-date`, run `bun run "
            "gen:bazel-lock` and commit the result.\n")

    def gone(reason):
        return (f"ERROR: MODULE.bazel.lock is no longer up-to-date because {reason}. Please run `bazel mod deps "
                f"--lockfile_mode=update` to update your lockfile.\n{hint}")

    def changed(what):
        return f"an input to the extension '{lext}' changed: {what}"

    def bl(text, ex="8"):
        r = parse_bazel_lock(write("bl.log", text) if text is not None else os.path.join(d, "absent-bl.log"), ex, 9, ltree)
        return r["status"], r["failures"], r["note"], r["passed"], r["failed"]

    def sn(t):
        """A reading's status and note."""
        return t[0], t[2]

    a64, b64, c64 = "a" * 64, "b" * 64, "c" * 64
    lock()
    check("bazel-lock: current, each recorded file as it is", bl(up, "0"),
          ("PASS", [], "current: Bazel reads each recorded input as it is, and each of the 3 files the lock records is as "
           "recorded", 3, 0))
    lock({"Cargo.lock": a64, "Cargo.toml": b64})
    file_lock = changed("file info or contents of @@//Cargo.lock changed")
    stale_two = ("FAIL", [f"@@//Cargo.lock: the lock records sha256 {a64[:12]}, the file is {lsha['Cargo.lock'][:12]}; Bazel names it",
                          f"@@//Cargo.toml: the lock records sha256 {b64[:12]}, the file is {lsha['Cargo.toml'][:12]}"],
                 f"stale: Bazel says {file_lock}; the lock's record differs from the file for 2 of the 3 files it records", 1, 2)
    check("bazel-lock: Bazel names a file, and each file whose record differs is named", bl(gone(file_lock)), stale_two)
    check("bazel-lock: the same in Bazel's colours", bl("\x1b[31m\x1b[1mERROR: \x1b[0m" + gone(file_lock)[len("ERROR: "):]), stale_two)
    env_only = changed("environment variable CARGO_BAZEL_DEBUG changed: <unset> -> '1'")
    lock()
    r = bl(gone(env_only))
    check("bazel-lock: an environment variable alone reads UNKNOWN with Bazel's words",
          (r[0], r[1], "names no file of the tree: " + env_only + ". That is an environment variable" in r[2]), ("UNKNOWN", [], True))
    lock({"Cargo.toml": b64})
    check("bazel-lock: an environment variable named first, a file differing too: UNKNOWN, the file noted",
          (bl(gone(env_only))[0], bl(gone(env_only))[2].endswith("; the lock's record also differs from the file for Cargo.toml")),
          ("UNKNOWN", True))
    usages = f"the usages of the extension '{lext}' have changed"
    check("bazel-lock: a file among several reasons fails",
          bl(gone(usages + "," + changed("file info or contents of @@//Cargo.toml changed")))[:2],
          ("FAIL", [f"@@//Cargo.toml: the lock records sha256 {b64[:12]}, the file is {lsha['Cargo.toml'][:12]}; Bazel names it"]))
    check("bazel-lock: the usages alone read UNKNOWN", bl(gone(usages))[0], "UNKNOWN")
    check("bazel-lock: current to Bazel while a record differs: the readings disagree",
          sn(bl(up, "0")), ("UNKNOWN", "Bazel reads the lock current, and its record of Cargo.toml differs from the file: the two "
                                         "readings disagree"))
    lock({"crates/b/Cargo.toml": c64})
    check("bazel-lock: a recorded file the tree lacks",
          bl(gone(changed("file info or contents of @@//crates/b/Cargo.toml changed")))[:2],
          ("FAIL", [f"@@//crates/b/Cargo.toml: the lock records sha256 {c64[:12]}, the file is missing; Bazel names it"]))
    lock()
    check("bazel-lock: Bazel names a file whose record is as the file is", bl(gone(file_lock))[:2],
          ("FAIL", ["@@//Cargo.lock: Bazel names it, and the lock's record of it is as the file is"]))
    check("bazel-lock: gen-bazel-lock's hint alone is no stale lock", sn(bl("FATAL: Bazel could not start\n" + hint, "1")),
          ("UNKNOWN", "exit 1, and Bazel neither read the lock current nor said why it is stale: FATAL: Bazel could not start"))
    check("bazel-lock: exit 0 with no up-to-date line", bl("INFO: All requested repos fetched successfully.\n", "0")[0], "UNKNOWN")
    check("bazel-lock: the time bound", sn(bl(up, "124")), ("UNKNOWN", "exit 124: the time bound or a signal ended the check"))
    check("bazel-lock: no log", sn(bl(None)), ("UNKNOWN", "no log of the check"))
    json.dump({"lockFileVersion": 28, "moduleExtensions": {lext: {"general": {"recordedInputs": ["ENV:REPIN \\0"]}}}},
              open(os.path.join(ltree, "MODULE.bazel.lock"), "w"))
    check("bazel-lock: a lock that records no file compared nothing", sn(bl(up, "0")),
          ("UNKNOWN", "Bazel reads the lock current, and it records no file of the tree, so no file was compared"))
    open(os.path.join(ltree, "MODULE.bazel.lock"), "w").write("{ not json")
    check("bazel-lock: a lock that does not read", bl(up, "0")[0], "UNKNOWN")
    # The plant on a current tree: Cargo.toml no longer as recorded, and Bazel names it.
    lock()
    with contextlib.redirect_stdout(io.StringIO()):
        cmd_plant("bazel-lock", ltree)
    r = bl(gone(changed("file info or contents of @@//Cargo.toml changed")))
    check("bazel-lock: the plant fails the row, its one failure naming the planted file",
          (r[0], [f.startswith(PLANTS["bazel-lock"][2]) for f in r[1]]), ("FAIL", [True]))

    # The summary: a unit no job reported is UNKNOWN, and so is its row (the silent-shard control):
    # a pi-shell binary, a clippy crate, a platform, a cargo workspace of the rustfmt row and the memory bench.
    fmt_ws = rustfmt_workspaces()
    silent = {("set-root", "pi-shell::zle_pty", "root"), ("clippy", "pi-vfs", "runner"), ("windows", PLATFORM_CRATES, "runner"),
              ("rustfmt", fmt_ws[-1], "runner"), ("membench", MEMBENCH_UNIT, "runner")}
    res = os.path.join(d, "res")
    build = os.path.join(d, "build")
    os.makedirs(res)
    os.makedirs(build)
    target = os.path.join(d, "target")
    meta = {"rust-binaries": {
        "x": {"binary-id": "pi-shell", "binary-path": f"{target}/debug/deps/pi_shell-1"},
        "y": {"binary-id": "pi-shell::zle_pty", "binary-path": f"{target}/debug/deps/zle_pty-1"},
        "z": {"binary-id": "pi-vcs", "binary-path": f"{target}/debug/deps/pi_vcs-1"},
    }}
    json.dump(meta, open(os.path.join(build, "binaries-metadata.json"), "w"))
    exp, _ = expected_units(build)
    paths = {}
    for i, (row, unit, who) in enumerate(exp):
        paths[(row, unit, who)] = os.path.join(res, f"{i}.json")
        if (row, unit, who) in silent:
            continue
        json.dump(result(row, unit, who, "PASS", 0, 1, passed=1, tests=[("t", 1.0)]),
                  open(paths[(row, unit, who)], "w"))

    known_file = os.path.join(d, "known.txt")
    open(known_file, "w").write("# none\n")

    def summary(rust="rust_test=success rust_test_macos=success", cli=False):
        """cmd_summary on res, with rust as SC_RUST_TESTS (as sami-checks.yml always passes it), or without it for None;
        with cli, as `sc.py summary` runs it (summary_main)."""
        kept = os.environ.pop("SC_RUST_TESTS", None)
        if rust is not None:
            os.environ["SC_RUST_TESTS"] = rust
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                rc = summary_main([res, build, known_file]) if cli else cmd_summary(res, build, known_file)
        finally:
            os.environ.pop("SC_RUST_TESTS", None)
            if kept is not None:
                os.environ["SC_RUST_TESTS"] = kept
        return rc, buf.getvalue()

    rc, out = summary()
    check("summary exit with a silent unit", rc, 2)
    check("summary names the silent unit UNKNOWN", "`pi-shell::zle_pty` (root): UNKNOWN: no result" in out, True)
    check("summary row of the silent unit", "| pi-shell set (root) | **UNKNOWN** | 1 / 0 / 0 / 1 |" in out, True)
    check("summary other rows pass", "| pi-shell set (runner) | **PASS** | 2 / 0 / 0 / 0 |" in out, True)
    check("summary names the silent clippy crate UNKNOWN", "`pi-vfs` (runner): UNKNOWN: no result" in out, True)
    check("summary row of the silent clippy crate",
          "| clippy --tests, every lint a warning, per crate (failed: findings beyond clippy-baseline.txt) | **UNKNOWN** | 5 / 0 / 0 / 1 |" in out, True)
    check("summary row of the silent platform",
          "| Windows: pi-shell (platform checks), temp-remove (bun test) | **UNKNOWN** | 1 / 0 / 0 / 1 |" in out, True)
    check("summary row of a platform that reported", "| macOS: pi-shell, platform checks | **PASS** | 1 / 0 / 0 / 0 |" in out, True)
    check("summary names the silent rustfmt workspace UNKNOWN", f"`{fmt_ws[-1]}` (runner): UNKNOWN: no result" in out, True)
    check("summary row of the silent rustfmt workspace",
          f"| rustfmt: cargo fmt --check, per cargo workspace | **UNKNOWN** | {len(fmt_ws) - 1} / 0 / 0 / 1 |" in out, True)
    check("summary row of the silent memory bench",
          (f"`{MEMBENCH_UNIT}` (runner): UNKNOWN: no result" in out,
           "| pi-shell memory bench, release (benches/memory.rs: its PASS/MISS targets) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out),
          (True, True))
    # And the same with every unit present passes.
    for row, unit, who in sorted(silent):
        # The root unit's file is silent.json: a later case replaces it under that name.
        name = "silent.json" if row == "set-root" else f"silent-{row}.json"
        json.dump(result(row, unit, who, "PASS", 0, 1, passed=1), open(os.path.join(res, name), "w"))
    rc, _ = summary()
    check("summary exit when every unit passed", rc, 0)
    # The summary's exit (SUMMARY_EXIT), each case planted on the passing results above: a row that
    # failed exits 1; a row that could not be read, with no fault, exits 2, never 1; both together exit
    # 1, also as two units of one row, which then reads FAIL; every row passing exits 0. Its first
    # line under the verdict says which, and why, naming the rows.
    set_a, set_b = sorted(k for k in paths if k[0] == "set-runner")
    ck = next(k for k in paths if k[0] == "checkts")
    passing = {k: open(paths[k]).read() for k in (set_a, set_b, ck)}
    set_title, ck_title = (next(t for t, k in ROWS if k == key) for key in ("set-runner", "checkts"))

    def planted_unit(k, s):
        return result(*k, s, 101 if s == "FAIL" else 124, 1, failed=int(s == "FAIL"), failures=["planted::fault"] if s == "FAIL" else [],
                      note="" if s == "FAIL" else "planted: it could not be read")

    def planted_exit(planted, cli=False):
        """(the exit, the summary's exit line, the summary) with planted {unit: FAIL or UNKNOWN}."""
        for k, text in passing.items():
            open(paths[k], "w").write(text)
        for k, s in planted.items():
            json.dump(planted_unit(k, s), open(paths[k], "w"))
        rc, out = summary(cli=cli)
        return rc, next((ln for ln in out.splitlines() if ln.startswith("**Exit ")), None), out

    rc, ln, out = planted_exit({set_a: "FAIL"})
    check("summary exit: a row that failed exits 1", (rc, ln),
          (1, f"**Exit 1 (FAIL)**: it found a fault: these rows read FAIL: {set_title} (`set-runner`)."))
    rc, ln, out = planted_exit({ck: "UNKNOWN"})
    check("summary exit: a row that could not be read, and no fault, exits 2", (rc, ln),
          (2, f"**Exit 2 (UNKNOWN)**: it found no fault, but these rows could not be read and read UNKNOWN: {ck_title} "
              "(`checkts`). This run did not look at everything it was to check; each reason is in the list below. "
              "2 is not the failure code."))
    rc, ln, out = planted_exit({set_a: "FAIL", ck: "UNKNOWN"})
    check("summary exit: a row that failed and a row that could not be read exit 1", (rc, ln),
          (1, f"**Exit 1 (FAIL)**: it found a fault: these rows read FAIL: {set_title} (`set-runner`). These rows could "
              f"not be read either and read UNKNOWN: {ck_title} (`checkts`). A fault outranks a row that could not be "
              "read, so the exit is 1, not 2."))
    rc, ln, out = planted_exit({set_a: "FAIL", set_b: "UNKNOWN"})
    check("summary exit: a unit that failed beside one that could not be read: the row reads FAIL, exit 1",
          (rc, f"| {set_title} | **FAIL** | 0 / 0 / 1 / 1 |" in out,
           f"`{set_b[1]}` (runner): UNKNOWN: planted: it could not be read" in out),
          (1, True, True))
    rc, ln, out = planted_exit({})
    check("summary exit: every row passed exits 0", (rc, ln),
          (0, "**Exit 0 (PASS)**: every row that ran passed (a KNOWN row, whose only failures are on the known-failure "
              "list, passes)."))
    # A summary that stops before its verdict judged no row: `sc.py summary` (summary_main) exits 2,
    # and says so, for a known-failure list it cannot read and for a result with no row.

    def stopped(results, known):
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
            rc = summary_main([results, build, known])
        return rc, "UNKNOWN: the summary stopped before its verdict" in err.getvalue(), err.getvalue()

    bad_known = os.path.join(d, "bad-known.txt")
    open(bad_known, "w").write("set-runner\trunner\tpi-shell\n")
    rc, said, err = stopped(res, bad_known)
    check("summary exit: a known-failure list it cannot read exits 2", (rc, said, "not five tab-separated fields" in err),
          (2, True, True))
    no_row = os.path.join(d, "res-no-row")
    os.makedirs(no_row)
    json.dump({"reason": "compiler-message"}, open(os.path.join(no_row, "cargo.json"), "w"))
    rc, said, err = stopped(no_row, known_file)
    check("summary exit: a result with no row exits 2", (rc, said, "KeyError: 'row'" in err), (2, True, True))
    rc, said, err = stopped(res, os.path.join(d, "no-such-known.txt"))
    check("summary exit: a known-failure list that is not there exits 2", (rc, said, "is not a file" in err), (2, True, True))
    # A summary that cannot write its verdict file, or its summary, keeps a fault it found at FAIL (1)
    # and turns a pass into UNKNOWN (2): a pass that nobody can read is no pass.
    @contextlib.contextmanager
    def environ(**kv):
        kept = {k: os.environ.get(k) for k in kv}
        os.environ.update(kv)
        try:
            yield
        finally:
            for k, v in kept.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    unwritable = os.path.join(d, "verdict-is-a-directory")
    os.makedirs(unwritable)
    with environ(SC_VERDICT=unwritable), contextlib.redirect_stderr(io.StringIO()) as err:
        rc_fail, ln_fail, _ = planted_exit({set_a: "FAIL"}, cli=True)
        rc_pass, ln_pass, out_pass = planted_exit({}, cli=True)
    check("summary exit: a fault whose verdict file cannot be written still exits 1",
          (rc_fail, (ln_fail or "").startswith("**Exit 1 (FAIL)**")), (1, True))
    check("summary exit: a pass whose verdict file cannot be written reads UNKNOWN and exits 2",
          (rc_pass, (ln_pass or "").startswith("**Exit 2 (UNKNOWN)**: every row that ran passed, but the verdict file"),
           '"verdict":"UNKNOWN"' in out_pass, "UNKNOWN: the verdict file" in err.getvalue()), (2, True, True, True))

    class Full(io.StringIO):
        """A stdout that cannot be written (as /dev/full)."""
        def write(self, s):
            raise OSError(28, "No space left on device")

    full_verdict = os.path.join(d, "verdict-of-a-full-stdout.json")
    full = {}
    for name, planted in (("fail", {set_a: "FAIL"}), ("pass", {})):
        planted_exit(planted)
        with environ(SC_VERDICT=full_verdict, SC_RUST_TESTS="rust_test=success rust_test_macos=success"), \
                contextlib.redirect_stdout(Full()), contextlib.redirect_stderr(io.StringIO()) as err:
            try:
                rc = cmd_summary(res, build, known_file)
            except OSError as e:
                rc = f"raised {e}"
        full[name] = (rc, json.load(open(full_verdict))["verdict"], "the summary could not be written" in err.getvalue())
    check("summary exit: a summary that cannot be written keeps a fault at 1 and turns a pass into UNKNOWN, 2",
          full, {"fail": (1, "FAIL", True), "pass": (2, "UNKNOWN", True)})
    planted_exit({})
    # The workflow's own Summary step (sami-checks.yml), run as the summary job runs it: `bash -e -o
    # pipefail` (its defaults.run.shell), through `sc.py summary`. The step ends with the summary's
    # exit, also when a command after the summary fails: a result that cannot be opened stops the
    # summary (2) and the results.json export after it, which must not end the step 1.
    step_run = subprocess.run(["yq", "-r", '.jobs.summary.steps[] | select(.name == "Summary") | .run', WORKFLOW],
                              capture_output=True, text=True).stdout
    check("summary step: the workflow's Summary step is read", ("sc.py summary" in step_run, 'exit "$rc"' in step_run), (True, True))

    def mirror(root, dst, files):
        """dst: links to every entry of root, but each file of files {rel (a path under root): text},
        which holds its text, in directories of links to the rest."""
        def farm(src, at):
            os.makedirs(at)
            for name in os.listdir(src) if os.path.isdir(src) else ():
                os.symlink(os.path.join(src, name), os.path.join(at, name))
        farm(root, dst)
        for rel, text in files.items():
            src, at = root, dst
            *dirs, name = rel.split("/")
            for part in dirs:
                src, at = os.path.join(src, part), os.path.join(at, part)
                if os.path.islink(at):
                    os.remove(at)
                if not os.path.isdir(at):
                    farm(src, at)
            if os.path.lexists(os.path.join(at, name)):
                os.remove(os.path.join(at, name))
            open(os.path.join(at, name), "w").write(text)

    def put(root, rel, text):
        """The file rel under root, holding text."""
        os.makedirs(os.path.dirname(os.path.join(root, rel)), exist_ok=True)
        open(os.path.join(root, rel), "w").write(text)

    def tested_tree(tree, files=None, links=None):
        """tree/, the tested commit's checkout: the repository's own lists (.github/sami-checks/*.txt
        and .github/sami/*.txt), each a regular file, but each of files {rel: text} holding its text,
        or holding no file at all where its text is None, and each of links {rel: text} a link to a
        file outside tree/ that holds text."""
        for sub in (".github/sami-checks", ".github/sami"):
            os.makedirs(os.path.join(tree, sub))
            for name in os.listdir(os.path.join(tool_root, sub)):
                if name.endswith(".txt"):
                    shutil.copyfile(os.path.join(tool_root, sub, name), os.path.join(tree, sub, name))
        for rel, text in (files or {}).items():
            if text is None:
                if os.path.lexists(os.path.join(tree, rel)):
                    os.remove(os.path.join(tree, rel))
                continue
            put(tree, rel, text)
        for rel, text in (links or {}).items():
            target = os.path.join(os.path.dirname(tree), "outside-the-tree-" + rel.replace("/", "-"))
            open(target, "w").write(text)
            if os.path.lexists(os.path.join(tree, rel)):
                os.remove(os.path.join(tree, rel))
            os.symlink(target, os.path.join(tree, rel))

    # A `logs` value that makes a directory at its path, not a file.
    as_dir = object()

    def run_step(planted, dangling=False, unwritable=None, lists=None, printed=None, rows="set-runner,checkts", logs=None):
        """(the step's exit, its output, the verdict file's verdict, summary.md, the step summary, the
        notice's verdict, the skip-lines unit's status, the verdict file's rows) of the Summary step
        on a private copy of the passing results, with planted {unit: FAIL or UNKNOWN}. unwritable
        names one report the step cannot write: output (the job's output), step-summary, or
        results-json. lists: (the dispatch branch's lists that differ from the repository's {rel:
        text}, the tested commit's {rel: text}, and the tested commit's {rel: text} that are links
        to a file outside its checkout), as tool/ and tree/ hold them in the summary job
        (tested_tree); None: the repository's own in both. printed: a line a passing test printed,
        in a libtest log among the results. rows: the plan's SC_ROWS. logs: {path under results:
        its text, None for a link to a file that is not there, or as_dir for a directory}, this run's
        own reports."""
        w = tempfile.mkdtemp(prefix="step-run-", dir=d)
        tool, tree = os.path.join(w, "tool"), os.path.join(w, "tree")
        if lists is None:
            os.symlink(tool_root, tool)
            os.symlink(tool_root, tree)
        else:
            mirror(tool_root, tool, lists[0])
            tested_tree(tree, *lists[1:])
        sc_dir = os.path.join(w, "sc")
        shutil.copytree(res, os.path.join(sc_dir, "results"))
        shutil.copytree(build, os.path.join(sc_dir, "build"))
        if printed is not None:
            put(sc_dir, "results/sc-res-probe/logs/probe.log",
                json.dumps({"type": "test", "event": "ok", "name": "probe::prints", "stdout": printed + "\n"}) + "\n")
        for k, s in planted.items():
            json.dump(planted_unit(k, s), open(os.path.join(sc_dir, "results", os.path.basename(paths[k])), "w"))
        if dangling:
            os.symlink(os.path.join(w, "gone.json"), os.path.join(sc_dir, "results", "unreadable.json"))
        if unwritable == "results-json":
            os.makedirs(os.path.join(sc_dir, "report", "results.json"))
        for rel, lines in (logs or {}).items():
            at = os.path.join(sc_dir, "results", rel)
            os.makedirs(os.path.dirname(at), exist_ok=True)
            if lines is None:
                os.symlink(os.path.join(w, "gone-" + os.path.basename(rel)), at)
            elif lines is as_dir:
                os.makedirs(at)
            else:
                open(at, "w").write(lines)
        if "skipforms" in rows.split(","):
            # Where the run plans the skip prints row, the step writes its run-time unit itself, as
            # the summary job's does: the passing fixture's own copy would be a second result for it.
            fixture = os.path.join(sc_dir, "results", os.path.basename(paths[("skipforms", "runtime", "runner")]))
            if os.path.exists(fixture):
                os.remove(fixture)
        step_summary = "/dev/full" if unwritable == "step-summary" else os.path.join(w, "step-summary.md")
        env = dict(os.environ, SC=sc_dir, SC_VERDICT=os.path.join(sc_dir, "report", "verdict.json"),
                   GITHUB_STEP_SUMMARY=step_summary,
                   GITHUB_OUTPUT="/dev/full" if unwritable == "output" else os.path.join(w, "output"),
                   SC_PLATFORMS="", SC_SILENT="", SC_PLANT="", SC_COMMIT="selftest", SC_ROWS=rows,
                   SC_RUST_TESTS="rust_test=success rust_test_macos=success", SC_TREE=tree)
        p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step_run], cwd=w, env=env,
                           capture_output=True, text=True)

        def text(path):
            try:
                return open(path, encoding="utf-8").read()
            except OSError:
                return ""

        out = p.stdout + p.stderr
        verdict_file = text(env["SC_VERDICT"])
        notice = next((ln.split("::", 2)[2] for ln in out.splitlines() if ln.startswith("::notice title=sami-checks verdict::")), "")
        try:
            skip_lines_status = json.load(open(os.path.join(sc_dir, "results", "sc-skip-lines", "skip-lines.json")))["status"]
        except (OSError, ValueError):
            skip_lines_status = None
        return (p.returncode, out, json.loads(verdict_file)["verdict"] if verdict_file else None,
                text(os.path.join(sc_dir, "report", "summary.md")), "" if step_summary == "/dev/full" else text(step_summary),
                json.loads(notice)["verdict"] if notice else None, skip_lines_status,
                json.loads(verdict_file)["rows"] if verdict_file else None)

    # Each case is a step of its own on its own copy, so they run side by side (4 at a time, the
    # runner's cores): one after another they would add about 20 s to the plan job.
    planted_exit({})
    step_cases = {"pass": ({},), "fail": ({set_a: "FAIL"},), "unknown": ({ck: "UNKNOWN"},),
                  "fail and unknown": ({set_a: "FAIL", ck: "UNKNOWN"},), "dangling": ({}, True)}
    for what in ("results-json", "step-summary", "output"):
        step_cases[what] = ({}, False, what)
        step_cases[what + ", a fault"] = ({set_a: "FAIL"}, False, what)
    # Every list the step reads is the tested commit's (tree/), not the dispatch branch's (tool/).
    # known-failures.txt: an entry for the passing test `t` that only the tree's list has is listed
    # for removal and fails the step; one that only the tool's list has is not read.
    known_rel = ".github/sami-checks/known-failures.txt"
    listed = "selftest: an entry whose test passes"
    entry = "\t".join((set_a[0], set_a[2], set_a[1], "t", listed)) + "\n"
    step_cases["the tree's list"] = ({}, False, None, ({known_rel: "# none\n"}, {known_rel: entry}))
    step_cases["the tool's list"] = ({}, False, None, ({known_rel: entry}, {known_rel: "# none\n"}))
    # A list reached through a link is not the file the tested commit holds: the planted failure
    # that the linked entry would make KNOWN stops the summary at UNKNOWN (2), with no verdict, and
    # the same entry as the tree's own file reads KNOWN (the control).
    fault_entry = "\t".join((set_a[0], set_a[2], set_a[1], "planted::fault", "selftest: known")) + "\n"
    step_cases["a fault, its entry the tree's file"] = ({set_a: "FAIL"}, False, None, ({}, {known_rel: fault_entry}))
    step_cases["a fault, its entry through a link"] = ({set_a: "FAIL"}, False, None, ({}, {}, {known_rel: fault_entry}))
    # skip-forms-not-markers.txt (sc.py skip-lines, the run-time half of skip-forms): a line a passing
    # test printed that says it checked nothing, which only one of the lists names. The scan of this
    # run's output is that row's unit, so these cases plan the row; the list itself is read whatever
    # the plan, which the link case below shows.
    not_markers_rel = ".github/sami-checks/skip-forms-not-markers.txt"
    nm_said = "selftest probe: it checked nothing of the kind"
    nm_entry = f"crates/probe/src/lib.rs\t{nm_said}\tselftest: no skip\n"
    planned = "set-runner,checkts,skipforms"
    step_cases["skip-lines, the tree's list"] = ({}, False, None, ({not_markers_rel: "# none\n"}, {not_markers_rel: nm_entry}), nm_said, planned)
    step_cases["skip-lines, the tool's list"] = ({}, False, None, ({not_markers_rel: nm_entry}, {not_markers_rel: "# none\n"}), nm_said, planned)
    # A list the step cannot read judges no skip print of the tested commit: a skip-forms-not-markers.txt
    # reached through a link stops the step by name, with no verdict, on a run that does not even plan
    # the row, where the same entry as the tree's own regular file leaves the step passing (the control).
    step_cases["skip-lines, a link"] = ({}, False, None, ({}, {}, {not_markers_rel: nm_entry}), nm_said)
    # This run's own reports are not lists the tested commit is judged by. One the scan cannot read
    # (a libtest line whose `stdout` is an object, a report that is not there) leaves the skip prints
    # row UNKNOWN, named by file and line, where every other row keeps its verdict and the summary
    # still publishes one; and on a run that does not plan that row the scan does not read it at all.
    probe_log, gone_log = "sc-res-probe/logs/probe.log", "sc-res-probe/logs/gone.log"
    probe_ok = {"type": "test", "event": "ok", "name": "probe::prints"}
    object_out = json.dumps(dict(probe_ok, stdout={"text": "hello from the probe\n"})) + "\n"
    text_out = json.dumps(dict(probe_ok, stdout="hello from the probe\n")) + "\n"
    step_cases["a text stdout, the row planned"] = ({}, False, None, None, None, planned, {probe_log: text_out})
    step_cases["an object stdout, the row planned"] = ({}, False, None, None, None, planned, {probe_log: object_out})
    step_cases["an object stdout, the row not planned"] = ({}, False, None, None, None, "set-runner,checkts", {probe_log: object_out})
    step_cases["a report that is not there, the row planned"] = ({}, False, None, None, None, planned, {gone_log: None})
    step_cases["a report that is not there, the row not planned"] = ({}, False, None, None, None, "set-runner,checkts", {gone_log: None})
    # A report line that does not parse, wherever the write stopped (after the key and its colon,
    # or inside the `type` key itself), and an event whose `stdout` is present and is not a JSON
    # string are this run's report too, whatever their type: each reads UNKNOWN by file and line,
    # rather than the unit passing on what was read around them. The controls: a line that starts
    # no JSON object is the binary's own text and is read by nobody, an event with no `stdout` at
    # all is a test that printed nothing and passes, and a skip line no list names is a fault,
    # which outranks a report that could not be read.
    cut_line = '{"type": "test", "event": "ok", "name": "probe::cut", "stdout": "the writer stopp'
    key_cut_line = '{"type'
    truncated_out = text_out + cut_line + "\n"
    key_cut_out = text_out + key_cut_line + "\n"
    falsey_out = "".join(json.dumps(dict(probe_ok, stdout=v)) + "\n" for v in (False, 0, [], {}, None))
    plain_out = ("running 2 tests\n" + text_out + "test probe::prints ... ok\n" + text_out
                 + json.dumps({"level": "info", "msg": "a record of the runner's own"}) + "\n")
    silent_out = json.dumps(probe_ok) + "\n" + text_out
    fault_out = json.dumps(dict(probe_ok, stdout=nm_said + "\n")) + "\n" + cut_line + "\n"
    # A write that stopped inside the `type` key after a program's own text, and one behind a
    # byte-order mark: neither starts the line with the object, so the line is read past the mark
    # and the key cut is named wherever it is. The control: the same prefix before a whole event
    # is read, skip line and all.
    prefix_cut_out = text_out + 'test probe::prints ... { "type' + "\n"
    bom_cut_out = text_out + "\ufeff" + '{"name": "probe::cut", "even' + "\n"
    prefix_whole_out = text_out + "test probe::prints ... " + json.dumps(dict(probe_ok, stdout=nm_said + "\n")) + "\n"
    # An event is a whole line of the report format and nothing else. A child's own object in
    # front of an event, a complete event with a cut one behind it, a cut behind a child's record
    # or behind an ordinary JSON record: each line holds no event this run wrote on its own, and
    # each is named by file and line rather than read in part.
    skip_ok = json.dumps(dict(probe_ok, stdout=nm_said + "\n"))
    child_first_out = text_out + '{"type": "log", "at": "probe"}' + skip_ok + "\n"
    whole_then_cut_out = text_out + json.dumps(probe_ok) + '{"type": "test", "event": "ok", "name": "probe::cu' + "\n"
    cut_after_event_out = text_out + json.dumps(probe_ok) + '{ "typ' + "\n"
    cut_after_child_out = text_out + '{"type": "log", "at": "probe"}' + '{ "typ' + "\n"
    cut_after_json_out = text_out + '{"message": "a child"}' + '{ "typ' + "\n"
    # A pipe splits one event between two lines: the head can be `{` or `{ ` with a child's text
    # behind it, which no rule tells from the program's own writing, so the tail is named by its
    # own start. The runner then ends the record itself, and its counts add up.
    tail = skip_ok[skip_ok.index('"type"'):] + "\n"
    split1_out = text_out + "{CHILD-TEXT\n" + tail
    split2_out = text_out + "{ CHILD-TEXT\n" + tail
    split3_out = text_out + '{ "CHILD-TEXT\n' + skip_ok[skip_ok.index("type"):] + "\n"
    # A result the runner recovered from libtest's --logfile holds the runner's note in place of
    # the test's own output: what that test printed was not read at all.
    recovered = json.dumps(dict(probe_ok, stdout="This result comes from libtest's --logfile "
                                                 "(libtest-bound.py): its event on stdout was cut.\n"))
    recovered_out = text_out + recovered + "\n"
    # A runner that writes a JUnit report beside its log (the ts shards) is read by that report:
    # a whole JSON record its tests printed is the program's own output, and a line its shard cut
    # short is no report line of this run either, because this log is no report of it.
    bun_log, bun_junit = "sc-res-probe/logs/bun.log", "sc-res-probe/logs/bun.junit.xml"
    # The runners write a JUnit report of each retry beside the retry's log, `<stem>.retryN.xml`,
    # and nextest keeps the output of the tests that passed in it: that report is this run's too.
    retry_log, retry_xml = "sc-res-probe/logs/shard_1.retry1.log", "sc-res-probe/logs/shard_1.retry1.xml"
    # The control for that: a log beside an XML file of another kind (a runner's own listing, say)
    # is still read as a log, because nothing else reads that file.
    other_log, other_xml = "sc-res-probe/logs/shard_2.log", "sc-res-probe/logs/shard_2.xml"
    other_log_out = json.dumps(dict(probe_ok, stdout=nm_said + "\n")) + "\n"
    retry_log_out = "running 1 test\nordinary retry text\n"
    retry_xml_out = ('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="bun" tests="1" failures="0">'
                     '<testcase name="recalls" classname="bun/recalls.test.ts" time="0.1"><system-out>'
                     + nm_said + '\n</system-out></testcase></testsuite></testsuites>\n')
    bun_out = 'running 1 test\n{"recallRequests":1}\n{"rate":2,"states":{"a":1}}\n{"type'
    bun_junit_out = ('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="bun" tests="1" failures="0">'
                     '<testcase name="recalls" classname="bun/recalls.test.ts" time="0.1"/></testsuite></testsuites>\n')
    step_cases["a truncated event, the row planned"] = ({}, False, None, None, None, planned, {probe_log: truncated_out})
    step_cases["a truncated event, the row not planned"] = ({}, False, None, None, None, "set-runner,checkts", {probe_log: truncated_out})
    step_cases["an event cut inside the type key, the row planned"] = ({}, False, None, None, None, planned, {probe_log: key_cut_out})
    step_cases["false, 0, [], {} and null as stdout, the row planned"] = ({}, False, None, None, None, planned, {probe_log: falsey_out})
    step_cases["ordinary text and whole JSON records beside the events, the row planned"] = ({}, False, None, None, None, planned, {probe_log: plain_out})
    step_cases["no stdout at all, the row planned"] = ({}, False, None, None, None, planned, {probe_log: silent_out})
    step_cases["a prefixed event cut inside its key, the row planned"] = ({}, False, None, None, None, planned, {probe_log: prefix_cut_out})
    step_cases["a byte-order mark before a cut object, the row planned"] = ({}, False, None, None, None, planned, {probe_log: bom_cut_out})
    step_cases["a prefixed whole event, the row planned"] = ({}, False, None, None, None, planned, {probe_log: prefix_whole_out})
    step_cases["a child's JSON object in front of an event, the row planned"] = ({}, False, None, None, None, planned,
                                                                                 {probe_log: child_first_out})
    step_cases["a whole event and a cut one on one line, the row planned"] = ({}, False, None, None, None, planned,
                                                                              {probe_log: whole_then_cut_out})
    step_cases["a key cut behind a complete event, the row planned"] = ({}, False, None, None, None, planned,
                                                                        {probe_log: cut_after_event_out})
    step_cases["a key cut behind a child's record, the row planned"] = ({}, False, None, None, None, planned,
                                                                        {probe_log: cut_after_child_out})
    step_cases["a key cut behind an ordinary JSON record, the row planned"] = ({}, False, None, None, None, planned,
                                                                               {probe_log: cut_after_json_out})
    step_cases["an event a pipe split after one byte, the row planned"] = ({}, False, None, None, None, planned,
                                                                           {probe_log: split1_out})
    step_cases["an event a pipe split after two bytes, the row planned"] = ({}, False, None, None, None, planned,
                                                                            {probe_log: split2_out})
    step_cases["an event a pipe split after three bytes, the row planned"] = ({}, False, None, None, None, planned,
                                                                              {probe_log: split3_out})
    step_cases["a result the runner took from --logfile, the row planned"] = ({}, False, None, None, None, planned,
                                                                              {probe_log: recovered_out})
    step_cases["a retry's JUnit report beside its log, the row planned"] = ({}, False, None, None, None, planned,
                                                                            {retry_log: retry_log_out, retry_xml: retry_xml_out})
    step_cases["a log beside an XML file that is no report, the row planned"] = ({}, False, None, None, None, planned,
                                                                                 {other_log: other_log_out, other_xml: retry_xml_out})
    step_cases["a runner's log beside its JUnit report, the row planned"] = ({}, False, None, None, None, planned,
                                                                            {bun_log: bun_out, bun_junit: bun_junit_out})
    # A report holding no case of its own (a template, a report of a run that wrote nothing) speaks
    # for no run, so the log beside it is still the only record of what ran and is read. The two
    # rows above are the control: the same deferral where the report does hold the run's cases.
    empty_log, empty_junit = "sc-res-probe/logs/unclaimed.log", "sc-res-probe/logs/unclaimed.junit.xml"
    empty_retry_log = "sc-res-probe/logs/unclaimed_2.retry1.log"
    empty_retry_xml = "sc-res-probe/logs/unclaimed_2.retry1.xml"
    empty_xml_out = '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="0"/>\n'
    # The run's own suite end closes its record (libtest_record): an `ok` after it, here the only
    # passing test and one that printed a skip line, is no event of that run, so it is named and
    # never counted as a passing test. The control is the event before the end, which the rows
    # above read (FAIL on its skip line).
    end_out = json.dumps({"type": "suite", "event": "ok", "passed": 0, "failed": 0}) + "\n"
    step_cases["an ok after the run's own suite end, the row planned"] = ({}, False, None, None, None, planned,
                                                                         {probe_log: end_out + skip_ok + "\n"})
    step_cases["the same ok before the suite end, the row planned"] = ({}, False, None, None, None, planned,
                                                                       {probe_log: skip_ok + "\n" + end_out})
    # A JUnit case whose `time` is no number is named by its report, not lost with the whole scan.
    bad_time_junit = "sc-res-probe/logs/bad-time.junit.xml"
    step_cases["a JUnit case whose time is no number, the row planned"] = (
        {}, False, None, None, None, planned,
        {probe_log: json.dumps(probe_ok) + "\n",
         bad_time_junit: '<testsuite><testcase classname="c" name="hit" time="bad"/></testsuite>\n'})
    # Only a regular file speaks for the log beside it: a directory named as its report (or its
    # retry's report) is no report the walk reads, so the log is read. A report file that cannot
    # be read leaves its log read by nobody, so the log is named with it.
    step_cases["a log beside a directory named as its report, the row planned"] = (
        {}, False, None, None, None, planned,
        {"sc-res-probe/logs/shard_3.log": other_log_out, "sc-res-probe/logs/shard_3.junit.xml": as_dir})
    step_cases["a log beside a directory named as its retry report, the row planned"] = (
        {}, False, None, None, None, planned,
        {"sc-res-probe/logs/shard_4.retry1.log": other_log_out, "sc-res-probe/logs/shard_4.retry1.xml": as_dir})
    step_cases["a log beside a report file that cannot be read, the row planned"] = (
        {}, False, None, None, None, planned,
        {"sc-res-probe/logs/shard_5.log": other_log_out, "sc-res-probe/logs/shard_5.junit.xml": "<testsuites"})
    step_cases["a log beside a report with no case, the row planned"] = ({}, False, None, None, None, planned,
                                                                         {empty_log: other_log_out, empty_junit: empty_xml_out})
    step_cases["a log beside a retry report with no case, the row planned"] = ({}, False, None, None, None, planned,
                                                                               {empty_retry_log: other_log_out,
                                                                                empty_retry_xml: empty_xml_out})
    step_cases["a fault beside an unreadable event, the row planned"] = ({}, False, None, None, None, planned, {probe_log: fault_out})
    # A skip-forms list the step cannot read stops it on any plan: the tested commit holding no such
    # file at all stops a run that plans only checkts, where the tree's own regular file leaves it
    # passing (the control above).
    step_cases["skip-lines, no list at all"] = ({}, False, None, ({}, {not_markers_rel: None}), nm_said)
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        ran = dict(zip(step_cases, pool.map(lambda a: run_step(*a), step_cases.values())))
    check("summary step: the known-failure list is the tested commit's (tree/), not the dispatch branch's (tool/)",
          {k: (ran[k][0], f"`t`: passed (listed for: {listed})" in ran[k][3]) for k in ("the tree's list", "the tool's list")},
          {"the tree's list": (1, True), "the tool's list": (0, False)})
    check("summary step: a known-failure list reached through a link stops the summary at UNKNOWN, with no verdict",
          {k: (ran[k][0], ran[k][2], "is a link, so" in ran[k][1]) for k in ("a fault, its entry the tree's file", "a fault, its entry through a link")},
          {"a fault, its entry the tree's file": (0, "PASS", False), "a fault, its entry through a link": (2, None, True)})
    check("summary step: skip-lines reads the tested commit's skip-forms-not-markers.txt (tree/), not the dispatch branch's",
          {k: ran[k][6] for k in ("skip-lines, the tree's list", "skip-lines, the tool's list")},
          {"skip-lines, the tree's list": "PASS", "skip-lines, the tool's list": "FAIL"})
    check("summary step: a skip-forms list the step cannot read stops it by name, with no verdict, on any plan",
          {k: (ran[k][0], ran[k][2], ran[k][6], said in ran[k][1])
           for k, said in (("skip-lines, the tree's list", "is a link, so"),
                           ("skip-lines, a link", "is a link, so"),
                           ("skip-lines, no list at all", "no skip-forms exception list at"))},
          {"skip-lines, the tree's list": (0, "PASS", "PASS", False),
           "skip-lines, a link": (2, None, None, True),
           "skip-lines, no list at all": (2, None, None, True)})
    check("summary step: a run-time report the scan cannot read reads UNKNOWN by name, keeps every other row's verdict, and is not read at all for a row the run does not plan",
          {k: (ran[k][0], ran[k][2], ran[k][6], (ran[k][7] or {}).get("checkts"), name in ran[k][3])
           for k, name in (("a text stdout, the row planned", "probe.log"),
                           ("an object stdout, the row planned", "probe.log:1"),
                           ("an object stdout, the row not planned", "probe.log"),
                           ("a report that is not there, the row planned", "gone.log"),
                           ("a report that is not there, the row not planned", "gone.log"))},
          {"a text stdout, the row planned": (0, "PASS", "PASS", "PASS", False),
           "an object stdout, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "an object stdout, the row not planned": (0, "PASS", None, "PASS", False),
           "a report that is not there, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a report that is not there, the row not planned": (0, "PASS", None, "PASS", False)})
    check("summary step: a report line the scan cannot read is named by file and line wherever the write stopped, where the binary's own text and a test that printed nothing are read as they are and a fault outranks what could not be read",
          {k: (ran[k][0], ran[k][2], ran[k][6], (ran[k][7] or {}).get("checkts"), all(n in ran[k][3] for n in names))
           for k, names in (("a truncated event, the row planned", ("probe.log:2 (a report line that does not parse)",)),
                            ("a truncated event, the row not planned", ("probe.log",)),
                            ("an event cut inside the type key, the row planned", ("probe.log:2 (a report line that does not parse)",)),
                            ("false, 0, [], {} and null as stdout, the row planned",
                             ("5 report(s) could not be read", "probe.log:1 (`stdout` is bool, not text)",
                              "probe.log:2 (`stdout` is int, not text)", "probe.log:3 (`stdout` is list, not text)",
                              "probe.log:4 (`stdout` is dict, not text)", "probe.log:5 (`stdout` is NoneType, not text)")),
                            ("ordinary text and whole JSON records beside the events, the row planned", ("report(s) could not be read",)),
                            ("no stdout at all, the row planned", ("report(s) could not be read",)),
                            ("a prefixed event cut inside its key, the row planned", ("probe.log:2 (a report line that does not parse)",)),
                            ("a byte-order mark before a cut object, the row planned", ("probe.log:2 (a report line that does not parse)",)),
                            ("a child's JSON object in front of an event, the row planned",
                             ("probe.log:2 (a report line that does not parse)",)),
                            ("a key cut behind a complete event, the row planned",
                             ("probe.log:2 (a report line that does not parse)",)),
                            ("a key cut behind a child's record, the row planned",
                             ("probe.log:2 (a report line that does not parse)",)),
                            ("a key cut behind an ordinary JSON record, the row planned",
                             ("probe.log:2 (a report line that does not parse)",)),
                            ("an event a pipe split after one byte, the row planned",
                             ("probe.log:3 (a report line that does not parse)",)),
                            ("an event a pipe split after two bytes, the row planned",
                             ("probe.log:3 (a report line that does not parse)",)),
                            ("an event a pipe split after three bytes, the row planned",
                             ("probe.log:2 (a report line that does not parse)",)),
                            ("a result the runner took from --logfile, the row planned",
                             ("--logfile", "the test's own output was not read")),
                            ("a retry's JUnit report beside its log, the row planned", (nm_said,)),
                            ("a log beside an XML file that is no report, the row planned", (nm_said,)),
                            ("a log beside a report with no case, the row planned", (nm_said,)),
                            ("a log beside a directory named as its report, the row planned", (nm_said,)),
                            ("a log beside a directory named as its retry report, the row planned", (nm_said,)),
                            ("a log beside a report file that cannot be read, the row planned",
                             ("shard_5.log (left to shard_5.junit.xml, which could not be read)",)),
                            ("an ok after the run's own suite end, the row planned",
                             ("probe.log:2 (an event after the run's own suite end: probe::",)),
                            ("the same ok before the suite end, the row planned", (nm_said,)),
                            ("a JUnit case whose time is no number, the row planned",
                             ("bad-time.junit.xml (could not convert",)),
                            ("a log beside a retry report with no case, the row planned", (nm_said,)),
                            ("a whole event and a cut one on one line, the row planned", ("probe.log:2 (a report line that does not parse)",)),
                            ("a prefixed whole event, the row planned",
                             ("probe.log:2 (a report line that does not parse)",)),
                            ("a runner's log beside its JUnit report, the row planned", ("report(s) could not be read",)),
                            ("a fault beside an unreadable event, the row planned", ("report(s) could not be read",)))},
          {"a truncated event, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a truncated event, the row not planned": (0, "PASS", None, "PASS", False),
           "an event cut inside the type key, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "false, 0, [], {} and null as stdout, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "ordinary text and whole JSON records beside the events, the row planned": (0, "PASS", "PASS", "PASS", False),
           "no stdout at all, the row planned": (0, "PASS", "PASS", "PASS", False),
           "a prefixed event cut inside its key, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a byte-order mark before a cut object, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a child's JSON object in front of an event, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a key cut behind a complete event, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a key cut behind a child's record, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a key cut behind an ordinary JSON record, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "an event a pipe split after one byte, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "an event a pipe split after two bytes, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "an event a pipe split after three bytes, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a result the runner took from --logfile, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a retry's JUnit report beside its log, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a log beside an XML file that is no report, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a log beside a report with no case, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a log beside a directory named as its report, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a log beside a directory named as its retry report, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a log beside a report file that cannot be read, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "an ok after the run's own suite end, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "the same ok before the suite end, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a JUnit case whose time is no number, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a log beside a retry report with no case, the row planned": (1, "FAIL", "FAIL", "PASS", True),
           "a whole event and a cut one on one line, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a prefixed whole event, the row planned": (2, "UNKNOWN", "UNKNOWN", "PASS", True),
           "a runner's log beside its JUnit report, the row planned": (0, "PASS", "PASS", "PASS", False),
           "a fault beside an unreadable event, the row planned": (1, "FAIL", "FAIL", "PASS", False)})
    # The rust-test-compare job's comparison step, run as that job runs it, reads the tested commit's
    # rust-test-known-failures.txt (tree/), the list the seeded and cold gates ran with (the gate
    # rows below), not the dispatch branch's (tool/). The two runs' attempts differ for a test of a
    # target that only one of the lists marks `flaky: `: the step passes when the tree's list marks
    # it, and fails when only the tool's list does. A tree's list reached through a link reads
    # UNKNOWN by name and fails the step.
    cmp_run = subprocess.run(["yq", "-r", '.jobs["rust-test-compare"].steps[] | select(.name == "The seeded results against the cold ones") | .run',
                              WORKFLOW], capture_output=True, text=True).stdout
    check("compare step: the workflow's comparison step is read", "rust-test-results-compare.sh" in cmp_run, True)
    rust_list = ".github/sami/rust-test-known-failures.txt"
    flaky_line = "//crates/x:x_test x::t  flaky: selftest, its attempts may differ\n"

    def run_compare(tool_text, tree_text, link=None):
        """(the comparison step's exit, whether it found the attempts differ, whether it named a link)
        with tool_text and tree_text as tool/'s and tree/'s list; link names what in tree/ is a link
        to a path outside it: `the list`, `.github/sami` or `.github`. A link at any of the three
        reads a file the tested commit does not hold."""
        w = tempfile.mkdtemp(prefix="compare-run-", dir=d)
        mirror(tool_root, os.path.join(w, "tool"), {rust_list: tool_text})
        # The rust-test-compare job's checkout of the tested commit holds .github/sami alone.
        put(os.path.join(w, "tree"), rust_list, tree_text)
        if link is not None:
            at = rust_list if link == "the list" else link
            os.rename(os.path.join(w, "tree", at), os.path.join(w, "outside"))
            os.symlink(os.path.join(w, "outside"), os.path.join(w, "tree", at))
        for side, ran in (("cold", "main:failed,ok"), ("seeded", "main:ok")):
            put(os.path.join(w, "sc"), f"{side}/results.tsv", f"//crates/x:x_test\tx::t\tok\t{ran}\n")
        env = dict(os.environ, SC=os.path.join(w, "sc"), SC_TREE=os.path.join(w, "tree"),
                   SAMI_FINDINGS=os.path.join(w, "sc", "findings", "compare.tsv"))
        p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", cmp_run], cwd=w, env=env,
                           capture_output=True, text=True)
        out = p.stdout + p.stderr
        return p.returncode, "the invocations or attempts differ" in out, "is a link, so" in out

    check("compare step: the flaky targets are the tested commit's (tree/), not the dispatch branch's (tool/), and a link at the list, at .github/sami or at .github reads UNKNOWN",
          {"the tree's list": run_compare("# none\n", flaky_line), "the tool's list": run_compare(flaky_line, "# none\n"),
           "the tree's list through a link": run_compare("# none\n", flaky_line, "the list"),
           "a linked .github/sami": run_compare("# none\n", flaky_line, ".github/sami"),
           "a linked .github": run_compare("# none\n", flaky_line, ".github")},
          {"the tree's list": (0, False, False), "the tool's list": (1, True, False),
           "the tree's list through a link": (1, False, True),
           "a linked .github/sami": (1, False, True), "a linked .github": (1, False, True)})

    # One reader of a `flaky: ` line, rust-test-lists.sh's list_marked: the gate's marked
    # (rust-test.sh) and the comparison above both call it, so the gate retries a target exactly
    # when the comparison lets that target's attempts differ. A tab between the two spaces and the
    # marker is the case the two read differently while each had a reader of its own; the line with
    # spaces only and a list with no `flaky: ` line are the controls.
    gate_src = open(os.path.join(tool_root, ".github", "sami", "rust-test.sh"), encoding="utf-8").read().splitlines()
    marked_at = gate_src.index("marked() {")
    marked_fn = "\n".join(gate_src[marked_at:gate_src.index("}", marked_at) + 1])

    def gate_marked(text):
        """The targets the gate's own `marked` reads as flaky in a known-failure list holding text."""
        w = tempfile.mkdtemp(prefix="gate-marked-", dir=d)
        put(w, "sami/rust-test-known-failures.txt", text)
        script = "\n".join(['. "$lists_sh"', marked_fn, "marked rust-test-known-failures.txt 'flaky: '"])
        p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], capture_output=True, text=True,
                           env=dict(os.environ, sami=os.path.join(w, "sami"),
                                    lists_sh=os.path.join(tool_root, ".github", "sami", "rust-test-lists.sh")))
        return [ln.split("\t")[0] for ln in p.stdout.splitlines()]

    tab_flaky_line = "//crates/x:x_test x::t  \tflaky: selftest, a tab before the marker\n"
    no_flaky_line = "//crates/x:x_test x::t  selftest: a known failure that is no race\n"
    check("lists: the gate and the comparison read a `flaky: ` line with one reader (list_marked)",
          {what: (gate_marked(text), run_compare("# none\n", text)[0])
           for what, text in (("a tab before the marker", tab_flaky_line), ("spaces only", flaky_line),
                              ("no flaky line", no_flaky_line))},
          {"a tab before the marker": (["//crates/x:x_test"], 0), "spaces only": (["//crates/x:x_test"], 0),
           "no flaky line": ([], 1)})

    def tested_list_rows():
        """The rows of the lists the checks judge the tested commit by (a function of its own, so its
        names are its own)."""
        # The Rust gate (sami-rust-test.yml, both jobs) runs the dispatch branch's scripts with the tested
        # commit's lists. Its step "The gate's scripts and the tested commit's lists", run in tree/ beside
        # tool/ as the jobs run it, leaves the tree's own rust-test-known-failures.txt at .github/sami (the
        # list the comparison above reads) and the tool's rust-test.sh, and names a list only the tool
        # has. A list reached through a link, a linked .github/sami and a commit with no list fail it.
        rust_wf = os.path.join(os.path.dirname(WORKFLOW), "sami-rust-test.yml")
        gate_name = "The gate's scripts and the tested commit's lists"
        gate_runs = [subprocess.run(["yq", "-r", f'.jobs.{job}.steps[] | select(.name == "{gate_name}") | .run', rust_wf],
                                    capture_output=True, text=True).stdout for job in ("rust_test", "rust_test_macos")]
        check("gate lists: both Rust jobs run the same step", (gate_runs[0].strip() != "", gate_runs[0] == gate_runs[1]), (True, True))
        tool_only = ".github/sami/rust-test-selftest-tool-only.txt"
        tool_script = open(os.path.join(tool_root, ".github", "sami", "rust-test.sh"), encoding="utf-8").read()

        def run_gate(case):
            """(the step's exit, the tree's rust-test-known-failures.txt after it, whether its rust-test.sh
            is the tool's, whether the tool-only list is there, whether the step named it, whether it
            named a link, whether it named a commit with no list) of the gate's list step on a tree
            whose own list says `# none` and a tool whose list marks a target flaky. case: as the
            jobs see it, or the tree's list, its .github/sami or its .github a link, or a tree with
            no list."""
            w = tempfile.mkdtemp(prefix="gate-run-", dir=d)
            mirror(tool_root, os.path.join(w, "tool"), {rust_list: flaky_line, tool_only: "# the dispatch branch's alone\n"})
            tree = os.path.join(w, "tree")
            put(tree, ".github/sami/rust-test.sh", "# the tested commit's own script\n")
            if case != "no list":
                put(tree, rust_list, "# none\n")
            if case == "a linked list":
                os.rename(os.path.join(tree, rust_list), os.path.join(w, "outside.txt"))
                os.symlink(os.path.join(w, "outside.txt"), os.path.join(tree, rust_list))
            elif case == "a linked .github/sami":
                os.rename(os.path.join(tree, ".github", "sami"), os.path.join(w, "outside-sami"))
                os.symlink(os.path.join(w, "outside-sami"), os.path.join(tree, ".github", "sami"))
            elif case == "a linked .github":
                os.rename(os.path.join(tree, ".github"), os.path.join(w, "outside-github"))
                os.symlink(os.path.join(w, "outside-github"), os.path.join(tree, ".github"))
            p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", gate_runs[0]], cwd=tree,
                               env=dict(os.environ, GIT_CEILING_DIRECTORIES=w), capture_output=True, text=True)
            out = p.stdout + p.stderr

            def text(rel):
                try:
                    return open(os.path.join(tree, rel), encoding="utf-8").read()
                except OSError:
                    return None
            return (p.returncode, text(rust_list), text(".github/sami/rust-test.sh") == tool_script, os.path.lexists(os.path.join(tree, tool_only)),
                    "rust-test-selftest-tool-only.txt is a list of the dispatch branch" in out, "is a link" in out,
                    "UNKNOWN: the tested commit has no list" in out)

        # A step that fails on a link changes nothing in the tree (its list still reads through the link).
        check("gate lists: the gate runs the dispatch branch's scripts with the tested commit's lists, read only as its regular files",
              {c: run_gate(c) for c in ("as the jobs see it", "a linked list", "a linked .github/sami", "a linked .github", "no list")},
              {"as the jobs see it": (0, "# none\n", True, False, True, False, False),
               "a linked list": (1, "# none\n", False, False, False, True, False),
               "a linked .github/sami": (1, "# none\n", False, False, False, True, False),
               "a linked .github": (1, "# none\n", False, False, False, True, False),
               "no list": (1, None, False, False, False, False, True)})

        # Every reader of a list of the tested commit refuses one reached through a link (list_file): at
        # the list, at its directory or at .github. A link above .github (the checkout itself, as this
        # selftest's own tree/ often is) is no content of the commit, and the list reads.
        readers = {known_rel: known_rows, PARTIAL_SKIPS: read_partial_skips, not_markers_rel: read_not_markers,
                   CLIPPY_BASELINE: read_clippy_baseline, RUSTFMT_WORKSPACES_LIST: rustfmt_workspaces}

        def refused(reader, path):
            try:
                with contextlib.redirect_stderr(io.StringIO()):
                    reader(path)
                return False
            except SystemExit as e:
                return "is a link, so" in str(e.code)

        got_links = {}
        for rel, reader in readers.items():
            top, sub, _ = rel.split("/")
            got_links[rel] = {}
            for where in ("nowhere", "the list", "its directory", ".github", "the checkout"):
                w = tempfile.mkdtemp(prefix="linked-list-", dir=d)
                real, tree = os.path.join(w, "outside" if where != "nowhere" else "tree"), os.path.join(w, "tree")
                put(real, rel, "# a list\n")
                if where == "the list":
                    os.makedirs(os.path.join(tree, top, sub))
                    os.symlink(os.path.join(real, rel), os.path.join(tree, rel))
                elif where == "its directory":
                    os.makedirs(os.path.join(tree, top))
                    os.symlink(os.path.join(real, top, sub), os.path.join(tree, top, sub))
                elif where == ".github":
                    os.makedirs(tree)
                    os.symlink(os.path.join(real, top), os.path.join(tree, top))
                elif where == "the checkout":
                    os.symlink(real, tree)
                got_links[rel][where] = refused(reader, os.path.join(tree, rel))
        check("lists: each reader refuses a list reached through a link below the checkout", got_links,
              {rel: {"nowhere": False, "the list": True, "its directory": True, ".github": True, "the checkout": False} for rel in readers})

        # A list the tested commit does not hold is named too, and stops the reader: a check that
        # read it as an empty list would judge the commit by nothing and say nothing about it. The
        # same readers on a list that is there (the "nowhere" case above) return their entries.
        def missing_named(reader, path):
            try:
                with contextlib.redirect_stderr(io.StringIO()):
                    reader(path)
                return "read it as an empty list"
            except SystemExit as e:
                return path in str(e.code) and "no " in str(e.code)

        got_missing = {}
        for rel, reader in readers.items():
            w = tempfile.mkdtemp(prefix="missing-list-", dir=d)
            os.makedirs(os.path.join(w, "tree", *rel.split("/")[:-1]))
            got_missing[rel] = missing_named(reader, os.path.join(w, "tree", rel))
        check("lists: each reader stops, naming the list, when the tested commit holds none",
              got_missing, {rel: True for rel in readers})

        # The skip-forms job's Scan step, run as that job runs it, reads the tested commit's
        # skip-forms-not-markers.txt and partial-skips.txt (tree/), not the dispatch branch's: a tree that
        # renamed a partial-skip literal and names a print that checked nothing passes with its own lists,
        # and fails when those lists are the tool's (a stale partial-skip entry and an unread print).
        scan_run = subprocess.run(["yq", "-r", '.jobs["skip-forms"].steps[] | select(.name == "Scan") | .run', WORKFLOW],
                                  capture_output=True, text=True).stdout
        check("skip-forms step: the workflow's Scan step is read", "sc.py skip-forms" in scan_run, True)
        old_lit = "{case}: skipped, this filesystem does not clone"
        new_lit = old_lit + " (renamed)"
        scan_lists = {"the tree's": {PARTIAL_SKIPS: f"c::t\t{new_lit}\t^w$\tr\n", not_markers_rel: f"crates/c/src/lib.rs\t{nm_said}\tselftest: no skip\n"},
                      "the tool's": {PARTIAL_SKIPS: f"c::t\t{old_lit}\t^w$\tr\n", not_markers_rel: "# none\n"}}

        def run_scan(tool_files, tree_files):
            """(the Scan step's exit, the result's status, its failures) with tool_files and tree_files
            as tool/'s and tree/'s lists."""
            w = tempfile.mkdtemp(prefix="scan-run-", dir=d)
            mirror(tool_root, os.path.join(w, "tool"), tool_files)
            tree = os.path.join(w, "tree")
            put(tree, "crates/c/src/lib.rs", f'fn t(case: &str) {{\n    eprintln!("{new_lit}");\n    eprintln!("{nm_said}");\n}}\n')
            for rel, text in tree_files.items():
                put(tree, rel, text)
            p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", scan_run], cwd=w,
                               env=dict(os.environ, SC=os.path.join(w, "sc")), capture_output=True, text=True)
            try:
                r = json.load(open(os.path.join(w, "sc", "res", "skip-forms.json")))
            except (OSError, ValueError):
                r = {}
            return p.returncode, r.get("status"), len(r.get("failures", []))

        check("skip-forms step: the scan's lists are the tested commit's (tree/), not the dispatch branch's (tool/)",
              {"the tree's lists in tree/": run_scan(scan_lists["the tool's"], scan_lists["the tree's"]),
               "the tool's lists in tree/": run_scan(scan_lists["the tree's"], scan_lists["the tool's"])},
              {"the tree's lists in tree/": (0, "PASS", 0), "the tool's lists in tree/": (1, "FAIL", 2)})

        # Each row script's `flaky: ` retry (set.sh, nextest.sh, ts.sh, gvisor-run.sh) reads the tested
        # commit's known-failures.txt: each flaky-failed call, run with the script's own `tool=` and
        # `known=` lines, picks a failure that only the tree's list marks `flaky: `, and none that only
        # the tool's list marks. Each call is two lines, the read and the mapfile of what it printed:
        # a list the reader could not read (one the commit does not hold, one through a link) stops
        # the step there, since a step that selected no retry from a list it never read would report
        # a known flaky failure as NEW.
        flaky_entry = "checkts\trunner\tcheck:ts\tselftest::flaky\tflaky: selftest\n"
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        retry_calls, call_names = [], []
        for name, count in (("set.sh", 1), ("nextest.sh", 1), ("ts.sh", 1), ("gvisor-run.sh", 2)):
            script = open(os.path.join(scripts_dir, name), encoding="utf-8").read().splitlines()
            tool_lines = [ln for ln in script if ln.startswith("tool=")]
            known_lines = [ln for ln in script if ln.startswith("known=")]
            calls = [(script[i].strip(), script[i + 1].strip()) for i, ln in enumerate(script) if "flaky-failed" in ln]
            check(f"row retries: {name} has one tool= line, one known= line and {count} guarded flaky-failed call(s)",
                  (len(tool_lines), len(known_lines), len(calls),
                   [("exit 1" in read, mapped.startswith("mapfile -t flaky")) for read, mapped in calls]),
                  (1, 1, count, [(True, True)] * count))
            for i, call in enumerate(calls, 1):
                call_names.append(f"{name}:{i}")
                retry_calls.append("\n".join(tool_lines + known_lines + list(call) + [f'printf "%s\\t%s\\n" {name}:{i} "${{flaky[*]}}"']))

        def run_retries(tool_text, tree_text, link=False):
            """{script:call: the failures it retries, or `stopped <exit>` when it stopped the step} with
            tool_text and tree_text as tool/'s and tree/'s list. tree_text None: the tested commit holds
            no list; link: its list is a link to a file outside tree/."""
            w = tempfile.mkdtemp(prefix="row-retry-", dir=d)
            mirror(tool_root, os.path.join(w, "tool"), {known_rel: tool_text})
            os.makedirs(os.path.join(w, "tree", os.path.dirname(known_rel)))
            if tree_text is not None:
                put(os.path.join(w, "tree"), known_rel, tree_text)
            if link:
                os.rename(os.path.join(w, "tree", known_rel), os.path.join(w, "outside.txt"))
                os.symlink(os.path.join(w, "outside.txt"), os.path.join(w, "tree", known_rel))
            failed = json.dumps(result("checkts", "check:ts", "runner", "FAIL", 1, 1, failed=1, failures=["selftest::flaky"]))
            for rel in ("res/fixture.json", "guest/fixture.json", "guest/gv-builtins.json"):
                put(w, rel, failed)
            env = dict(os.environ, GITHUB_WORKSPACE=w, SC=w, SC_TREE=os.path.join(w, "tree"), safe="fixture",
                       res=os.path.join(w, "guest"))
            got = {}
            for name, calls in zip(call_names, retry_calls):
                p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", calls], cwd=w, env=env,
                                   capture_output=True, text=True)
                said = dict(ln.split("\t", 1) for ln in p.stdout.splitlines() if "\t" in ln)
                got[name] = said.get(name) if p.returncode == 0 else f"stopped {p.returncode}"
            return got

        check("row retries: each `flaky: ` retry reads the tested commit's list (tree/), not the dispatch "
              "branch's (tool/), and stops the step when it cannot read it",
              {"the tree's list": run_retries("# none\n", flaky_entry), "the tool's list": run_retries(flaky_entry, "# none\n"),
               "no list in the tested commit": run_retries(flaky_entry, None),
               "the tree's list through a link": run_retries("# none\n", flaky_entry, link=True)},
              {"the tree's list": {k: "selftest::flaky" for k in call_names}, "the tool's list": {k: "" for k in call_names},
               "no list in the tested commit": {k: "stopped 1" for k in call_names},
               "the tree's list through a link": {k: "stopped 1" for k in call_names}})

        # The clippy row's step (clippy.sh) judges each crate against the tested commit's
        # clippy-baseline.txt. A baseline that is not there, or one reached through a link, leaves the
        # crate with no result: the step stops there by name, rather than ending 0 with an empty file
        # the row would read UNKNOWN. The control is the same statement with the tree's own baseline.
        clippy_src = open(os.path.join(scripts_dir, "clippy.sh"), encoding="utf-8").read().splitlines()
        verdict_at = next((i for i, ln in enumerate(clippy_src) if ln.strip().startswith('python3 "$tool/sc.py" clippy ')), None)
        verdict_end = next((i for i in range(verdict_at or 0, len(clippy_src)) if "exit 1" in clippy_src[i]), None)
        check("clippy step: the row's verdict call is read, and it stops the step when the reader fails",
              (verdict_at is not None, verdict_end is not None and verdict_end > verdict_at), (True, True))
        clippy_call = "\n".join(["declare -A rc secs dir lib", 'rc[$c]=0; secs[$c]=1; dir[$c]=-; lib[$c]=-'] +
                                [ln.strip() for ln in clippy_src[verdict_at or 0:(verdict_end or verdict_at or 0) + 1]])

        def run_clippy_step(case):
            """(the step's exit, whether it named the baseline it could not read, the crate's status)
            of the clippy row's verdict call on a tree whose clippy-baseline.txt is its own file, is
            not there, or is a link to a file outside the tree."""
            w = tempfile.mkdtemp(prefix="clippy-step-", dir=d)
            tree = os.path.join(w, "tree")
            os.makedirs(os.path.join(tree, os.path.dirname(CLIPPY_BASELINE)))
            if case != "no baseline":
                put(tree, CLIPPY_BASELINE, "# none\n")
            if case == "a linked baseline":
                os.rename(os.path.join(tree, CLIPPY_BASELINE), os.path.join(w, "outside.txt"))
                os.symlink(os.path.join(w, "outside.txt"), os.path.join(tree, CLIPPY_BASELINE))
            os.makedirs(os.path.join(w, "sc", "res", "logs"))
            p = subprocess.run(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", clippy_call], cwd=tree,
                               env=dict(os.environ, tool=scripts_dir, SC=os.path.join(w, "sc"), SC_TREE=tree,
                                        res=os.path.join(w, "sc", "res"), c="pi-vfs"), capture_output=True, text=True)
            out = p.stdout + p.stderr
            try:
                status = json.load(open(os.path.join(w, "sc", "res", "clippy-pi-vfs.json")))["status"]
            except (OSError, ValueError):
                status = None
            return p.returncode, ("no clippy baseline at" in out or "is a link, so" in out), status

        check("clippy step: a clippy baseline the step cannot read stops it by name, and leaves no result",
              {c: run_clippy_step(c) for c in ("its baseline the tree's file", "no baseline", "a linked baseline")},
              {"its baseline the tree's file": (0, False, "UNKNOWN"), "no baseline": (1, True, None),
               "a linked baseline": (1, True, None)})

        # Every checkout of the tree under test is the tested commit, whose lists the jobs read: each
        # `path: tree` checkout of sami-checks.yml names ref ${{ needs.plan.outputs.commit }}, each of the
        # workflows it calls with that commit (sami-checks-gvisor.yml, sami-rust-test.yml) names
        # ${{ inputs.commit }}, and each such call passes the plan's commit. A checkout with no ref is the
        # dispatch branch's, whose lists its job would then read.
        wf_dir = os.path.dirname(WORKFLOW)
        refs = {}
        for name, want in (("sami-checks.yml", "${{ needs.plan.outputs.commit }}"), ("sami-checks-gvisor.yml", "${{ inputs.commit }}"),
                           ("sami-rust-test.yml", "${{ inputs.commit }}")):
            q = subprocess.run(["yq", "-r", '.jobs[] | select(has("steps")) | .steps[] | select(.with.path == "tree") | (.with.ref // "none")',
                                os.path.join(wf_dir, name)], capture_output=True, text=True)
            got = q.stdout.splitlines()
            refs[name] = (q.returncode, len(got) > 0, sorted(set(got)) == [want])
        q = subprocess.run(["yq", "-r", '.jobs[] | select(has("uses")) | select(.uses | test("sami-checks-gvisor|sami-rust-test")) | (.with.commit // "none")',
                            WORKFLOW], capture_output=True, text=True)
        got = q.stdout.splitlines()
        refs["the calls of sami-checks.yml"] = (q.returncode, len(got) > 0, sorted(set(got)) == ["${{ needs.plan.outputs.commit }}"])
        check("checkouts: every tree/ checkout is the tested commit (each ref read, none missing)", refs, {k: (0, True, True) for k in refs})

    tested_list_rows()
    check("summary step: the step ends with the summary's exit", {k: ran[k][0] for k in ("pass", "fail", "unknown", "fail and unknown")},
          {"pass": 0, "fail": 1, "unknown": 2, "fail and unknown": 1})
    rc, out = ran["dangling"][:2]
    check("summary step: a result that cannot be opened ends the step 2, also after the results.json export fails",
          (rc, "UNKNOWN: the summary stopped before its verdict" in out, "results.json" in out), (2, True, True))
    # A report the step cannot write after the summary: a pass then reads UNKNOWN everywhere it can
    # still be read (the verdict file, summary.md, the notice, the step summary when it was written)
    # and ends 2, with an UNKNOWN annotation; a fault stays FAIL and 1.
    got_unwritten = {}
    for what in ("results-json", "step-summary", "output"):
        rc, out, vf, md, ss, notice = ran[what][:6]
        got_unwritten[what] = (rc, vf, notice, "**Exit 2 (UNKNOWN)**: every row that ran passed, but" in md, "**Exit 0 (PASS)**" in md,
                               "::error title=sami-checks summary::UNKNOWN: " in out)
        got_unwritten[what + ", a fault"] = tuple(ran[what + ", a fault"][i] for i in (0, 2, 5))
    want_pass = (2, "UNKNOWN", "UNKNOWN", True, False, True)
    check("summary step: a report the step cannot write turns a pass into UNKNOWN, 2, and keeps a fault at 1", got_unwritten,
          {"results-json": want_pass, "step-summary": want_pass, "output": want_pass,
           "results-json, a fault": (1, "FAIL", "FAIL"), "step-summary, a fault": (1, "FAIL", "FAIL"), "output, a fault": (1, "FAIL", "FAIL")})
    ss = ran["output"][4]
    check("summary step: a job output it cannot write is named in the step summary written before it",
          ("**Exit 0 (PASS)**" in ss, ss.rstrip().endswith("so no reader can see this pass. 2 is not the failure code.")), (True, True))
    # A unit two jobs reported is UNKNOWN.
    json.dump(result("checkts", "check:ts", "runner", "PASS", 0, 1, passed=1), open(os.path.join(res, "dup.json"), "w"))
    rc, out = summary()
    check("summary with a unit reported twice", (rc, "two jobs reported this unit" in out), (2, True))
    os.remove(os.path.join(res, "dup.json"))
    # A test that skipped itself as the runner's user and passed as root is covered; one that
    # skipped itself as both users is not.
    def nx(who, skipped, passed):
        return dict(result("builtins", "pi-builtins", who, "UNKNOWN" if skipped else "PASS", 0, 1, passed=len(passed),
                           tests=[(n, 1.0) for n in passed + skipped], self_skipped=skipped), skip_only=bool(skipped))
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"] == "builtins":
            os.remove(os.path.join(res, f))
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    rc, out = summary()
    check("a self-skip covered by root", ("| pi-builtins, nextest default profile | **PASS** |" in out, rc), (True, 0))
    json.dump(nx("root", ["c"], ["a"]), open(os.path.join(res, "b-root.json"), "w"))
    rc, out = summary()
    check("a self-skip as both users", ("| pi-builtins, nextest default profile | **UNKNOWN** |" in out, rc), (True, 2))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    # A partial pass is a pass, listed with its reason.
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if (r["row"], r["unit"], r["who"]) == ("workspace", "part 1/2", "runner"):
            os.remove(os.path.join(res, f))
    json.dump(result("workspace", "part 1/2", "runner", "PASS", 0, 1, passed=1, tests=[("p::cow", 1.0)],
                     partial=[("p::cow", 6, "tmpfs rows")]), open(os.path.join(res, "ws.json"), "w"))
    rc, out = summary()
    check("a partial pass in the summary", ("| workspace, nextest (not pi-shell, pi-builtins) | **PASS** |" in out,
          "`part 1/2` (runner): `p::cow`: partial: 6 sub-cases skipped (tmpfs rows)" in out, rc), (True, True, 0))
    # The known-failure list: a failure it names reads KNOWN, one it does not is NEW, and an entry
    # whose test passed is listed for removal and fails the summary.
    json.dump(result("set-runner", "pi-shell::zle_pty", "runner", "FAIL", 101, 1, passed=1, failed=1,
                     failures=["k"], tests=[("k", 1.0), ("p", 1.0)]),
              open(os.path.join(res, "zle-runner.json"), "w"))
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if (r["row"], r["unit"], r["who"]) == ("set-runner", "pi-shell::zle_pty", "runner") and f != "zle-runner.json":
            os.remove(os.path.join(res, f))
    rc, out = summary()
    check("an unlisted failure is NEW", ("FAILED `k`: **NEW**" in out, "| pi-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n")
    rc, out = summary()
    check("a listed failure is KNOWN", ("FAILED `k`: KNOWN (the host's zsh)" in out, "| pi-shell set (runner) | **KNOWN** |" in out, rc), (True, True, 0))
    # Known failures do not hide a self-skip: a unit whose failures are all known and in which a test
    # skipped itself and passed as no other user is UNKNOWN (the zsh_zcompile probe on gVisor's root
    # set); with the test passed as root it is KNOWN.
    zle_runner = json.load(open(os.path.join(res, "zle-runner.json")))
    json.dump(dict(zle_runner, self_skipped=["s"], tests=zle_runner["tests"] + [["s", 1.0]]),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("known failures and an open self-skip", ("| pi-shell set (runner) | **UNKNOWN** |" in out,
          "every failure is known, but 1 test(s) skipped themselves here" in out, rc), (True, True, 2))
    json.dump(result("set-root", "pi-shell::zle_pty", "root", "PASS", 0, 1, passed=1, tests=[("s", 1.0)]),
              open(os.path.join(res, "silent.json"), "w"))
    rc, out = summary()
    check("known failures and a self-skip root covered", ("| pi-shell set (runner) | **KNOWN** |" in out, rc), (True, 0))
    json.dump(zle_runner, open(os.path.join(res, "zle-runner.json"), "w"))
    open(known_file, "a").write("set-runner\trunner\tpi-shell::zle_pty\tp\tfixed since\n")
    rc, out = summary()
    check("a listed test that passed is to be removed", ("`p`: passed (listed for: fixed since)" in out, rc), (True, 1))
    # The Rust tests' rows, from their two jobs' conclusions: success passes, failure fails, and a
    # missing, cancelled or skipped result is UNKNOWN; so is each Rust row when SC_RUST_TESTS is absent.
    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n")
    rc, out = summary(rust=None)
    check("Rust rows UNKNOWN without SC_RUST_TESTS", (f"| {RUST_JOBS[0][0]} | **UNKNOWN** |" in out,
          f"| {RUST_JOBS[1][0]} | **UNKNOWN** |" in out, "conclusion is [none]" in out, rc), (True, True, True, 2))
    rc, out = summary()
    check("both Rust jobs passed", (f"| {RUST_JOBS[0][0]} | **PASS** |" in out, f"| {RUST_JOBS[1][0]} | **PASS** |" in out, rc), (True, True, 0))
    rc, out = summary(rust="rust_test=failure rust_test_macos=cancelled")
    check("a failed and a cancelled Rust job", (f"| {RUST_JOBS[0][0]} | **FAIL** |" in out, f"| {RUST_JOBS[1][0]} | **UNKNOWN** |" in out, rc), (True, True, 1))
    rc, out = summary(rust="rust_test= rust_test_macos=skipped")
    check("a Rust job with no result", (f"| {RUST_JOBS[0][0]} | **UNKNOWN** |" in out, "conclusion is [none]" in out, rc), (True, True, 2))
    # A flaky entry (its reason starts `flaky: `): its failure reads KNOWN only when the test passed in
    # a retry of its whole unit in the same job (the unit's command again: the same binary or filter,
    # threads and user), and NEW when no retry ran, every retry failed, or it passed only in a retry
    # that did not run the whole unit (CiReview at 55a3d02c and at ee06226f: a race that fails at 4
    # threads and passes alone read KNOWN). It is not listed for removal when its test passed, and is
    # when its test is no longer in its unit.
    def rt(outcome, ran=2, of=2, shape="the binary again, --test-threads=4", scope="whole-unit"):
        return {"outcome": outcome, "ran": ran, "of": of, "shape": shape, "scope": scope}

    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tk\tflaky: a race\n"
                                "set-runner\trunner\tpi-shell::zle_pty\tp\tflaky: a race\n")
    rc, out = summary()
    check("a flaky failure with no retry", ("FAILED `k`: **NEW** (listed as `flaky: a race`, but no retry of its unit ran)" in out, rc),
          (True, 1))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("pass")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that passed on a retry of the whole unit",
          ("FAILED `k`: KNOWN (flaky: a race; it passed on retry 2 of 2, a rerun of the unit: 2 of 2 tests, "
           "the binary again, --test-threads=4)" in out, "`p`: passed" in out,
           "| pi-shell set (runner) | **KNOWN** |" in out, rc), (True, False, True, 0))
    json.dump(dict(zle_runner, retries={"k": [dict(rt("unknown"),
                   unnamed="nextest_outcomes.py:45: no row names a <rerunFailure> of type 'test wat'; add one to TYPES")]}),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure whose retry the table cannot read: the line names the type, and it is not KNOWN",
          ("but no retry of its shape passed it: unknown (a rerun of the unit: 2 of 2 tests, "
           "the binary again, --test-threads=4; nextest_outcomes.py:45: no row names a <rerunFailure> of type 'test wat'"
           in out, "| pi-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
    # A test an attempt of which carried a shape no row of the outcome table names: the reading
    # published for that test is UNKNOWN, naming the shape, however its retries ended. The record
    # of nextest's own flaky attempt holds only the pass the case ended with, and a whole-unit
    # retry that could not be read may be followed by a clean one; neither is an answer, because
    # what the attempt before them did is not known. A known-failure entry names k, so a retry could
    # have made it KNOWN: it reads UNKNOWN. Its unit failed, but no failure of it reads NEW, so the
    # unit reads UNKNOWN too (a known failure is no fault), naming k, and the first line does not say
    # that the run found no fault while that unit lists one.
    shape_said = "nextest_outcomes.py:45: no row names a <flakyFailure> of type 'test infrastructure failure'"
    for label, tries, unreadable in (
            ("whose only record is the pass nextest's own retry ended with", [rt("pass")], True),
            ("whose unreadable retry was followed by a clean one", [rt("unknown"), rt("pass")], True),
            ("the control: the same retries with a shape the table names", [rt("unknown"), rt("pass")], False)):
        fixture = dict(zle_runner, retries={"k": tries})
        if unreadable:
            fixture["unreadable"] = {"k": shape_said}
        json.dump(fixture, open(os.path.join(res, "zle-runner.json"), "w"))
        rc, out = summary()
        top = next((l for l in out.splitlines() if l.startswith("**Exit ")), "")
        check(f"a flaky failure {label} reads {'UNKNOWN' if unreadable else 'KNOWN'}",
              (f"FAILED `k`: UNKNOWN ({os.path.basename(__file__)}: a result this reader has no row for: "
               f"k: {shape_said})" in out, "FAILED `k`: KNOWN (flaky: a race;" in out,
               "| pi-shell set (runner) | **UNKNOWN** |" in out, "found no fault" in top, rc),
              (unreadable, not unreadable, unreadable, False, 2 if unreadable else 0))
    # A unit's failure that the reader can read outranks its test that it cannot (a type no row of
    # the outcome table names), end to end: the unit fails, the row fails and the summary exits 1;
    # that test reads NEW, its shape named, as no known-failure entry names it. Red before: the
    # unit read UNKNOWN, the summary exited 2 and its first line said that it found no fault. The
    # control: both types named.
    zle_file = os.path.join(res, "zle-runner.json")
    kept_known = open(known_file).read()
    open(known_file, "w").write("# none\n")

    def zle_unit(fn, cases, retry=None):
        json.dump(dict(cases_junit(fn, cases), row="set-runner", unit="pi-shell::zle_pty", who="runner"), open(zle_file, "w"))
        if retry:
            record_retry(zle_file, *retry)
        rc, out = summary()
        return rc, out, next((l for l in out.splitlines() if l.startswith("**Exit ")), "")

    rc, out, top = zle_unit("set-readable-beside-unnamed.xml", [("x", named_fail), ("z", wat), ("p", [])])
    check("summary: a failure the reader can read beside a test of a type no row names fails the unit, the shape named",
          ("| pi-shell set (runner) | **FAIL** |" in out, top.startswith("**Exit 1 (FAIL)**: it found a fault"),
           "FAILED `pi-builtins::x`: **NEW**" in out,
           "FAILED `pi-builtins::z`: **NEW** (no known-failure entry names it, so no retry could make it KNOWN; "
           f"{os.path.basename(__file__)}: a result this reader has no row for: pi-builtins::z: nextest_outcomes.py:" in out, rc),
          (True, True, True, True, 1))
    rc, out, top = zle_unit("set-both-named.xml", [("x", named_fail), ("z", named_fail), ("p", [])])
    check("  the control: the same unit with both types named fails", ("| pi-shell set (runner) | **FAIL** |" in out, rc), (True, 1))
    # A unit whose only failure is of a type no row names reads UNKNOWN (no failure of it can be
    # read), and that failure reads NEW, its shape named; the first line names the failure such a
    # row lists and does not say that the run found no fault. Red before: the failure read UNKNOWN
    # and the first line said so. The control, in the same run: a unit that could not be read and
    # lists no failure (exit 100 with every test passed) does say that it found no fault.
    rc, out, top = zle_unit("set-unnamed-alone.xml", [("z", wat), ("p", [])])
    check("summary: a unit whose only failure is of a type no row names reads UNKNOWN, the failure NEW, and the "
          "first line names it and does not say that the run found no fault",
          ("| pi-shell set (runner) | **UNKNOWN** |" in out, "FAILED `pi-builtins::z`: **NEW** (no known-failure entry" in out,
           top.startswith("**Exit 2 (UNKNOWN)**: these rows could not be read and read UNKNOWN: pi-shell set (runner) "
                          "(`set-runner`). They list 1 failure(s)"), "found no fault" in top, rc),
          (True, True, True, False, 2))
    rc, out, top = zle_unit("set-all-passed-exit-100.xml", [("p", [])])
    check("  the control: a unit that could not be read and lists no failure says that it found no fault",
          ("| pi-shell set (runner) | **UNKNOWN** |" in out, top.startswith("**Exit 2 (UNKNOWN)**: it found no fault, but"), rc),
          (True, True, 2))
    # A unit whose failures it can read are all known, beside a test of a whole-unit retry whose
    # type no row names, reads UNKNOWN, never KNOWN, naming that test; with a failure that reads NEW
    # beside them it fails, and the summary names that test in its own line. Red before (the
    # second): the unit read UNKNOWN and the test was named only in its note. The control: the same
    # retry with that test passing reads KNOWN.
    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tpi-builtins::k\tflaky: a race\n")
    for label, cases, p_case, want in (
            ("a known failure and a test a retry could not read: UNKNOWN, never KNOWN",
             [("k", named_fail), ("p", [])], wat, ("UNKNOWN", True, True, False, 2)),
            ("a NEW failure beside them fails, the test named in its own line",
             [("k", named_fail), ("x", named_fail), ("p", [])], wat, ("FAIL", False, True, True, 1)),
            ("  the control: the same retry with that test passing reads KNOWN",
             [("k", named_fail), ("p", [])], [], ("KNOWN", False, True, False, 0))):
        again = [(n, {"k": [], "p": p_case}.get(n, e)) for n, e in cases]
        rc, out, top = zle_unit(f"set-retry-{len(cases)}-{len(p_case)}.xml", cases,
                                ("pi-builtins::k", cases_xml(f"set-retry-{len(cases)}-{len(p_case)}-again.xml", again),
                                 "the binary again"))
        check(f"summary: {label}",
              (next((v for v in ("UNKNOWN", "FAIL", "KNOWN", "PASS") if f"| pi-shell set (runner) | **{v}** |" in out), None),
               "`pi-shell::zle_pty` (runner): UNKNOWN: no failure of it reads NEW, and a result of these tests has no row in "
               "this reader: pi-builtins::p: nextest_outcomes.py:" in out,
               "FAILED `pi-builtins::k`: KNOWN (flaky: a race; it passed on retry 1 of 1" in out,
               f"`pi-shell::zle_pty` (runner): `pi-builtins::p`: UNKNOWN ({os.path.basename(__file__)}: a result this reader "
               "has no row for: pi-builtins::p: nextest_outcomes.py:" in out, rc),
              want)
    open(known_file, "w").write(kept_known)
    json.dump(zle_runner, open(zle_file, "w"))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("fail")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that failed every try",
          ("FAILED `k`: **NEW** (listed as `flaky: a race`, but no retry of its shape passed it: fail" in out,
           "| pi-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("partial", 1, 2, "the test alone, 1 thread")]}),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that passes alone and fails at the unit's threads",
          ("FAILED `k`: **NEW** (listed as `flaky: a race`, but no retry of its shape passed it: fail (a rerun of the unit: "
           "2 of 2 tests, the binary again, --test-threads=4); partial (a rerun of the unit: 1 of 2 tests, the test alone, "
           "1 thread))" in out,
           "| pi-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
    # Where each test has a process of its own (nextest, record_retry's scope own-process), a retry of
    # the test alone is that process again, as nextest's own retries are, and its pass counts.
    json.dump(dict(zle_runner, retries={"k": [rt("pass", 1, 2, "nextest's retry", "own-process")]}),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that passed in its own process again",
          ("FAILED `k`: KNOWN (flaky: a race; it passed on retry 1 of 1, in its own process again: 1 of 2 tests, "
           "nextest's retry)" in out, rc), (True, 0))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("skip")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure whose retry skipped itself", ("FAILED `k`: **NEW**" in out, rc), (True, 1))
    # Each retry record_retry reads as no evidence leaves the listed flaky failure a failure: no
    # reader (the unit's verdict, its failure's line, the row) reads it KNOWN or PASS, though the
    # retry's own events hold the test's `ok`. Where the retry made the unit UNKNOWN the row is
    # UNKNOWN; where it only failed to show a pass the row is FAIL. The control is the same retry
    # finished and whole, which reads KNOWN.
    zle_log = os.path.join(d, "zle-retry.log")

    def zev(name, event="ok", stdout=""):
        return json.dumps({"type": "test", "event": event, "name": name, "stdout": stdout}) + "\n"

    zle_end = json.dumps({"type": "suite", "event": "ok", "passed": 2, "failed": 0}) + "\n"
    zle_whole = zev("p") + zev("k")
    no_evidence = {}
    for case, text in (
            ("a finished, whole retry (the control)", zle_whole + zle_end),
            ("the test's own NOT-RUN line", "NOT-RUN k: this kernel runs a program held open for writing\n" + zle_whole + zle_end),
            ("an inline skip marker", zev("p") + zev("k", stdout="skipped: no zsh here\n") + zle_end),
            ("no suite end", zle_whole),
            ("not_run=7", zle_whole + zle_end.replace('"failed": 0', '"failed": 0, "not_run": 7')),
            ("an ok after the end", zev("p") + zev("k", "failed") + zle_end.replace('"ok"', '"failed"', 1) + zev("k")),
            ("a result from --logfile", zev("p") + zev("k", stdout="This result comes from libtest's --logfile "
                                                                   "(libtest-bound.py): its event on stdout was cut.\n") + zle_end),
            ("the test twice", zev("p") + zev("k", "failed") + zev("k") + zle_end),
            ("an ok after the failure, before the end",
             zev("p") + zev("k", "failed") + zev("k") + zle_end.replace('"ok", "passed": 2, "failed": 0',
                                                                         '"failed", "passed": 1, "failed": 1')),
            ("suite counts that disagree", zle_whole + zle_end.replace('"passed": 2', '"passed": 1')),
            ("not_run null", zle_whole + zle_end.replace('"failed": 0', '"failed": 0, "not_run": null'))):
        json.dump(zle_runner, open(os.path.join(res, "zle-runner.json"), "w"))
        open(zle_log, "w").write(text)
        record_retry(os.path.join(res, "zle-runner.json"), "k", zle_log, "the binary again, --test-threads=4")
        rc, out = summary()
        row = next((s for s in ("KNOWN", "UNKNOWN", "FAIL", "PASS") if f"| pi-shell set (runner) | **{s}** |" in out), None)
        no_evidence[case] = ("FAILED `k`: KNOWN" in out, "FAILED `k`: **NEW**" in out, row, rc)
    check("a retry that gives no evidence never makes a flaky failure KNOWN or PASS, by any reader", no_evidence,
          {"a finished, whole retry (the control)": (True, False, "KNOWN", 0),
           "the test's own NOT-RUN line": (False, True, "UNKNOWN", 2),
           "an inline skip marker": (False, True, "FAIL", 1),
           "no suite end": (False, True, "UNKNOWN", 2),
           "not_run=7": (False, True, "UNKNOWN", 2),
           "an ok after the end": (False, True, "UNKNOWN", 2),
           "a result from --logfile": (False, True, "FAIL", 1),
           "the test twice": (False, True, "UNKNOWN", 2),
           "an ok after the failure, before the end": (False, True, "UNKNOWN", 2),
           "suite counts that disagree": (False, True, "UNKNOWN", 2),
           "not_run null": (False, True, "UNKNOWN", 2)})
    # The summary reads a retry entry by its `unread` reason before its outcome: an entry that says
    # `pass` and carries a reason (a writer that kept the event's outcome) is no pass. The control is
    # the same entry without the reason, which reads KNOWN.
    pass_unread = {}
    for case, entry in (("the entry without a reason (the control)", rt("pass")),
                        ("the same entry with an unread reason", dict(rt("pass"), unread="its record has no suite end"))):
        json.dump(dict(zle_runner, retries={"k": [entry]}), open(os.path.join(res, "zle-runner.json"), "w"))
        rc, out = summary()
        row = next((s for s in ("KNOWN", "UNKNOWN", "FAIL", "PASS") if f"| pi-shell set (runner) | **{s}** |" in out), None)
        pass_unread[case] = ("FAILED `k`: KNOWN" in out, "FAILED `k`: **NEW**" in out, row, rc)
    check("a retry entry that says pass and carries an unread reason is no pass in the summary", pass_unread,
          {"the entry without a reason (the control)": (True, False, "KNOWN", 0),
           "the same entry with an unread reason": (False, True, "FAIL", 1)})
    json.dump(zle_runner, open(os.path.join(res, "zle-runner.json"), "w"))
    json.dump(dict(zle_runner, retries={"k": [rt("pass")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    open(known_file, "a").write("set-runner\trunner\tpi-shell::zle_pty\tgone\tflaky: a race\n")
    rc, out = summary()
    check("a flaky entry whose test left its unit is to be removed",
          ("`gone`: no longer in its unit (listed for: flaky: a race)" in out, rc), (True, 1))
    json.dump(zle_runner, open(os.path.join(res, "zle-runner.json"), "w"))
    # The scripts' retries: flaky_failed names the failed tests with a flaky entry, and record_retry
    # adds one retry of the whole unit: `pass` only when the retry ran every test the unit ran and the
    # test passed; a pass in a smaller run (the test alone) is `partial`. An event after other text
    # on its line counts. Each retry names the other tests it failed (also_failed): q, which the
    # first attempt failed too, so it is no retry-only failure.
    rj, rl = os.path.join(d, "retry.json"), os.path.join(d, "retry.log")
    json.dump(result("set-runner", "pi-shell::zle_pty", "runner", "FAIL", 101, 1, passed=1, failed=2, failures=["k", "q"],
                     tests=[("a", 1.0), ("k", 1.0), ("q", 1.0)]), open(rj, "w"))
    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tk\tflaky: a race\n"
                                "set-runner\trunner\tpi-shell::zle_pty\tq\tthe host\n")
    check("flaky_failed", flaky_failed(rj, known_file), ["k"])

    def ev(name, event, stdout=""):
        return json.dumps({"type": "test", "event": event, "name": name, "stdout": stdout}) + "\n"

    def end_ev(passed, failed):
        return json.dumps({"type": "suite", "event": "failed" if failed else "ok", "passed": passed,
                           "failed": failed}) + "\n"

    open(rl, "w").write(ev("a", "ok") + ev("k", "failed") + ev("q", "failed") + end_ev(1, 2))
    o1 = record_retry(rj, "k", rl, "4 threads")
    open(rl, "w").write(ev("k", "ok") + end_ev(1, 0))
    o2 = record_retry(rj, "k", rl, "alone")
    # An event glued behind a child's unfinished line is read by nobody, so the retry that holds
    # one did not report that test: `fail`, never a pass on a line of another shape.
    open(rl, "w").write(ev("a", "ok") + "test k ... " + ev("k", "ok") + ev("q", "failed") + end_ev(1, 1))
    o3 = record_retry(rj, "k", rl, "4 threads")
    check("record_retry of the whole unit and of the test alone", (o1, o2, o3, json.load(open(rj))["retries"]["k"]),
          ("fail", "partial", "fail", [{"outcome": "fail", "ran": 3, "of": 3, "shape": "4 threads", "scope": "whole-unit",
                                        "also_failed": ["q"]},
                                       {"outcome": "partial", "ran": 1, "of": 3, "shape": "alone", "scope": "whole-unit"},
                                       {"outcome": "fail", "ran": 2, "of": 3, "shape": "4 threads", "scope": "whole-unit",
                                        "also_failed": ["q"]}]))
    # A child's own record holding an `ok` event of the same test inside one of its fields is no
    # result either: the retry failed, and reading JSON nested in output would have passed it.
    nested = json.dumps({"type": "log", "replayed_result": json.loads(ev("k", "ok"))})
    open(rl, "w").write(ev("a", "ok") + ev("k", "failed") + nested + "\n" + ev("q", "failed") + end_ev(1, 2))
    check("record_retry with an ok event nested in a child's record", record_retry(rj, "k", rl, "4 threads"), "fail")

    def fresh_retry(name):
        """A result of the same failed unit, for a row that reads what the retry wrote into it."""
        path = os.path.join(d, name)
        json.dump(result("set-runner", "pi-shell::zle_pty", "runner", "FAIL", 101, 1, passed=1, failed=2,
                         failures=["k", "q"], tests=[("a", 1.0), ("k", 1.0), ("q", 1.0)]), open(path, "w"))
        return path

    def suite_ev(event="ok", **kw):
        return json.dumps(dict({"type": "suite", "event": event}, **kw)) + "\n"

    # The runner recovers a result from libtest's --logfile when the event on stdout was cut. That
    # file holds the verdict and not a line of the test's own output, so the retry read nothing
    # that can pass the test: `fail`, and the retry says why. The control is the same event with
    # the test's own output.
    rjr = fresh_retry("retry-recovered.json")
    recovery = ("This result comes from libtest's --logfile (libtest-bound.py): its event on stdout "
                "was cut.\n")
    open(rl, "w").write(ev("a", "ok") + ev("k", "ok", recovery) + ev("q", "ok") + suite_ev(passed=3, failed=0))
    o_rec = record_retry(rjr, "k", rl, "4 threads")
    got_rec = json.load(open(rjr))
    rjc = fresh_retry("retry-recovered-control.json")
    open(rl, "w").write(ev("a", "ok") + ev("k", "ok", "ordinary output\n") + ev("q", "ok") + suite_ev(passed=3, failed=0))
    o_ctl = record_retry(rjc, "k", rl, "4 threads")
    check("record_retry of a result the runner took from --logfile, and of the same event with the test's own output",
          (o_rec, "--logfile" in got_rec["retries"]["k"][0].get("unread", ""), got_rec.get("status"), o_ctl,
           json.load(open(rjc))["status"]),
          ("fail", True, "FAIL", "pass", "FAIL"))
    # A retry whose runner reports tests it never ran tested this unit no better than the attempt
    # before it, however its own events read: the unit is UNKNOWN by that count, as a first
    # attempt with the same record is. The control is the same retry with none left to run.
    rjn = fresh_retry("retry-not-run.json")
    open(rl, "w").write(ev("a", "ok") + ev("k", "ok") + ev("q", "ok") + suite_ev("failed", passed=3, failed=0, not_run=7))
    o_nr = record_retry(rjn, "k", rl, "4 threads")
    got_nr = json.load(open(rjn))
    rjn0 = fresh_retry("retry-not-run-none.json")
    open(rl, "w").write(ev("a", "ok") + ev("k", "ok") + ev("q", "ok") + suite_ev(passed=3, failed=0, not_run=0))
    o_nr0 = record_retry(rjn0, "k", rl, "4 threads")
    check("record_retry of a retry whose runner reported 7 tests it never ran, and of the same retry with none left to run",
          (o_nr, got_nr["status"], "not_run=7" in got_nr.get("note", ""),
           "not_run=7" in got_nr["retries"]["k"][0].get("unread", ""), o_nr0, json.load(open(rjn0))["status"]),
          ("unread", "UNKNOWN", True, True, "pass", "FAIL"))
    # An `ok` of the same test written after the retry's own suite end (a child replaying a record,
    # another run's log in the same file) is no result of that retry: it passes nothing, and the
    # unit is UNKNOWN by name. The control is the same failed retry without that line.
    rja = fresh_retry("retry-after-end.json")
    open(rl, "w").write(ev("a", "ok") + ev("k", "failed") + ev("q", "failed")
                        + suite_ev("failed", passed=1, failed=2) + ev("k", "ok"))
    o_af = record_retry(rja, "k", rl, "4 threads")
    got_af = json.load(open(rja))
    rjg = fresh_retry("retry-genuine-failed.json")
    open(rl, "w").write(ev("a", "ok") + ev("k", "failed") + ev("q", "failed") + suite_ev("failed", passed=1, failed=2))
    o_gf = record_retry(rjg, "k", rl, "4 threads")
    check("record_retry with an ok after the retry's own end, and the same failed retry without it",
          (o_af, got_af["status"], "after the retry's own end: k" in got_af.get("note", ""), o_gf,
           json.load(open(rjg))["status"]),
          ("unread", "UNKNOWN", True, "fail", "FAIL"))
    # A retry is read as parse_libtest reads a first attempt. A log with no suite end is a run the
    # binary did not finish (a crash after the test's `ok`), and a test that wrote a NOT-RUN line of
    # its own to stderr skipped itself: neither retry is evidence, and the unit is UNKNOWN by name.
    # A `not_run` of `false` is no count, so it is named too. Each control is the same retry
    # finished, or with the NOT-RUN line of another test, which leaves the unit FAIL.
    def retry_of(name, text):
        path = fresh_retry(name)
        open(rl, "w").write(text)
        out = record_retry(path, "k", rl, "4 threads")
        got = json.load(open(path))
        return out, got["status"], got["retries"]["k"][0].get("unread", ""), got.get("note", "")

    whole = ev("a", "ok") + ev("k", "ok") + ev("q", "ok")
    got_end = retry_of("retry-no-end.json", whole)
    got_end0 = retry_of("retry-no-end-control.json", whole + suite_ev(passed=3, failed=0))
    got_skip = retry_of("retry-not-run-line.json",
                        "NOT-RUN k: this kernel runs a program held open for writing\n" + whole + suite_ev(passed=3, failed=0))
    got_skip0 = retry_of("retry-not-run-line-control.json",
                         "NOT-RUN zz: another test's line\n" + whole + suite_ev(passed=3, failed=0))
    got_false = retry_of("retry-not-run-false.json", whole + suite_ev(passed=3, failed=0, not_run=False))
    check("record_retry of a retry with no suite end, with the test's own NOT-RUN line, and with not_run false, "
          "against the same retry finished and with another test's NOT-RUN line",
          [(o, s, w[:60], "retry of k" in n) for o, s, w, n in (got_end, got_end0, got_skip, got_skip0, got_false)],
          [("unread", "UNKNOWN", "its record has no suite end, so the binary did not finish th", True),
           ("pass", "FAIL", "", False),
           ("unread", "UNKNOWN", "the test skipped itself (NOT-RUN k: this kernel runs a progr", True),
           ("pass", "FAIL", "", False),
           ("unread", "UNKNOWN", "its record says not_run=False: that many test(s) never ran", True)])
    # The retry's suite counts are checked against the events it read, as parse_libtest checks a
    # first attempt: an `ok` of the test written into the run after its failure (a child on the
    # same pipe) shows as one count too many, and two results that disagree make the test UNKNOWN,
    # so the later `ok` never erases the failure. The controls are the same retry with its counts
    # right (pass, above) and the failed retry alone (fail, above).
    got_counts = retry_of("retry-counts.json", whole + suite_ev(passed=2, failed=0))
    got_second = retry_of("retry-second-result.json", ev("a", "ok") + ev("k", "failed") + ev("q", "failed") + ev("k", "ok")
                          + suite_ev("failed", passed=1, failed=2))
    check("record_retry of a retry whose suite counts disagree with its events, and of an ok after the test's failure "
          "before the end",
          [(o, s, w.split("; ")[0], "2 results named k" in w) for o, s, w, _ in (got_counts, got_second)],
          [("unread", "UNKNOWN", "its suite says passed=2 failed=0, the events 3 and 0", False),
           ("unread", "UNKNOWN", "its suite says passed=1 failed=2, the events 2 and 2", True)])
    # `not_run` is a count: only the integer 0 (or no field) says none was left to run. Every other
    # value, falsy ones included, leaves the unit UNKNOWN by name, in a retry and in a first attempt.
    odd_not_run = (None, False, 0.0, "", -1, "7", 7)
    check("record_retry of a retry whose not_run is no integer 0, against 0",
          {repr(v): retry_of(f"retry-not-run-{i}.json", whole + suite_ev(passed=3, failed=0, not_run=v))[:2]
           for i, v in enumerate(odd_not_run + (0,))},
          dict({repr(v): ("unread", "UNKNOWN") for v in odd_not_run}, **{"0": ("pass", "FAIL")}))
    # An `ok` of the test written only after the retry's own end (no result of it before) is no
    # result of the retry: the retry is `unread` and the unit UNKNOWN, never a pass of the test.
    got_lone = retry_of("retry-after-end-only.json", ev("a", "ok") + ev("q", "failed")
                        + suite_ev("failed", passed=1, failed=1) + ev("k", "ok"))
    check("record_retry of a retry that reports the test only after its own end",
          (got_lone[0], got_lone[1], "after the retry's own end: k" in got_lone[2]), ("unread", "UNKNOWN", True))
    # Two results under the test's name (two files' cases of the same class and name, or one test's
    # event twice in a log) cannot say which is the test that failed: `fail`, and the retry says
    # why, in either order. The control is the same report with the name once.
    def dup_xml(first, second):
        case = '<testcase classname="p" name="t" file="{}" time="1">{}</testcase>'
        return ('<testsuites><testsuite name="p">' + case.format("a.rs", first) + case.format("b.rs", second)
                + "</testsuite></testsuites>")

    rjd = os.path.join(d, "retry-dup.json")
    jd = os.path.join(d, "retry-dup.xml")
    got_dup = []
    for first, second in (('<failure message="x"/>', ""), ("", '<failure message="x"/>'), ("", "")):
        json.dump(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, failed=1, failures=["p::t"],
                         tests=[("p::t", 1.0)]), open(rjd, "w"))
        open(jd, "w").write(dup_xml(first, second))
        got_dup.append((record_retry(rjd, "p::t", jd, "the unit"),
                        "2 results named p::t" in json.load(open(rjd))["retries"]["p::t"][0].get("unread", ""),
                        json.load(open(rjd))["status"]))
    json.dump(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, failed=1, failures=["p::t"],
                     tests=[("p::t", 1.0)]), open(rjd, "w"))
    open(jd, "w").write('<testsuites><testsuite name="p"><testcase classname="p" name="t" file="a.rs" time="1"/>'
                        "</testsuite></testsuites>")
    got_dup.append((record_retry(rjd, "p::t", jd, "the unit"), False, json.load(open(rjd))["status"]))
    got_dup.append(retry_of("retry-dup-log.json", ev("a", "ok") + ev("k", "failed") + ev("k", "ok") + ev("q", "ok")
                            + suite_ev(passed=3, failed=1))[0])
    check("record_retry of a report that names the test twice: results that disagree, in either order, are "
          "UNKNOWN; two that agree are no pass; against the name once",
          got_dup, [("unread", True, "UNKNOWN"), ("unread", True, "UNKNOWN"), ("fail", True, "FAIL"),
                    ("pass", False, "FAIL"), "unread"])
    # nextest's and bun's retries are JUnit reports of the whole unit.
    jb = os.path.join(d, "bun-retry.xml")
    open(jb, "w").write('<testsuites><testsuite name="test/x.test.ts"><testsuite name="PDF pages"><testcase '
                        'name="paints (each) page." classname="PDF pages" file="test/x.test.ts"/></testsuite></testsuite></testsuites>')
    rjb = os.path.join(d, "retry-bun.json")
    json.dump(result("ts-ca", "shard 1/10", "runner", "FAIL", 1, 1, failed=1, failures=["PDF pages::paints (each) page."],
                     tests=[("PDF pages::paints (each) page.", 1.0)]), open(rjb, "w"))
    rjn = os.path.join(d, "retry-nextest.json")
    json.dump(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, passed=1, failed=1, failures=["pi-builtins::t2"],
                     tests=[("pi-builtins::t1", 1.0), ("pi-builtins::t2", 1.0)]), open(rjn, "w"))
    check("record_retry from a JUnit report", (record_retry(rjb, "PDF pages::paints (each) page.", jb, "the shard"),
          record_retry(rjn, "pi-builtins::t2", ju, "the unit"), record_retry(rjn, "absent", jb, "the unit")),
          ("pass", "fail", "fail"))
    jo = os.path.join(d, "own-retry.xml")
    open(jo, "w").write('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="t2" time="1"/>'
                        '</testsuite></testsuites>')
    check("record_retry of a nextest test alone: partial for a whole-unit scope, pass in its own process",
          (record_retry(rjn, "pi-builtins::t2", jo, "alone"), record_retry(rjn, "pi-builtins::t2", jo, "alone", "own-process")),
          ("partial", "pass"))
    # A retry that passed after a skip marker checked nothing: `skip`, from a libtest log and from a
    # JUnit report.
    open(rl, "w").write(ev("a", "ok") + ev("k", "ok", "skipped: no zsh here\n") + ev("q", "failed") + end_ev(2, 1))
    jsk = os.path.join(d, "skip-retry.xml")
    open(jsk, "w").write('<testsuites><testsuite name="p"><testcase classname="p" name="t" time="1"><system-err>'
                         'p: the host half is skipped: names do not fold\n</system-err></testcase></testsuite></testsuites>')
    check("record_retry of a retry that skipped itself", (record_retry(rj, "k", rl, "4 threads"),
          record_retry(rj, "p::t", jsk, "the unit")), ("skip", "skip"))
    # The closed table where the script ran the retry itself: an outcome type no row of
    # .github/sami/nextest_outcomes.py names is read by neither rule, so the retry is `unknown`,
    # the record keeps the type, and the unit reads UNKNOWN naming this reader, the test and the
    # type. Nothing of it can read as a pass: no failure comes off the list for an unknown retry.
    jun = os.path.join(d, "unnamed-retry-report.xml")
    open(jun, "w").write('<testsuites><testsuite name="pi-builtins">'
                         '<testcase classname="pi-builtins" name="t1" time="1"/>'
                         '<testcase classname="pi-builtins" name="t2" time="1">'
                         '<failure type="test wat">thread \'t2\' (1) panicked at src/lib.rs:1:1:\nleft 1, right 2\n'
                         '</failure></testcase></testsuite></testsuites>')
    got = record_retry(rjn, "pi-builtins::t2", jun, "the unit again", "own-process")
    rr = json.load(open(rjn))
    last = rr["retries"]["pi-builtins::t2"][-1]
    check("record_retry of a retry whose type the table does not name",
          (got, last["outcome"], "no row names a <failure> of type 'test wat'" in last.get("unnamed", ""), rr["status"],
           rr["note"].startswith(f"{os.path.basename(__file__)}: a retry this reader has no row for: "
                                 "pi-builtins::t2: nextest_outcomes.py:"), "test wat" in rr["note"]),
          ("unknown", "unknown", True, "UNKNOWN", True, True))
    # Known self-skips (`skips: `, a sixth field: the skip line's start): a self-skip reads KNOWN only
    # when each of its lines starts as an entry of its row and user says; one user's entry never
    # covers the other user.
    def bx(who, skipped, lines):
        return dict(result("builtins", "pi-builtins", who, "UNKNOWN", 0, 1, passed=1,
                           tests=[("a", 1.0)] + [(s, 1.0) for s in skipped], self_skipped=skipped,
                           skip_lines={s: lines for s in skipped}), skip_only=True)

    json.dump(bx("runner", ["c"], ["c -p a b: skipped, it needs root"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(bx("root", ["c"], ["c --reflink a b: skipped, this filesystem does not clone (x)"]),
              open(os.path.join(res, "b-root.json"), "w"))
    zle_k = "set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n"
    need_root = "builtins\trunner\tpi-builtins\tc\tskips: it needs root\tc {} a b: skipped, it needs root\n"
    no_clone = "builtins\troot\tpi-builtins\tc\tskips: no clone here\tc --reflink a b: skipped, this filesystem does not clone\n"
    open(known_file, "w").write(zle_k + need_root)
    rc, out = summary()
    check("a known skip for one user only", ("SKIPPED ITSELF `c`: KNOWN (it needs root)" in out,
          "| pi-builtins, nextest default profile | **UNKNOWN** |" in out, rc), (True, True, 2))
    open(known_file, "a").write(no_clone)
    rc, out = summary()
    check("a known skip for each user", ("| pi-builtins, nextest default profile | **KNOWN** |" in out, rc), (True, 0))
    open(known_file, "w").write(zle_k + need_root.replace("builtins\trunner", "builtins\troot") + no_clone)
    rc, out = summary()
    check("a known skip listed for the other user", ("`pi-builtins` (runner): UNKNOWN: 1 test(s) skipped themselves" in out, rc),
          (True, 1))
    open(known_file, "w").write(zle_k + need_root.replace("builtins", "workspace", 1) + no_clone)
    rc, out = summary()
    check("a known skip listed for another row", ("`pi-builtins` (runner): UNKNOWN: 1 test(s) skipped themselves" in out, rc),
          (True, 2))
    open(known_file, "w").write(zle_k + need_root + no_clone)
    json.dump(bx("runner", ["c"], ["c -p a b: skipped, it needs root", "c -p a b: skipped, no FIFO"]),
              open(os.path.join(res, "b-runner.json"), "w"))
    rc, out = summary()
    check("a self-skip with one line no entry starts", ("`pi-builtins` (runner): UNKNOWN" in out, rc), (True, 2))
    # Every skip line counts: twenty lines an entry names and a twenty-first it does not is UNKNOWN
    # (CiReview at 15d6f1a9: only the first 20 lines were kept, so the 21st was never matched).
    json.dump(bx("runner", ["c"], [f"c -p a b: skipped, it needs root ({i})" for i in range(20)] + ["c -p a b: skipped, no FIFO"]),
              open(os.path.join(res, "b-runner.json"), "w"))
    rc, out = summary()
    check("a self-skip whose 21st line no entry starts", ("`pi-builtins` (runner): UNKNOWN" in out, rc), (True, 2))
    json.dump(bx("runner", ["c"], ["c -p a b: skipped, it needs root"]), open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "a").write("builtins\trunner\tpi-builtins\ta\tskips: stale\ta: skipped\n")
    rc, out = summary()
    check("a known skip whose test ran without skipping itself is to be removed",
          ("`a`: ran without skipping itself (listed: skips `a: skipped`: stale)" in out, rc), (True, 1))
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    # nextest's own retries, in its JUnit report as nexte.st documents it (docs/machine-readable/junit,
    # the fixture-project example): a test that failed and then passed has <flakyFailure> children
    # and reads FLAKY, a failure with its retries for the `flaky: ` rule; a test that failed every
    # attempt keeps <failure> with <rerunFailure> children; nextest exits 0 when only flaky tests
    # failed first.
    def attempt(tag, msg):
        return (f'<{tag} timestamp="2024-01-09T07:50:12.665+00:00" time="0.004" type="test failure">{msg}\n'
                'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n'
                '<system-out>\nrunning 1 test\ntest x ... FAILED\n</system-out><system-err>panicked</system-err>'
                f'</{tag}>')

    cwd = '<testcase name="test_cwd" classname="fixture-project::basic" time="0.004"></testcase>'
    fail_assert = ('<testcase name="test_failure_assert" classname="fixture-project::basic" time="0.004">'
                   '<failure type="test failure">thread &apos;test_failure_assert&apos; panicked at tests/basic.rs:19:5:\n'
                   'assertion `left == right` failed: this is an assertion</failure>'
                   + attempt("rerunFailure", "thread &apos;test_failure_assert&apos; panicked at tests/basic.rs:19:5:")
                   + attempt("rerunFailure", "thread &apos;test_failure_assert&apos; panicked at tests/basic.rs:19:5:")
                   + '<system-out>\nrunning 1 test\n</system-out></testcase>')
    flaky_mod_4 = ('<testcase name="test_flaky_mod_4" classname="fixture-project::basic" time="0.004">'
                   + "".join(attempt("flakyFailure", f"thread &apos;test_flaky_mod_4&apos; panicked at tests/basic.rs:43:9:\n"
                                                     f"Failed because attempt {i} % 4 != 0") for i in (1, 2, 3))
                   + '</testcase>')
    nj = os.path.join(d, "nextest-retries.xml")

    def nextest(cases, code):
        with open(nj, "w") as f:
            f.write('<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="nextest-run" tests="3" failures="1" errors="0">'
                    f'<testsuite name="fixture-project::basic" tests="3" disabled="0" errors="0" failures="1">{cases}'
                    '</testsuite></testsuites>')
        return parse_junit(nj, str(code), 1, "builtins", "pi-builtins", "runner", (0,), (100,))

    fm4, fa = "fixture-project::basic::test_flaky_mod_4", "fixture-project::basic::test_failure_assert"
    r = nextest(cwd + flaky_mod_4, 0)
    check("nextest: exit 0 with a flaky test", (r["status"], r["passed"], r["failures"], [t["outcome"] for t in r["retries"][fm4]],
                                                r["retries"][fm4][0]["first_failure"]),
          ("FAIL", 1, [fm4], ["fail", "fail", "pass"],
           "thread 'test_flaky_mod_4' panicked at tests/basic.rs:43:9: Failed because attempt 1 % 4 != 0"))
    json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "w").write(zle_k + f"builtins\trunner\tpi-builtins\t{fm4}\tflaky: attempt % 4\n")
    rc, out = summary()
    check("nextest: a listed flaky test that passed on its own retry", (
        f"FAILED `{fm4}`: KNOWN (flaky: attempt % 4; it passed on retry 3 of 3, in its own process again: 1 of 2 tests, "
        "nextest's own retry 3 of 3; first failure: thread 'test_flaky_mod_4' panicked" in out,
        "| pi-builtins, nextest default profile | **KNOWN** |" in out, rc), (True, True, 0))
    open(known_file, "w").write(zle_k)
    rc, out = summary()
    check("nextest: an unlisted flaky test", (
        f"FAILED `{fm4}`: **NEW** (flaky, and not on the known-failure list: it passed on retry 3 of 3" in out,
        "| pi-builtins, nextest default profile | **FAIL** |" in out, rc), (True, True, 1))
    r = nextest(cwd + fail_assert + flaky_mod_4, 100)
    check("nextest: a test that failed every retry", (r["status"], r["failures"], [t["outcome"] for t in r["retries"].get(fa, [])]),
          ("FAIL", [fa, fm4], ["fail", "fail"]))
    check("nextest: a test that failed every retry, with exit 0", nextest(cwd + fail_assert, 0)["status"], "UNKNOWN")
    json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "w").write(zle_k + f"builtins\trunner\tpi-builtins\t{fm4}\tflaky: attempt % 4\n"
                                f"builtins\trunner\tpi-builtins\t{fa}\tflaky: an assertion\n")
    rc, out = summary()
    check("nextest: a listed flaky test that failed every retry", (
        f"FAILED `{fa}`: **NEW** (listed as `flaky: an assertion`, but no retry of its shape passed it: fail (in its own "
        "process again: 1 of 3 tests, nextest's own retry 1 of 2); fail" in out,
        "| pi-builtins, nextest default profile | **FAIL** |" in out, rc), (True, True, 1))
    # The summary of a builtins unit that ran no test (nextest_ran_nothing): its row UNKNOWN, never PASS or
    # KNOWN, and the unit's line names the filterset and the package that matched nothing.
    open(os.path.join(d, "b94.log"), "w", encoding="utf-8").write(
        f"{NEXTEST_FILTERSET}package(omp-builtins)\n  error: operator didn't match any packages\n   ╭────\n"
        " 1 │ package(omp-builtins)\n   ·         ──────┬─────\n   ·               ╰── no packages matched this\n"
        "   ╰────\n\nerror: failed to parse filterset\n")
    json.dump(nextest_unit(os.path.join(d, "b94.junit.xml"), "94", 30, "builtins", "pi-builtins", "runner"),
              open(os.path.join(res, "b-runner.json"), "w"))
    rc, out = summary()
    check("nextest ran nothing: the summary reads the row UNKNOWN and names the filter", (
        "| pi-builtins, nextest default profile | **UNKNOWN** |" in out,
        "`pi-builtins` (runner): UNKNOWN: nextest exit 94 (INVALID_FILTERSET): the filterset `package(omp-builtins)` "
        "names packages this tree does not have: `omp-builtins`" in out, rc), (True, True, 2))
    # Through the summary, a unit that ran nothing (exit 94) is never PASS and lends no pass to the other
    # user's unit: the builtins row's two units, runner and root (one row, so the units' counts tell them
    # apart). Each layer holds on its own: `sc.py nextest` alone, and `sc.py ran-nothing` whatever reading
    # it is given (here one that counted 94 as an ok exit and so marked the unit's self-skips for the
    # summary to cover). The gVisor builtins rows read PASS throughout.
    kept = {f: open(os.path.join(res, f)).read() for f in os.listdir(res)
            if json.load(open(os.path.join(res, f)))["row"] in ("builtins", "gv-builtins-uid1000", "gv-builtins-root")}
    for f in kept:
        os.remove(os.path.join(res, f))
    for who in GV_WHO:
        json.dump(result(f"gv-builtins-{who}", "pi-builtins", who, "PASS", 0, 1, passed=1, tests=[("a", 1.0)]),
                  open(os.path.join(res, f"gvb-{who}.json"), "w"))
    open(known_file, "w").write(zle_k)
    nlog94 = os.path.join(d, "host94.log")
    open(nlog94, "w", encoding="utf-8").write(open(os.path.join(d, "b94.log"), encoding="utf-8").read())

    def one_test(name, out):
        p = os.path.join(d, f"one-{name}.xml")
        open(p, "w").write('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="needs_it" '
                           f'time="0.1"><system-out>{out}</system-out></testcase></testsuite></testsuites>')
        return p

    one_pass, one_skip = one_test("pass", "ran\n"), one_test("skip", "needs_it: skipped: needs another user\n")

    def host_row(runner, root):
        """(the builtins row's verdict, its units' counts pass / known / fail / UNKNOWN, the summary's exit)."""
        json.dump(runner, open(os.path.join(res, "b-runner.json"), "w"))
        json.dump(root, open(os.path.join(res, "b-root.json"), "w"))
        rc, out = summary()
        m = re.search(r"^\| pi-builtins, nextest default profile \| \*\*([A-Z ]+)\*\* \| ([^|]+) \|", out, re.M)
        return (m.group(1), m.group(2).strip(), rc) if m else (None, None, rc)

    def host_unit(report, code, who, then=True):
        return nextest_unit(report, code, 1, "builtins", "pi-builtins", who, nlog94, then)

    # The other user's unit: runner's test skipped itself, and root's unit exited 94 beside a report in which
    # that test passed: runner's self-skip stays open. Controls:
    # no report beside the exit 94, and root's unit that ran and passed the test, which covers the self-skip.
    runner_skip = host_unit(one_skip, "0", "runner")
    check("nextest ran nothing: a unit that exited 94 covers no other user's self-skip, through the summary",
          {k: host_row(runner_skip, host_unit(rep, code, "root"))
           for k, rep, code in (("beside a passing report", one_pass, "94"), ("no report (control)", os.path.join(d, "one-none.xml"), "94"),
                                ("ran and passed it (control)", one_pass, "0"))},
          {"beside a passing report": ("UNKNOWN", "0 / 0 / 0 / 2", 2), "no report (control)": ("UNKNOWN", "0 / 0 / 0 / 2", 2),
           "ran and passed it (control)": ("PASS", "2 / 0 / 0 / 0", 0)})
    # Root's own unit: its only test skipped itself, and runner passed it. `sc.py nextest`
    # alone keeps exit 94 UNKNOWN with nothing for the summary to cover; `sc.py ran-nothing` does so for a
    # reading that counted 94 as ok. Control: the same unit at exit 0 is covered, and the row passes.
    runner_pass = host_unit(one_pass, "0", "runner")
    marked = os.path.join(d, "root-marked.json")
    json.dump(parse_junit(one_skip, "94", 1, "builtins", "pi-builtins", "root", (0, 94), (100,)), open(marked, "w"))
    sc_main("ran-nothing", marked, 0, 94, nlog94)
    check("nextest ran nothing: a unit that exited 94 beside a self-skip the other user passed is no pass, through the summary",
          {"sc.py nextest alone": host_row(runner_pass, host_unit(one_skip, "94", "root", then=False)),
           "ran-nothing on a reading that counted 94 ok": host_row(runner_pass, json.load(open(marked))),
           "exit 0 (control)": host_row(runner_pass, host_unit(one_skip, "0", "root"))},
          {"sc.py nextest alone": ("UNKNOWN", "1 / 0 / 0 / 1", 2), "ran-nothing on a reading that counted 94 ok": ("UNKNOWN", "1 / 0 / 0 / 1", 2),
           "exit 0 (control)": ("PASS", "2 / 0 / 0 / 0", 0)})
    # nextest.sh itself: its run fails a test listed `flaky: `, and the unit runs again, through a cargo-nextest
    # that writes what nextest 0.9.151 writes (a report; none on exit 94; one that lists no test on exit 4) and a
    # sudo that runs its command. A retry is read only from a report the same attempt wrote. An attempt with a pass
    # that ran no test (exit 94 or 4, whatever the other pass's exit) leaves the unit UNKNOWN, and no reader reads
    # its report: the retry is `unread`, the next retry still runs, and skip-lines leaves it out. An attempt whose
    # report path is still there after its removal, whatever that report's time, does not run and reads UNKNOWN.
    # Controls: a retry that passed with its own report reads KNOWN, and so does a folded one.
    a_test = "pi-builtins::a_test"
    diag = open(os.path.join(d, "b94.log"), encoding="utf-8").read().split("\n", 1)[1]

    def a_report(failed):
        return ('<testsuites><testsuite name="pi-builtins"><testcase classname="pi-builtins" name="a_test" time="0.1">'
                + ('<failure message="a probe failure"/>' if failed else "") + "</testcase></testsuite></testsuites>")

    def xml(*cases):
        """A JUnit report of CASES, each (name, failed); with none, a report that lists no test (nextest exit 4)."""
        return ('<testsuites><testsuite name="pi-builtins">' + "".join(
            f'<testcase classname="pi-builtins" name="{n}" time="0.1">'
            + ('<failure message="a probe failure"/>' if f else "<system-out>ran\n</system-out>") + "</testcase>"
            for n, f in cases) + "</testsuite></testsuites>")

    def wrapper_unit(passes, folded=False, stale_copy=False, keep=None, filt="all()", gvisor=False, keep_from=0):
        """(the unit's result, its directory, how many times nextest ran) after nextest.sh runs builtins pi-builtins
        runner, or with GVISOR after gvisor-run.sh's builtins part runs as root (outside gVisor: its scratch paths moved,
        after the functions and result directories the script makes above that part, and FOLDED the outcome of its fold
        probe). PASSES: what each nextest call does in turn, (exit, report or None: no
        report), the last again for any call after it. FOLDED: SC_FOLDED is test(folded_case), so each attempt is two
        passes and its report is the two passes' merged one. STALE_COPY: a passing report of the unit's shape already
        at the first retry's report, which the removal takes. KEEP: a report no removal takes (neither the scripts' rm
        nor python's): `producer`, a passing one at a producer's path from the start and 600 s old; `producer-new`,
        a passing one written at a producer's path by the run's first call and an hour ahead of the clock; `copy`, a
        passing one of the unit's shape at the first retry's report; `copy-z`, one there that passes a_test and fails
        pi-builtins::z_stale; `run`, one that fails pi-builtins::z_stale at the
        run's report; `run-a`, one that fails a_test there; `pass2`, one that fails z_stale at the run's second pass's
        copy; `producer-pass2`, the report the run's first call writes at nextest's path (none there before it).
        `run-taken`, `run-a-taken`, `pass2-taken`: that report there, which the removal takes. KEEP_FROM: the scripts'
        rm takes KEEP's report until nextest has run that many times, and none after."""
        w = tempfile.mkdtemp(prefix="wrapper-", dir=d)
        tool = os.path.join(w, "tool", ".github", "sami-checks")
        logs = os.path.join(w, "sc", "res", "logs")
        producers = [os.path.join(w, "tree", "target", "nextest", "default", "junit.xml"),
                     os.path.join(w, "target", "nextest", "default", "junit.xml")]
        key = "gv-builtins-root" if gvisor else "builtins-pi-builtins-runner"
        run_report, copy1 = os.path.join(logs, f"{key}.junit.xml"), os.path.join(logs, f"{key}.retry1.xml")
        bin_dir = os.path.join(w, "bin")
        for p in (bin_dir, logs, *(os.path.dirname(p) for p in producers),
                  os.path.join(w, "scratch", "normal"), os.path.join(w, "scratch", "fold")):
            os.makedirs(p, exist_ok=True)
        # The tool's directory where CI has it twice: the dispatch branch's checkout and the tested tree's (either may
        # hold the lists nextest.sh and sc.py read). The known-failure list is this row's, in both.
        for p in (tool, os.path.join(w, "tree", ".github", "sami-checks")):
            shutil.copytree(os.path.dirname(os.path.abspath(__file__)), p, ignore=shutil.ignore_patterns("__pycache__"))
            # .github/sami beside it, as the workflow checks it out: sc.py loads the outcome table
            # (nextest_outcomes.py) from there when it starts.
            shutil.copytree(os.path.dirname(OUTCOMES_AT), os.path.join(os.path.dirname(p), "sami"),
                            ignore=shutil.ignore_patterns("__pycache__"))
            open(os.path.join(p, "known-failures.txt"), "w").write(
                f"builtins\trunner\tpi-builtins\t{a_test}\tflaky: a probe\ngv-builtins-root\troot\tpi-builtins\t{a_test}\tflaky: a probe\n")
        import time
        old = time.time() - 600
        seeds = {}
        if stale_copy or keep == "copy":
            seeds[copy1] = xml(("a_test", False), ("folded_case", False)) if folded else a_report(False)
        if keep == "copy-z":
            seeds[copy1] = xml(("a_test", False), ("z_stale", True))
        if keep == "producer":
            seeds[producers[1]] = a_report(False)
        if keep in ("run", "run-taken"):
            seeds[run_report] = xml(("z_stale", True))
        if keep in ("run-a", "run-a-taken"):
            seeds[run_report] = xml(("a_test", True))
        pass2 = os.path.join(logs, f"{key}.junit.pass2.xml")
        if keep in ("pass2", "pass2-taken"):
            seeds[pass2] = xml(("z_stale", True))
        for p, text in seeds.items():
            open(p, "w").write(text)
            os.utime(p, (old, old))
        counter = os.path.join(w, "attempts")
        fake = os.path.join(bin_dir, "cargo-nextest")
        open(fake, "w").write(
            f"#!{sys.executable} -I\nimport os, sys, time\nn = int(open({counter!r}).read()) + 1 if os.path.exists({counter!r}) else 1\n"
            f"open({counter!r}, 'w').write(str(n))\npasses = {passes!r}\ncode, report = passes[min(n, len(passes)) - 1]\n"
            f"if report is not None:\n    open({producers[0]!r}, 'w').write(report)\n"
            f"if n == 1 and {keep == 'producer-new'!r}:\n    open({producers[1]!r}, 'w').write({a_report(False)!r})\n"
            f"    t = time.time() + 3600\n    os.utime({producers[1]!r}, (t, t))\n"
            f"if code == 94:\n    print({diag!r}, end='')\nif code == 4:\n    print('error: no tests to run')\nsys.exit(code)\n")
        left = {"producer": producers[1], "producer-new": producers[1], "copy": copy1, "copy-z": copy1, "run": run_report,
                "run-a": run_report, "pass2": pass2, "producer-pass2": producers[0]}.get(keep, "")
        stubs = {fake}
        if gvisor:
            # gvisor-run.sh removes with rm, as root in its sandbox.
            stubs.add(os.path.join(bin_dir, "rm"))
            open(os.path.join(bin_dir, "rm"), "w").write(
                f"#!/bin/sh\nn=0\n[ -f '{counter}' ] && read -r n < '{counter}'\nfor f in \"$@\"; do\n\tcase $f in -f | --) ;; "
                f"\"{left}\") [ \"$n\" -ge {keep_from} ] || {shutil.which('rm')} -f -- \"$f\" ;; *) {shutil.which('rm')} -f -- \"$f\" ;; "
                "esac\ndone\n")
        else:
            stubs.add(os.path.join(bin_dir, "sudo"))
            open(os.path.join(bin_dir, "sudo"), "w").write(
                f"#!/bin/sh\nif [ \"$1\" = rm ]; then\n\tshift\n\tn=0\n\t[ -f '{counter}' ] && read -r n < '{counter}'\n"
                "\tfor f in \"$@\"; do\n"
                f"\t\t[ \"$f\" = -f ] || {{ [ \"$f\" = \"{left}\" ] && [ \"$n\" -ge {keep_from} ]; }} || rm -f -- \"$f\"\n"
                "\tdone\n\texit 0\nfi\nexec \"$@\"\n")
        for p in stubs:
            os.chmod(p, 0o755)
        env = dict(os.environ, PATH=bin_dir + os.pathsep + os.environ["PATH"], SC=os.path.join(w, "sc"),
                   SC_TREE=os.path.join(w, "tree"), CARGO_TARGET_DIR=os.path.join(w, "target"), SC_TEST_PATH=os.environ["PATH"],
                   SC_STICKY_FIFO=os.path.join(w, "fifo"), GITHUB_WORKSPACE=w, SC_FOLDED="test(folded_case)" if folded else "", HOME=w)
        if left:
            # Nor does python's removal take it (sc.py junit-merge removes the merged report before it writes).
            py = os.path.join(w, "py")
            os.makedirs(py)
            open(os.path.join(py, "sitecustomize.py"), "w").write(
                f"import os\nkeep = {os.path.realpath(left)!r}\n\n\ndef refuse(f):\n    def g(p, *a, **k):\n"
                "        if os.path.realpath(os.fspath(p)) == keep:\n"
                "            raise PermissionError(1, 'the selftest refuses this removal', p)\n"
                "        return f(p, *a, **k)\n    return g\n\n\nos.remove, os.unlink = refuse(os.remove), refuse(os.unlink)\n")
            env["PYTHONPATH"] = py
        if gvisor:
            above, body = open(os.path.join(tool, "gvisor-run.sh"), encoding="utf-8").read().split("cfg=/scratch/nextest-tool.toml", 1)
            # What the script makes above that part for every part, as the real run has it: each function it defines
            # (the builtins part may call one) and each directory of the results it makes.
            made = "".join(m[0] for m in re.finditer(r'^(?:[A-Za-z_]\w*\(\) \{\n.*?^\}\n|mkdir -p "\$res/[^\n]*\n)', above,
                                                     re.M | re.S))
            prefix, rest = body.split("folds=no\n", 1)
            body = ("cfg=/scratch/nextest-tool.toml" + prefix + f"folds={'yes' if folded else 'no'}\n# unit JUNIT:"
                    + rest.split("# unit JUNIT:", 1)[1]).replace("/scratch/", os.path.join(w, "scratch") + "/")
            script = os.path.join(w, "gvisor-builtins.sh")
            open(script, "w").write(
                f"set -uo pipefail\nwho=root\nres='{w}/sc/res'\ntool='{tool}'\nknown='{w}/tree/.github/sami-checks/known-failures.txt'\n"
                f"mkdir -p \"$res/logs\"\nas=()\nenvv=(PATH=\"$SC_TEST_PATH\")\ntmp='{w}/scratch/normal'\nfold='{w}/scratch/fold'\n"
                + made + body)
            env["SC_TEST_PATH"] = env["PATH"]
            cmd, out = ["bash", script], os.path.join(w, "sc", "res", "gv-builtins.json")
        else:
            cmd = ["bash", os.path.join(tool, "nextest.sh"), "builtins", "pi-builtins", "runner", filt]
            out = os.path.join(w, "sc", "res", "builtins-pi-builtins-runner.json")
        p = subprocess.run(cmd, cwd=w, env=env, capture_output=True, text=True, timeout=600)
        calls = int(open(counter).read()) if os.path.exists(counter) else 0
        try:
            return json.load(open(out)), w, calls
        except (OSError, ValueError) as e:
            return {"status": f"no result: {e}; {os.path.basename(cmd[1])} exit {p.returncode}: {(p.stdout + p.stderr)[-600:]}"}, w, calls

    import concurrent.futures
    fail_a, pass_a = (100, a_report(True)), (0, a_report(False))
    fold_empty, fold_pass = (4, xml()), (0, xml(("folded_case", False)))
    with_b = (100, xml(("a_test", True), ("b_test", False)))
    copy_left, producer_left = "a passing report the removal leaves at the first retry's copy", \
        "a passing report the removal leaves at a producer's path, written during the run, an hour ahead of the clock"
    folded_4, folded_101 = "folded: each retry's second pass ran no test (exit 4)", \
        "folded: each retry's first pass ended 101 and its second ran no test (exit 4)"
    # A report no removal takes is no evidence of this attempt, in both scripts: the merged report of a folded attempt
    # is removed and checked before its passes run, as each pass's own copy is (a passing merged report left at a
    # retry's report was read as that retry's pass), and a run read from a report that is not from this attempt
    # names no test and no failure (a failure the left report lists was the unit's failure though nextest never ran).
    retry_fails = [fail_a, fold_pass, fail_a, fold_pass]
    merged_left = "folded: a passing report of the unit's shape at the first retry's report, which no removal takes"
    merged_taken = "folded: that report at the first retry's report, which the removal takes (control)"
    run_merged_left = "folded: a report that fails z_stale at the run's report, which no removal takes"
    run_left = "a report that fails z_stale at the run's report, which no removal takes"
    run_taken = "that report at the run's report, which the removal takes (control)"
    stale_cases = {
        merged_left: (retry_fails, True, False, "copy"),
        merged_taken: (retry_fails, True, True, None),
        run_merged_left: ([pass_a, fold_pass], True, False, "run"),
        run_left: ([pass_a], False, False, "run"),
        run_taken: ([pass_a], False, False, "run-taken"),
    }
    # Each attempt's failures come only from its own record, in both scripts. A folded attempt's per-pass copies are
    # removed and checked with its merged report before pass 1 runs, so a copy no removal takes stops the attempt before
    # nextest runs (a copy that failed z_stale at pass 2's path was merged with pass 1's report and read as the unit's
    # failure). A pass 2 that cannot remove the report pass 1 left at nextest's path does not run, and pass 1's report,
    # the attempt's own, alone is merged: its failure stays, by name (it was dropped, the note saying nextest did not
    # run). That path outranks a pass 1 that ran no test (exit 4), so the note names it. And a run read from a report
    # that is not from this attempt chooses no retry and counts as none (gvisor-run.sh chose retries from it).
    kept2 = "folded: pass 1 ran no test (exit 4), and a report that fails z_stale at pass 2's copy, which no removal takes"
    kept2_taken = "folded: pass 1 ran no test (exit 4), and that report at pass 2's copy, which the removal takes (control)"
    kept2_real = "folded: pass 1 fails a_test, and a report that fails z_stale at pass 2's copy, which no removal takes"
    kept2_real_taken = "folded: pass 1 fails a_test, and that report at pass 2's copy, which the removal takes (control)"
    kept_prod = "folded: pass 1 would fail a_test, and a passing report at a producer's path from the start, which no removal takes"
    p1_left = "folded: pass 1 fails a_test, and pass 2 cannot remove the report pass 1 left at nextest's path"
    p1_taken = "folded: pass 1 fails a_test, and pass 2 removes the report pass 1 left at nextest's path (control)"
    p1_empty_left = "folded: pass 1 ran no test (exit 4), and pass 2 cannot remove the report pass 1 left at nextest's path"
    p1_empty_taken = "folded: pass 1 ran no test (exit 4), and pass 2 removes the report pass 1 left there (control)"
    run_a_left = "a report that fails a_test (listed flaky) at the run's report, which no removal takes"
    run_a_taken = "a report that fails a_test (listed flaky) at the run's report, which the removal takes (control)"
    own_cases = {
        kept2: ([fold_empty, fold_pass], True, False, "pass2"),
        kept2_taken: ([fold_empty, fold_pass], True, False, "pass2-taken"),
        kept2_real: ([fail_a, fold_pass], True, False, "pass2"),
        kept2_real_taken: ([fail_a, fold_pass] * 3, True, False, "pass2-taken"),
        kept_prod: ([fail_a, fold_pass], True, False, "producer"),
        p1_left: ([fail_a, fold_pass], True, False, "producer-pass2"),
        p1_taken: ([fail_a, fold_pass] * 3, True, False, None),
        p1_empty_left: ([fold_empty, fold_pass], True, False, "producer-pass2"),
        p1_empty_taken: ([fold_empty, fold_pass], True, False, None),
        run_a_left: ([pass_a], False, False, "run-a"),
        run_a_taken: ([pass_a], False, False, "run-a-taken"),
    }
    # Every test a retry's record shows failed is named, in both scripts and through the summary (record_retry's
    # also_failed and retry_only). A complete folded retry that passed a_test in its first pass and failed
    # folded_case (which the run passed) in its second read KNOWN, exit 0, and named no failure: the retry's record
    # was read for a_test alone. So did a retry whose first pass failed c_test, a test the run did not fail. With
    # that retry's second pass blocked (the report its first pass left at nextest's path stays once nextest has run
    # 3 times), the attempt's own report is still read for its failures: the unit is UNKNOWN and the summary's first
    # line names c_test, as it names a_test. A retry that did not run is never read: a report it did not write, left
    # at its copy where no removal takes it, fails z_stale, and z_stale is no failure of the unit. Control: the
    # complete retry that passed both its passes reads KNOWN.
    fold_fail, c_first = (100, xml(("folded_case", True))), (100, xml(("a_test", False), ("c_test", True)))
    later_fail = "folded: a retry passes a_test in its first pass, and fails folded_case, which the run passed, in its second"
    later_pass = "folded: a retry passes both its passes (control)"
    first_c = "folded: a retry passes a_test and fails c_test, which the run did not fail, in its first pass"
    first_c_held = ("folded: a retry passes a_test and fails c_test in its first pass, and its second pass cannot remove "
                    "the report the first left at nextest's path")
    stale_z = ("folded: a report that fails z_stale at the first retry's report, which no removal takes, and a second "
               "retry that passes")
    retry_cases = {
        later_fail: dict(passes=[fail_a, fold_pass, pass_a, fold_fail], folded=True),
        later_pass: dict(passes=[fail_a, fold_pass, pass_a, fold_pass], folded=True),
        first_c: dict(passes=[fail_a, fold_pass, c_first, fold_pass], folded=True),
        first_c_held: dict(passes=[fail_a, fold_pass, c_first, fold_pass], folded=True, keep="producer-pass2", keep_from=3),
        stale_z: dict(passes=[fail_a, fold_pass, pass_a, fold_pass], folded=True, keep="copy-z"),
    }
    wrapper_cases = {
        "a retry that ran nothing, a passing report left at its copy": ([fail_a, (94, None)], False, True, None),
        "a retry that ran nothing, no report left (control)": ([fail_a, (94, None)], False, False, None),
        "a retry that failed with no report, a passing report left at its copy": ([fail_a, (100, None)], False, True, None),
        "a passing report the removal leaves at a producer's path, there from the start, 600 s old": ([fail_a, (100, None)], False, False, "producer"),
        producer_left: ([fail_a, (100, None)], False, False, "producer-new"),
        copy_left: ([fail_a, (100, None)], False, False, "copy"),
        "a retry that passed with its own report (control)": ([fail_a, pass_a], False, False, None),
        folded_4: ([fail_a, fold_empty, pass_a, fold_empty, pass_a, fold_empty], True, False, None),
        folded_101: ([fail_a, fold_empty, (101, a_report(False)), fold_empty, (101, a_report(False)), fold_empty], True, False, None),
        "folded: the run's second pass ran no test, and each retry passed a_test alone of the run's tests":
            ([with_b, fold_empty, pass_a, fold_pass, pass_a, fold_pass], True, False, None),
        "folded: a retry that passed with its own reports (control)": ([fail_a, fold_pass, pass_a, fold_pass], True, False, None),
        "folded: the run ran a_test and b_test, each retry's second pass ran no test":
            ([with_b, fold_pass, pass_a, fold_empty, pass_a, fold_empty], True, False, None),
        "folded: the run passed, and its second pass ran no test": ([pass_a, fold_empty], True, False, None),
        "folded: the run passed (control)": ([pass_a, fold_pass], True, False, None),
        **stale_cases,
        **own_cases,
    }
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        wrapped = dict(zip(wrapper_cases, pool.map(lambda c: wrapper_unit(*c), wrapper_cases.values())))
        gv_wrapped = dict(zip(stale_cases, pool.map(lambda c: wrapper_unit(*c, gvisor=True), stale_cases.values())))
        gv_own = dict(zip(own_cases, pool.map(lambda c: wrapper_unit(*c, gvisor=True), own_cases.values())))
        rt_nx = dict(zip(retry_cases, pool.map(lambda c: wrapper_unit(**c), retry_cases.values())))
        rt_gv = dict(zip(retry_cases, pool.map(lambda c: wrapper_unit(**c, gvisor=True), retry_cases.values())))
        ran94, ran94_dir, _ = pool.submit(wrapper_unit, [(94, None)], filt="package(omp-builtins)").result()
    seen, heads, scans, outs = {}, {}, {}, {}
    exc = os.path.join(d, "no-exceptions.txt")
    open(exc, "w").close()
    for what, (r, w, calls) in [*wrapped.items(), ("the run exited 94", (ran94, ran94_dir, 1))]:
        scans[what] = cmd_skip_lines(os.path.join(w, "sc", "res"), exc)["status"]
        if "row" not in r:
            seen[what] = (r.get("status"), [], None, None, calls)
            continue
        json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
        json.dump(result("builtins", "pi-builtins", "root", "PASS", 0, 1, passed=1, tests=[(a_test, 0.1)]),
                  open(os.path.join(res, "b-root.json"), "w"))
        open(known_file, "w").write(zle_k + f"builtins\trunner\tpi-builtins\t{a_test}\tflaky: a probe\n")
        rc, out = summary()
        heads[what], outs[what] = next((ln for ln in out.splitlines() if ln.startswith("**Exit ")), None), out
        seen[what] = (r.get("status"), [t["outcome"] for t in r.get("retries", {}).get(a_test, [])],
                      next((v for v in ("PASS", "KNOWN", "FAIL", "UNKNOWN") if f"| pi-builtins, nextest default profile | **{v}** |" in out), None),
                      rc, calls)
    unread2 = ("UNKNOWN", ["unread", "unread"], "UNKNOWN", 2)
    check("nextest.sh: a retry is read only from its own report; an attempt that ran nothing or did not run leaves the unit "
          "UNKNOWN, its report unread (status, retries of a_test, the row, the summary's exit, nextest calls)",
          {k: v for k, v in seen.items() if k != "the run exited 94" and k not in stale_cases and k not in own_cases}, {
              "a retry that ran nothing, a passing report left at its copy": (*unread2, 3),
              "a retry that ran nothing, no report left (control)": (*unread2, 3),
              "a retry that failed with no report, a passing report left at its copy": ("FAIL", ["fail", "fail"], "FAIL", 1, 3),
              "a passing report the removal leaves at a producer's path, there from the start, 600 s old": ("UNKNOWN", [], "UNKNOWN", 2, 0),
              producer_left: (*unread2, 1),
              copy_left: ("UNKNOWN", ["unread", "fail"], "UNKNOWN", 2, 2),
              "a retry that passed with its own report (control)": ("FAIL", ["pass"], "KNOWN", 0, 2),
              folded_4: (*unread2, 6),
              folded_101: (*unread2, 6),
              "folded: the run's second pass ran no test, and each retry passed a_test alone of the run's tests":
                  ("UNKNOWN", ["partial", "partial"], "UNKNOWN", 2, 6),
              "folded: a retry that passed with its own reports (control)": ("FAIL", ["pass"], "KNOWN", 0, 4),
              "folded: the run ran a_test and b_test, each retry's second pass ran no test": (*unread2, 6),
              "folded: the run passed, and its second pass ran no test": ("UNKNOWN", [], "UNKNOWN", 2, 2),
              "folded: the run passed (control)": ("PASS", [], "PASS", 0, 2)})

    def gv_seen(what):
        r, _, calls = gv_wrapped[what]
        return r.get("status"), [t["outcome"] for t in r.get("retries", {}).get(a_test, [])], calls

    check("nextest.sh and gvisor-run.sh: the merged report of a folded attempt is removed and must be gone before its "
          "passes run, so one no removal takes is not read as the attempt's (nextest.sh: status, retries of a_test, the "
          "row, the summary's exit, nextest calls; gvisor-run.sh: status, retries of a_test, nextest calls)",
          ({k: seen[k] for k in (merged_left, merged_taken, run_merged_left)},
           {k: gv_seen(k) for k in (merged_left, merged_taken, run_merged_left)}),
          ({merged_left: ("UNKNOWN", ["unread", "fail"], "UNKNOWN", 2, 4),
            merged_taken: ("FAIL", ["fail", "fail"], "FAIL", 1, 6),
            run_merged_left: ("UNKNOWN", [], "UNKNOWN", 2, 0)},
           {merged_left: ("UNKNOWN", ["unread", "fail"], 4),
            merged_taken: ("FAIL", ["fail", "fail"], 6),
            run_merged_left: ("UNKNOWN", [], 0)}))

    def stale_seen(r, calls, out=None):
        return (r.get("status"), r.get("failures"), r.get("failed"), calls,
                "a report not from this attempt names no test" in r.get("note", ""),
                None if out is None else "FAILED `pi-builtins::z_stale`" in out)

    check("nextest.sh and gvisor-run.sh: a run read from a report that is not from this attempt names no test and no "
          "failure (status, failures, their count, nextest calls, the note says so, the summary lists z_stale)",
          {**{f"nextest.sh: {k}": stale_seen(wrapped[k][0], wrapped[k][2], outs.get(k)) for k in (run_left, run_taken)},
           **{f"gvisor-run.sh: {k}": stale_seen(gv_wrapped[k][0], gv_wrapped[k][2]) for k in (run_left, run_taken)}},
          {f"nextest.sh: {run_left}": ("UNKNOWN", [], 0, 0, True, False),
           f"nextest.sh: {run_taken}": ("PASS", [], 0, 1, False, False),
           f"gvisor-run.sh: {run_left}": ("UNKNOWN", [], 0, 0, True, None),
           f"gvisor-run.sh: {run_taken}": ("PASS", [], 0, 1, False, None)})

    def own_rows(cases, seen_of):
        """SEEN_OF(result, nextest calls, the summary or None) of each of CASES in nextest.sh (with its summary) and in
        gvisor-run.sh (no summary)."""
        return {**{f"nextest.sh: {k}": seen_of(wrapped[k][0], wrapped[k][2], outs.get(k)) for k in cases},
                **{f"gvisor-run.sh: {k}": seen_of(gv_own[k][0], gv_own[k][2], None) for k in cases}}

    def both_want(want, summary=True):
        """WANT of each case in both scripts; with SUMMARY its last item is the summary's, None in gvisor-run.sh."""
        return {**{f"nextest.sh: {k}": v for k, v in want.items()},
                **{f"gvisor-run.sh: {k}": (*v[:-1], None) if summary else v for k, v in want.items()}}

    def kept_seen(r, calls, out):
        note = r.get("note", "")
        named = ("pass 2's copy" if ".junit.pass2.xml`" in note else
                 "a producer's path" if os.path.join("nextest", "default", "junit.xml`") in note else None)
        return (r.get("status"), r.get("failures"), calls, "so nextest did not run" in note, named,
                None if out is None else "FAILED `pi-builtins::z_stale`" in out)

    check("nextest.sh and gvisor-run.sh: a folded attempt's per-pass copies are removed and checked with its merged report "
          "before pass 1 runs, so a copy no removal takes stops the attempt before nextest runs and is not read, and a pass "
          "1 that did not run stops it too (status, failures, nextest calls, the note says nextest did not run, the path it "
          "names, the summary lists z_stale)",
          own_rows((kept2, kept2_taken, kept2_real, kept2_real_taken, kept_prod), kept_seen),
          both_want({kept2: ("UNKNOWN", [], 0, True, "pass 2's copy", False), kept2_taken: ("UNKNOWN", [], 2, False, None, False),
                     kept2_real: ("UNKNOWN", [], 0, True, "pass 2's copy", False),
                     kept2_real_taken: ("FAIL", [a_test], 6, False, None, False),
                     kept_prod: ("UNKNOWN", [], 0, True, "a producer's path", False)}))
    producer0 = os.path.join("tree", "target", "nextest", "default", "junit.xml") + "`"

    def later_seen(r, calls, out):
        note = r.get("note", "")
        return (r.get("status"), r.get("failures"), [t["outcome"] for t in r.get("retries", {}).get(a_test, [])], calls,
                "a later pass of this attempt did not run" in note and producer0 in note,
                None if out is None else f"FAILED `{a_test}`" in out)

    check("nextest.sh and gvisor-run.sh: a pass 2 that cannot remove the report pass 1 left at nextest's path does not "
          "run, and pass 1's report, the attempt's own, alone is merged: its failure stays, by name (status, failures, "
          "retries of a_test, nextest calls, the note says a later pass did not run and names that path, the summary "
          "lists a_test as FAILED)",
          own_rows((p1_left, p1_taken), later_seen),
          both_want({p1_left: ("UNKNOWN", [a_test], ["unread", "unread"], 1, True, True),
                     p1_taken: ("FAIL", [a_test], ["fail", "fail"], 6, False, True)}))
    check("nextest.sh and gvisor-run.sh: a path that pass 2 cannot clear outranks a pass 1 that ran no test (exit 4), so "
          "the note names that path (status, failures, nextest calls, the note names nextest's path)",
          own_rows((p1_empty_left, p1_empty_taken),
                   lambda r, calls, out: (r.get("status"), r.get("failures"), calls, producer0 in r.get("note", ""))),
          both_want({p1_empty_left: ("UNKNOWN", [], 1, True), p1_empty_taken: ("UNKNOWN", [], 2, False)}, summary=False))
    check("nextest.sh and gvisor-run.sh: a run read from a report that is not from this attempt chooses no retry and "
          "counts as none (status, failures, every retry record, nextest calls)",
          own_rows((run_a_left, run_a_taken), lambda r, calls, out: (
              r.get("status"), r.get("failures"), {n: [t["outcome"] for t in ts] for n, ts in r.get("retries", {}).items()},
              calls)),
          both_want({run_a_left: ("UNKNOWN", [], {}, 0), run_a_taken: ("PASS", [], {}, 1)}, summary=False))
    check("nextest.sh and gvisor-run.sh: a retry that did not run keeps the run's own failures (the unit's failures)",
          (wrapped[merged_left][0].get("failures"), gv_wrapped[merged_left][0].get("failures")), ([a_test], [a_test]))
    m = re.search(r"retry 1: nextest exit 4 [^;]*(?:; [^;]*)*?; its report lists (\d+) test",
                  wrapped["folded: the run ran a_test and b_test, each retry's second pass ran no test"][0].get("note", ""))
    nc = wrapped["a passing report the removal leaves at a producer's path, there from the start, 600 s old"][0].get("note", "")
    check("nextest.sh: each note names what the attempt's own report and log hold (a retry's report count, the filterset "
          "of a run that exited 94, the report path that was not cleared)",
          (m and m.group(1), ran94.get("status"), ran94.get("note", "").startswith("nextest exit 94 (INVALID_FILTERSET): "),
           "`omp-builtins`" in ran94.get("note", ""),
           nc.startswith("a report path was still there after its removal, so nextest did not run") and
           nc.endswith(os.path.join("target", "nextest", "default", "junit.xml") + "`")),
          ("1", "UNKNOWN", True, True, True))
    check("skip-lines reads no report of an attempt that ran nothing",
          {k: scans[k] for k in ("folded: the run passed, and its second pass ran no test", "folded: the run passed (control)")},
          {"folded: the run passed, and its second pass ran no test": "UNKNOWN", "folded: the run passed (control)": "PASS"})
    check("the summary's first line names the failures of a unit that could not be read, and says no fault only without any",
          {k: heads.get(k) for k in ("a retry that ran nothing, no report left (control)", "the run exited 94")},
          {"a retry that ran nothing, no report left (control)":
               "**Exit 2 (UNKNOWN)**: these rows could not be read and read UNKNOWN: pi-builtins, nextest default profile "
               "(`builtins`). They list 1 failure(s) beside what could not be read, each named in the list below with its "
               "reading: a fault may be among them. This run did not look at everything it was to check; each reason is in "
               "the list below. 2 is not the failure code.",
           "the run exited 94": "**Exit 2 (UNKNOWN)**: it found no fault, but these rows could not be read and read UNKNOWN: "
               "pi-builtins, nextest default profile (`builtins`). This run did not look at everything it was to check; each "
               "reason is in the list below. 2 is not the failure code."})
    c_test, fc, z_stale = "pi-builtins::c_test", "pi-builtins::folded_case", "pi-builtins::z_stale"

    def retry_seen(r, calls, gvisor):
        """(status, failures, retry_only's tests, retries of a_test, nextest calls, the row, the summary's exit, which of
        folded_case, c_test and z_stale the summary names: on a NEW line that says which retry it failed in, or in its
        first line). The other units of the builtins rows pass."""
        if "row" not in r:
            return r.get("status"), calls
        other = {"b-runner.json": result("builtins", "pi-builtins", "runner", "PASS", 0, 1, passed=1, tests=[(a_test, 0.1)]),
                 "b-root.json": result("builtins", "pi-builtins", "root", "PASS", 0, 1, passed=1, tests=[(a_test, 0.1)]),
                 "gvb-root.json": result("gv-builtins-root", "pi-builtins", "root", "PASS", 0, 1, passed=1, tests=[("a", 1.0)])}
        other["gvb-root.json" if gvisor else "b-runner.json"] = r
        for f, x in other.items():
            json.dump(x, open(os.path.join(res, f), "w"))
        open(known_file, "w").write(zle_k + (f"gv-builtins-root\troot\tpi-builtins\t{a_test}\tflaky: a probe\n" if gvisor
                                             else f"builtins\trunner\tpi-builtins\t{a_test}\tflaky: a probe\n"))
        rc, out = summary()
        first = next((ln for ln in out.splitlines() if ln.startswith("**Exit ")), "")
        title = "pi-builtins, nextest default profile" + (", gVisor (root)" if gvisor else "")
        return (r.get("status"), r.get("failures"), sorted(r.get("retry_only", {})),
                [t["outcome"] for t in r.get("retries", {}).get(a_test, [])], calls,
                next((v for v in ("PASS", "KNOWN", "FAIL", "UNKNOWN") if f"| {title} | **{v}** |" in out), None), rc,
                [n for n in (fc, c_test, z_stale)
                 if f"FAILED `{n}`: **NEW** (it did not fail in the first attempt, and failed in retry 1 of `{a_test}`" in out
                 or f"`{n}` (pi-builtins, {r['who']})" in first])

    retry_want = {
        later_fail: ("FAIL", [a_test, fc], [fc], ["pass"], 4, "FAIL", 1, [fc]),
        later_pass: ("FAIL", [a_test], [], ["pass"], 4, "KNOWN", 0, []),
        first_c: ("FAIL", [a_test, c_test], [c_test], ["pass"], 4, "FAIL", 1, [c_test]),
        first_c_held: ("UNKNOWN", [a_test, c_test], [c_test], ["unread", "unread"], 3, "UNKNOWN", 2, [c_test]),
        stale_z: ("UNKNOWN", [a_test], [], ["unread", "pass"], 4, "UNKNOWN", 2, []),
    }
    check("nextest.sh and gvisor-run.sh: every test a retry's own record shows failed is named, through the summary, and no "
          "record a retry did not write is read (status, failures, retry_only, retries of a_test, nextest calls, the row, "
          "the summary's exit, the retry's failures the summary names)",
          {**{f"nextest.sh: {k}": retry_seen(rt_nx[k][0], rt_nx[k][2], False) for k in retry_cases},
           **{f"gvisor-run.sh: {k}": retry_seen(rt_gv[k][0], rt_gv[k][2], True) for k in retry_cases}},
          {**{f"nextest.sh: {k}": v for k, v in retry_want.items()}, **{f"gvisor-run.sh: {k}": v for k, v in retry_want.items()}})
    # The retry reader reads the result's lists before it opens a report (record_retry), and a value in a report that it
    # cannot read ends no read. A retry's report in `unread_reports` is no reading of the retry (`unread`, 0 tests): it
    # is opened only for the failures it lists, as that attempt's own; one in `stale_reports` too is never opened. A case
    # `time` that is no number made `sc.py retried` exit 1 before it recorded the retry, listed or not; the retry is
    # `unread` now, its entry naming the report, and the unit UNKNOWN. A retry's other failures are read from a libtest
    # log too. Control: a listed report that is not there.
    rr = tempfile.mkdtemp(prefix="retried-", dir=d)
    own_c = xml(("a_test", False), ("c_test", True))
    bogus = own_c.replace('time="0.1"', 'time="bogus"')
    libtest_c = "".join(json.dumps(ev) + "\n" for ev in (
        {"type": "suite", "event": "started", "test_count": 2}, {"type": "test", "event": "ok", "name": a_test, "stdout": "ran\n"},
        {"type": "test", "event": "failed", "name": c_test, "stdout": ""},
        {"type": "suite", "event": "failed", "passed": 1, "failed": 1, "ignored": 0, "measured": 0, "filtered_out": 0}))

    def retried_seen(text, lists=(), name="r.retry1.xml"):
        """(outcome, tests counted, the unit's status, the entry's `unread` names the report, retry_only's tests, the
        unit's failures) after record_retry reads TEXT at NAME (none: no report there) named in the result's LISTS, or
        the exception it raised."""
        w = tempfile.mkdtemp(dir=rr)
        rp, rep = os.path.join(w, "r.json"), os.path.join(w, name)
        if text is not None:
            open(rep, "w").write(text)
        r = result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, passed=1, failed=1, failures=[a_test],
                   tests=[("pi-builtins::b_test", 0.1)])
        r.update({k: [name] for k in lists})
        json.dump(r, open(rp, "w"))
        try:
            got = record_retry(rp, a_test, rep, "a probe", "own-process")
        except Exception as e:
            return f"raised {type(e).__name__}"
        r = json.load(open(rp))
        e = r["retries"][a_test][-1]
        return (got, e["ran"], r["status"], f"its report {name} could not be read" in e.get("unread", ""),
                sorted(r.get("retry_only", {})), r["failures"])

    check("retried reads the result's lists before it opens a report, and a value it cannot read ends no read (outcome, "
          "tests counted, status, the entry names the report, retry_only, failures)", {
              "listed, a case time that is no number": retried_seen(bogus, ("unread_reports",)),
              "not listed, a case time that is no number": retried_seen(bogus),
              "listed, the attempt's own report: its failures are read": retried_seen(own_c, ("unread_reports",)),
              "listed and stale, no report of the attempt's: never opened": retried_seen(own_c, ("unread_reports", "stale_reports")),
              "listed, no report there (control)": retried_seen(None, ("unread_reports",)),
              "not listed: its other failures are read": retried_seen(own_c),
              "not listed, a libtest log: its other failures are read": retried_seen(libtest_c, name="r.retry1.log"),
          }, {
              "listed, a case time that is no number": ("unread", 0, "UNKNOWN", True, [], [a_test]),
              "not listed, a case time that is no number": ("unread", 0, "UNKNOWN", True, [], [a_test]),
              "listed, the attempt's own report: its failures are read": ("unread", 0, "FAIL", False, [c_test], [a_test, c_test]),
              "listed and stale, no report of the attempt's: never opened": ("unread", 0, "FAIL", False, [], [a_test]),
              "listed, no report there (control)": ("unread", 0, "FAIL", False, [], [a_test]),
              "not listed: its other failures are read": ("pass", 1, "FAIL", False, [c_test], [a_test, c_test]),
              "not listed, a libtest log: its other failures are read": ("pass", 1, "FAIL", False, [c_test], [a_test, c_test]),
          })

    def skip_scan(text, listed):
        """skip-lines' status over a passing report and v.junit.xml (TEXT), which a result's unread_reports lists or not,
        and whether its note names v.junit.xml; or the exception it raised."""
        w = tempfile.mkdtemp(dir=rr)
        open(os.path.join(w, "u.junit.xml"), "w").write(xml(("a_test", False)))
        open(os.path.join(w, "v.junit.xml"), "w").write(text)
        json.dump(dict(result("builtins", "pi-builtins", "runner", "UNKNOWN", 94, 1), unread_reports=["v.junit.xml"] if listed else []),
                  open(os.path.join(w, "v.json"), "w"))
        try:
            r = cmd_skip_lines(w, exc)
        except Exception as e:
            return f"raised {type(e).__name__}"
        return r["status"], "v.junit.xml" in r.get("note", "")

    cut_c = own_c[:-30]
    check("skip-lines opens no report of unread_reports, and a value it cannot read ends no scan (status, the note names "
          "the report)", {
              "listed, cut short": skip_scan(cut_c, True),
              "listed, a case time that is no number": skip_scan(bogus, True),
              "not listed, a case time that is no number": skip_scan(bogus, False),
              "not listed, cut short (control)": skip_scan(cut_c, False),
              "listed, whole (control)": skip_scan(own_c, True),
          }, {
              "listed, cut short": ("PASS", False),
              "listed, a case time that is no number": ("PASS", False),
              "not listed, a case time that is no number": ("UNKNOWN", True),
              "not listed, cut short (control)": ("UNKNOWN", True),
              "listed, whole (control)": ("PASS", False),
          })
    bogus_p, whole_p = os.path.join(rr, "bogus.junit.xml"), os.path.join(rr, "whole.junit.xml")
    open(bogus_p, "w").write(bogus)
    open(whole_p, "w").write(xml(("a_test", False)))

    def unraised(f):
        try:
            return f()
        except Exception as e:
            return f"raised {type(e).__name__}"

    def run_read(p):
        r = parse_junit(p, "0", 1, "builtins", "pi-builtins", "runner", (0,), (100,))
        return r["status"], r["note"].startswith("the JUnit report does not parse: ")

    def count_read(p):
        return nextest_ran_nothing(result("builtins", "pi-builtins", "runner", "FAIL", 100, 1, failed=1, failures=[a_test]),
                                   None, 4, 1, (p,), rr)["status"]

    check("a case time that is no number ends neither the run's reader nor ran-nothing's count (sc.py nextest: status, its "
          "note says the report does not parse; ran-nothing: status)", {
              "sc.py nextest, that report": unraised(lambda: run_read(bogus_p)),
              "sc.py nextest, a whole report (control)": unraised(lambda: run_read(whole_p)),
              "ran-nothing, that report": unraised(lambda: count_read(bogus_p)),
              "ran-nothing, a whole report (control)": unraised(lambda: count_read(whole_p)),
          }, {
              "sc.py nextest, that report": ("UNKNOWN", True),
              "sc.py nextest, a whole report (control)": ("PASS", False),
              "ran-nothing, that report": "UNKNOWN",
              "ran-nothing, a whole report (control)": "UNKNOWN",
          })
    for f in ("b-runner.json", "b-root.json", "gvb-uid1000.json", "gvb-root.json"):
        os.remove(os.path.join(res, f))
    for f, text in kept.items():
        open(os.path.join(res, f), "w").write(text)
    # The last attempt of a flaky case is its own output: one that printed a skip marker checked
    # nothing, so it is `skip` (passed_attempt, as for record_retry) and the listed test reads NEW
    # (CiReview at 075957a9: it read KNOWN).
    flaky_skip = flaky_mod_4.replace("</testcase>", "<system-out>skipped: no zsh here\n</system-out></testcase>")
    r = nextest(cwd + flaky_skip, 0)
    check("nextest: a flaky test whose passing attempt printed a skip line", [t["outcome"] for t in r["retries"][fm4]],
          ["fail", "fail", "skip"])
    json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "w").write(zle_k + f"builtins\trunner\tpi-builtins\t{fm4}\tflaky: attempt % 4\n")
    rc, out = summary()
    check("nextest: a listed flaky test whose passing attempt skipped", (
        f"FAILED `{fm4}`: **NEW** (listed as `flaky: attempt % 4`, but no retry of its shape passed it" in out,
        "| pi-builtins, nextest default profile | **FAIL** |" in out, rc), (True, True, 1))
    # A case with nextest's retry elements and no record of them is UNKNOWN by name (the reading of the
    # elements planted broken: no outcome for any retry).
    g = globals()
    kept = g["nextest_attempts"]
    g["nextest_attempts"] = lambda flaky, rerun, out, names=(): []
    try:
        r = nextest(cwd + fail_assert + flaky_mod_4, 100)
    finally:
        g["nextest_attempts"] = kept
    check("nextest: a case with retry elements and no record", (r["status"], r["note"]),
          ("UNKNOWN", f"a flaky case has no recorded retry: {fa}, {fm4}"))
    open(known_file, "w").write("# none\n")
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    # A `*` entry names its test in any unit of its row (a coding-agent shard moves when a file is added).
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if (r["row"], r["unit"]) == ("ts-ca", "shard 3/10"):
            os.remove(os.path.join(res, f))
    json.dump(result("ts-ca", "shard 3/10", "runner", "FAIL", 1, 1, passed=1, failed=1, failures=["w"],
                     tests=[("w", 1.0), ("t", 1.0)]), open(os.path.join(res, "ca3.json"), "w"))
    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n"
                                "ts-ca\trunner\t*\tw\tno WebMCP\n")
    rc, out = summary()
    check("a * entry names its test in any shard", ("FAILED `w`: KNOWN (no WebMCP)" in out,
          "| coding-agent --isolate | **KNOWN** |" in out, rc), (True, True, 0))
    open(known_file, "a").write("ts-ca\trunner\t*\tgone\tno WebMCP\nts-ca\trunner\t*\tt\tno WebMCP\n")
    rc, out = summary()
    check("a * entry whose test passed or is in no shard is to be removed",
          ("`gone`: no longer in its row (listed for: no WebMCP)" in out, "`t`: passed (listed for: no WebMCP)" in out, rc),
          (True, True, 1))
    # `*` only on the rows whose units are shards: on the set rows a test's name is unique only in
    # its binary (CiReview at 55a3d02c).
    open(known_file, "w").write("set-runner\trunner\t*\tk\tthe host's zsh\n")
    try:
        read_known(known_file)
        refused = False
    except SystemExit:
        refused = True
    check("a * entry on a set row is refused", refused, True)
    json.dump(result("ts-ca", "shard 3/10", "runner", "PASS", 0, 1, passed=1, tests=[("t", 1.0)]),
              open(os.path.join(res, "ca3.json"), "w"))
    open(known_file, "w").write("# none\n")
    # A platform failure on the list reads KNOWN too; a timeout of the same test is another failure.
    for f in os.listdir(res):
        if json.load(open(os.path.join(res, f)))["row"] == "macos":
            os.remove(os.path.join(res, f))
    json.dump(result("macos", PLATFORM_CRATES, "runner", "FAIL", "100", 1, passed=1, failed=1,
                     failures=["pi-shell::a::y"], tests=[("pi-shell::a::y", 1.0), ("pi-shell::a::x", 1.0)]),
              open(os.path.join(res, "macos.json"), "w"))
    open(known_file, "w").write("macos\trunner\tpi-shell\tpi-shell::a::y\tmacOS's own bash\n"
                                "set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n")
    rc, out = summary()
    check("a listed platform failure is KNOWN", ("| macOS: pi-shell, platform checks | **KNOWN** |" in out, rc), (True, 0))
    json.dump(result("macos", PLATFORM_CRATES, "runner", "FAIL", "100", 1, passed=1, failed=1,
                     failures=["pi-shell::a::y (TIMEOUT)"], tests=[("pi-shell::a::x", 1.0)]),
              open(os.path.join(res, "macos.json"), "w"))
    rc, out = summary()
    check("a platform timeout of a listed failure is NEW", ("| macOS: pi-shell, platform checks | **FAIL** |" in out, rc), (True, 1))
    # A platform failure's retries are nextest's own, read from the head leg's JUnit report by the
    # shared reader: a flaky entry gives KNOWN only when a retry passed (<flakyFailure> then a pass);
    # failing every try (<rerunFailure>) reads NEW; a repeat that passed is not a retry and counts
    # for nothing; a test that passed only on its retry and has no entry reads NEW, as flaky.
    def platform_run(name, line, verdict, passed, cases, other=("PASS", "2/2", ""), shape=None, leg=True):
        """platform_results and the summary on one platform report: tests.tsv's rows for transposes
        (VERDICT, PASSED) and for other (OTHER: verdict, passed, its case in every repeat), with
        SHAPE as transposes' shape in a last `shape` column when it is given; and, with LEG, the
        leg's JUnit report, one repeat per case of CASES for transposes."""
        os.makedirs(os.path.join(d, name, "pc-report"))
        write(f"{name}/pc-report/summary.md", f"| what | commit |\n|---|---|\n| head | `{commit}` |\n")
        # The report's clippy row for the head, as pc.py writes one beside the tests' (here PASS).
        write(f"{name}/pc-report/verdicts.tsv", f"platform\ttree\tuser\tverdict\nmacos\thead\tuser\t{line}\n"
              "macos\thead\tclippy\tPASS (no clippy::disallowed_methods; linted: pi-builtins lib; pi-shell lib)\n")
        last = ("", "") if shape is None else ("\tshape", "\t")
        write(f"{name}/pc-report/tests.tsv", f"platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run{last[0]}\n"
              f"macos\thead\tuser\tpi-shell::zle_widgets_pty\ttransposes\t{verdict}\t{passed}\t0\t0\t0\t0{last[1]}{shape or ''}\n"
              f"macos\thead\tuser\tpi-shell::zle_widgets_pty\tother\t{other[0]}\t{other[1]}\t0\t0\t0\t0{last[1]}\n")
        if leg:
            os.makedirs(os.path.join(d, name, "pc-results-macos-head-user-1"))
            write(f"{name}/pc-results-macos-head-user-1/meta.env", "platform=macos\ntree=head\nwho=user\nleg=1\nrun_exit=100\nrun_seconds=60\n")
            suites = "".join(f'<testsuite name="pi-shell::zle_widgets_pty@stress-{i}">'
                             f'<testcase classname="pi-shell::zle_widgets_pty" name="transposes" time="1">{c}</testcase>'
                             f'<testcase classname="pi-shell::zle_widgets_pty" name="other" time="1">{other[2]}</testcase></testsuite>'
                             for i, c in enumerate(cases))
            write(f"{name}/pc-results-macos-head-user-1/junit.xml", f"<testsuites>{suites}</testsuites>")
        r = {x["row"]: x for x in platform_results(os.path.join(d, name), commit)}["macos"]
        json.dump(r, open(os.path.join(res, "macos.json"), "w"))
        return r, summary()

    t = "`pi-shell::zle_widgets_pty::transposes`"
    tn = "pi-shell::zle_widgets_pty::transposes"
    failed_twice = '<failure message="left 1, right 2"/><rerunFailure message="left 1, right 2"/>'
    flaky_pass = '<flakyFailure message="no end within 30s"/>'
    flaky_entry = f"macos\trunner\tpi-shell\t{tn}\tflaky: fails 1 of 2 upstream\n"
    open(known_file, "w").write(flaky_entry + "set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n")
    r, (rc, out) = platform_run("pcf1", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "0/2", [failed_twice, failed_twice])
    check("a platform test listed flaky that failed every retry is NEW",
          ([x["outcome"] for x in r["retries"].get(tn, [])], {x["scope"] for x in r["retries"].get(tn, [])},
           f"FAILED {t}: **NEW** (listed as `flaky: fails 1 of 2 upstream`, but no retry of its shape passed it: fail (in its own process again" in out,
           "| macOS: pi-shell, platform checks | **FAIL** |" in out, rc),
          (["fail", "fail"], {"own-process"}, True, True, 1))
    r, (rc, out) = platform_run("pcf2", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "1/2", [failed_twice, ""])
    check("a platform test listed flaky that passed only in another repeat is NEW",
          (f"FAILED {t}: **NEW** (listed as `flaky: fails 1 of 2 upstream`, but no retry of its shape passed it" in out, rc), (True, 1))
    r, (rc, out) = platform_run("pcf3", "FLAKY (1 passed only on a retry: x) run=3 ignored=0", "FLAKY", "1/1", [flaky_pass])
    check("a platform test listed flaky that passed on its retry is KNOWN",
          ([x["outcome"] for x in r["retries"].get(tn, [])],
           f"FAILED {t}: KNOWN (flaky: fails 1 of 2 upstream; it passed on retry 1 of 1, in its own process again: 1 of 2 tests, "
           "nextest's own retry 1 of 1; first failure: no end within 30s)" in out,
           "| macOS: pi-shell, platform checks | **KNOWN** |" in out, rc),
          (["pass"], True, True, 0))
    open(known_file, "w").write("set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n")
    r, (rc, out) = platform_run("pcf4", "FLAKY (1 passed only on a retry: x) run=3 ignored=0", "FLAKY", "1/1", [flaky_pass])
    check("a platform test that passed only on its retry, with no entry, is NEW and flaky",
          (f"FAILED {t}: **NEW** (flaky, and not on the known-failure list: it passed on retry 1 of 1" in out,
           "| macOS: pi-shell, platform checks | **FAIL** |" in out, rc),
          (True, True, 1))
    # The closed table on the platform retry path: a leg whose retry carries a type no row names
    # reads UNKNOWN, named by this reader, the test and the type, whatever the report's verdict
    # says, and the retry record keeps the type for the summary.
    unnamed_retry = '<failure message="left 1, right 2"/><rerunFailure type="test wat" message="left 1, right 2"/>'
    r, (rc, out) = platform_run("pcf-unnamed", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "0/2", [unnamed_retry])
    check("a platform leg whose retry has a type the table does not name reads UNKNOWN",
          (r["status"], [x["outcome"] for x in r["retries"].get(tn, [])],
           r["note"].startswith(f"{os.path.basename(__file__)}: a result this reader has no row for: {tn}: "
                                "nextest_outcomes.py:"), "test wat" in r["note"],
           "no row names a <rerunFailure> of type 'test wat'" in r["retries"][tn][0].get("unnamed", ""),
           "| macOS: pi-shell, platform checks | **UNKNOWN** |" in out,
           "no row names a <rerunFailure> of type 'test wat'" in r.get("unreadable", {}).get(tn, "")),
          ("UNKNOWN", ["unknown"], True, True, True, True, True))
    # A test that timed out is shown with its verdict after its name, which no entry names; that
    # suffix is for display only. What this reader read of the test is found by the test's own key,
    # so a timeout whose retry has a type no row names keeps that shape, in the result and in the
    # summary's detail, and reads NEW with it: no known-failure entry names the shown name, so no
    # retry could make it KNOWN. The same timeout with a named retry reads NEW and keeps its retry.
    # Red before: the detail read UNKNOWN (round 15; before it, the lookup used the shown name, found
    # nothing, and the detail read NEW with no shape).
    shown = f"{tn} (TIMEOUT)"
    for type_, unnamed_type in (("test wat", True), ("test failure with exit code 101", False)):
        timed = f'<failure type="test timeout" message="no end"/><rerunFailure type="{type_}" message="no end"/>'
        r, (rc, out) = platform_run(f"pcf-timeout-{unnamed_type}", "TIMEOUT (1 past the time bound: x) run=2 ignored=0",
                                    "TIMEOUT", "0/1", [timed])
        check(f"a platform timeout whose retry has {'a type no row names reads NEW, the shape named' if unnamed_type else 'a named type reads NEW'}",
              (r["failures"], "no row names a <rerunFailure> of type 'test wat'" in r.get("unreadable", {}).get(shown, ""),
               f"FAILED `{shown}`: **NEW** (no known-failure entry names it, so no retry could make it KNOWN; "
               f"{os.path.basename(__file__)}: a result this reader has no row for: {shown}: nextest_outcomes.py:" in out,
               f"FAILED `{shown}`: **NEW**" in out, rc),
              ([shown], unnamed_type, unnamed_type, True, 2 if unnamed_type else 1))
        check("  and its retry record is found by the test's own key",
              [x["outcome"] for x in r["retries"].get(shown, [])], ["unknown" if unnamed_type else "fail"])
    # Where this reader's own read of a leg contradicts the report's test list, the leg wins. A
    # report an older platform-checks wrote counts a test whose case holds a retry element alone
    # (no <failure> or <error>) as passed; this reader reads that case as a failure of a shape no
    # row names. The test is not counted as passed: it is a failure of the unit, which reads
    # UNKNOWN, with that reading as its shape, and the summary exits 2. So with a named failure the
    # list counts as passed. Red before: 2 passed, 0 failed, nothing unreadable, and a PASS row.
    # The control: the same list beside a leg in which the test passed reads PASS.
    lone = '<rerunFailure type="test failure with exit code 101" message="left 1, right 2"/>'
    for label, case, said in (("whose case holds a retry element alone", lone, "<rerunFailure> with no <failure> or <error>"),
                              ("whose case failed", failed_twice, "reads its JUnit case as failed")):
        r, (rc, out) = platform_run(f"pcf-listed-pass-{len(said)}", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                                    "PASS", "1/1", [case])
        check(f"a test the report's list counts as passed {label} reads UNKNOWN and is not counted as passed",
              (r["status"], r["passed"], r["failed"], r["failures"], said in r.get("unreadable", {}).get(tn, ""),
               "tests.tsv reads PASS" in r.get("unreadable", {}).get(tn, ""), f"FAILED {t}: UNKNOWN (" in out,
               "| macOS: pi-shell, platform checks | **UNKNOWN** |" in out, rc),
              ("UNKNOWN", 1, 1, [tn], True, True, True, True, 2))
    r, (rc, out) = platform_run("pcf-listed-pass-agreed", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0", "PASS",
                                "1/1", [""])
    check("  the control: the same list beside a leg in which the test passed reads PASS",
          (r["status"], r["passed"], r["failed"], r.get("unreadable")), ("PASS", 2, 0, {}))
    # A pass whose output says that it checked nothing (a skip marker, as parse_junit reads a passing
    # case; the platform checks keep a passing test's output with keep_success_output) is no pass:
    # where tests.tsv counts that test as passed, the leg wins as above, and the test reads UNKNOWN
    # whatever the known-failure list says (two reports of it disagree). Red before: 2 passed, 0
    # failed, PASS, exit 0. The control: a pass whose output says nothing of the kind reads PASS.
    for said_out, want in (("UNKNOWN: fixture prerequisite absent", ("UNKNOWN", 1, 1, [tn], True, True, True, 2)),
                           ("ran to its end", ("PASS", 2, 0, [], False, False, False, 0))):
        r, (rc, out) = platform_run(f"pcf-listed-pass-said-{len(said_out)}", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                                    "PASS", "1/1", [f"<system-out>{said_out}\n</system-out>"])
        check("a test the report's list counts as passed whose pass said it checked nothing reads UNKNOWN" if want[0] == "UNKNOWN"
              else "  the control: a pass that said nothing of the kind reads PASS",
              (r["status"], r["passed"], r["failed"], r["failures"], SAID_NO_CHECK in r.get("unreadable", {}).get(tn, ""),
               "tests.tsv reads PASS" in r.get("unreadable", {}).get(tn, ""), f"FAILED {t}: UNKNOWN (" in out, rc), want)
    # A platform failure this reader can read outranks a test of a type no row names: the unit fails
    # with it and names that test. The platform report's line puts UNKNOWN over the verdict it
    # counted for such a leg (pc.py leg_line); this reader weighs the counted verdict. Red before:
    # the unit read UNKNOWN. The control: the same line with that test failing alone reads UNKNOWN.
    wat_retry = shape_problem("rerunFailure", "test wat")
    over = f"UNKNOWN (pc.py: a result this reader has no row for: {tn}: {wat_retry}){LEG_COUNTED}"
    other_n = "pi-shell::zle_widgets_pty::other"
    r, (rc, out) = platform_run("pcf-readable-beside-unnamed", over + "FAIL (2 failed: x, y) run=2 ignored=0", "FAIL", "0/1",
                                [unnamed_retry], other=("FAIL", "0/1", '<failure message="left 1, right 2"/>'))
    check("a platform failure this reader can read beside a test of a type no row names: FAIL, naming that test",
          (r["status"], sorted(r["failures"]), sorted(r["unreadable"]),
           r["note"].startswith(f"{os.path.basename(__file__)}: a result this reader has no row for: {tn}: {wat_retry}"),
           f"FAILED `{other_n}`: **NEW**" in out, "| macOS: pi-shell, platform checks | **FAIL** |" in out, rc),
          ("FAIL", sorted([tn, other_n]), [tn], True, True, True, 1))
    r, (rc, out) = platform_run("pcf-unnamed-alone-counted", over + "FAIL (1 failed: x) run=2 ignored=0", "FAIL", "0/1",
                                [unnamed_retry])
    check("  the control: that test failing alone reads UNKNOWN", (r["status"], rc), ("UNKNOWN", 2))
    # The unit's note names each test and shape no row names, however many. Red before: it stopped
    # at 400 characters, in the fourth of eight. The control: two, each named.
    many = [f'<failure message="m"/><rerunFailure type="test wat {i}" message="m"/>' for i in range(1, 9)]
    for n in (8, 2):
        r, _ = platform_run(f"pcf-shapes-{n}", f"FAIL (1 failed: x) run={2 * n} ignored=0", "FAIL", f"0/{n}", many[:n])
        check("a platform unit's note names each of eight shapes no row names" if n == 8 else "  the control: two, each named",
              [i for i in range(1, n + 1) if f"'test wat {i}'" in r["note"]], list(range(1, n + 1)))
    # A unit whose report counted a failure beside a pass its leg contradicts reads UNKNOWN (the
    # contradiction), and says that a fault was found: the unit's note keeps the verdict line before
    # the contradiction, and the summary's first line counts the failures it lists, never "it found
    # no fault". Red before: the note held the contradiction alone, and the first line said that the
    # run found no fault. The control: the same report with that pass agreed reads FAIL, exit 1.
    for case, want in ((flaky_pass, ("UNKNOWN", True, True, sorted([tn, other_n]), True, True, False, 2)),
                       ("", ("FAIL", False, False, [other_n], True, False, False, 1))):
        r, (rc, out) = platform_run(f"pcf-fail-beside-contradicted-{bool(case)}", "FAIL (1 failed: y) run=2 ignored=0", "PASS", "1/1",
                                    [case], other=("FAIL", "0/1", '<failure message="left 1, right 2"/>'))
        top = next((l for l in out.splitlines() if l.startswith("**Exit ")), "")
        check("a platform unit's counted failure beside a contradicted pass: UNKNOWN, the note keeps the failure"
              if case else "  the control: the pass agreed: FAIL",
              (r["status"], r["note"].startswith("FAIL (1 failed: y) run=2 ignored=0; "),
               "the platform report's test list counts as passed what its JUnit report does not" in r["note"],
               sorted(r["failures"]), f"FAILED `{other_n}`: **NEW**" in out, "They list 2 failure(s)" in top,
               "found no fault" in top, rc), want)
    # A listed flaky test whose passing retry printed a skip line checked nothing on that try: the
    # shared reader (passed_attempt) gives `skip`, and the test reads NEW.
    open(known_file, "w").write(flaky_entry + "set-runner\trunner\tpi-shell::zle_pty\tk\tthe host's zsh\n")
    r, (rc, out) = platform_run("pcf5", "FLAKY (1 passed only on a retry: x) run=3 ignored=0", "FLAKY", "1/1",
                                [flaky_pass + "<system-out>skipped: no zsh here\n</system-out>"])
    check("a platform test listed flaky whose passing retry skipped is NEW",
          ([x["outcome"] for x in r["retries"].get(tn, [])],
           f"FAILED {t}: **NEW** (listed as `flaky: fails 1 of 2 upstream`, but no retry of its shape passed it: skip" in out,
           "| macOS: pi-shell, platform checks | **FAIL** |" in out, rc),
          (["skip"], True, True, 1))
    # tests.tsv names each test's shape no row names (its `shape` column). Where the leg's own JUnit
    # report did not land (its download failed while the report's landed), that column is the
    # test's shape for this reader too, so the reading of the test is the same with the leg as
    # without it: UNKNOWN for a test a known-failure entry names (a retry could have made it KNOWN),
    # NEW with the shape for one no entry names (a timeout: no entry names its shown name). Red
    # before: without the leg the shape was lost, the listed test read NEW ("no retry of its unit
    # ran") and the timeout's line named no shape. The control, in the same run: the same report
    # beside its leg.
    timed_wat = '<failure type="test timeout" message="no end"/><rerunFailure type="test wat" message="no end"/>'
    for leg_here in (False, True):
        r, (rc, out) = platform_run(f"pcf-shape-listed-{leg_here}", over + "FAIL (1 failed: x) run=2 ignored=0", "FAIL", "0/1",
                                    [unnamed_retry], shape=wat_retry, leg=leg_here)
        check(("  the control: " if leg_here else "") + "a listed platform test whose retry has a type no row names reads "
              f"UNKNOWN with that shape, {'beside' if leg_here else 'without'} its leg",
              (r["status"], wat_retry in r.get("unreadable", {}).get(tn, ""),
               f"FAILED {t}: UNKNOWN ({os.path.basename(__file__)}: a result this reader has no row for: {tn}: {wat_retry}" in out, rc),
              ("UNKNOWN", True, True, 2))
        r, (rc, out) = platform_run(f"pcf-shape-timeout-{leg_here}", over + "TIMEOUT (1 past the time bound: x) run=2 ignored=0",
                                    "TIMEOUT", "0/1", [timed_wat], shape=wat_retry, leg=leg_here)
        check(("  the control: " if leg_here else "") + "a platform timeout whose retry has a type no row names reads NEW "
              f"with that shape, {'beside' if leg_here else 'without'} its leg",
              (r["status"], r["failures"], wat_retry in r.get("unreadable", {}).get(shown, ""),
               f"FAILED `{shown}`: **NEW** (no known-failure entry names it, so no retry could make it KNOWN; "
               f"{os.path.basename(__file__)}: a result this reader has no row for: {shown}: {wat_retry}" in out, rc),
              ("UNKNOWN", [shown], True, True, 2))
    # A case with nextest's retry elements and no record of them is UNKNOWN by name (the reading of the
    # elements planted broken, as for parse_junit).
    g = globals()
    kept = g["nextest_attempts"]
    g["nextest_attempts"] = lambda flaky, rerun, out, names=(): []
    try:
        r, _ = platform_run("pcf6", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "0/2", [failed_twice, failed_twice])
    finally:
        g["nextest_attempts"] = kept
    check("a platform case with retry elements and no record", (r["status"], r["note"]),
          ("UNKNOWN", f"a flaky case has no recorded retry: {tn}"))
    os.remove(os.path.join(res, "macos.json"))
    json.dump(result("macos", PLATFORM_CRATES, "runner", "PASS", 0, 1, passed=1), open(os.path.join(res, "macos.json"), "w"))
    open(known_file, "w").write("# none\n")
    # A gVisor job that reports nothing: gv-builtins-root (its one unit), and the uid 1000 set shard
    # that holds the lib binary (its set unit and the lib row both come from that job).
    check("the plan names the gVisor jobs", {"gv-builtins-root", "gv-set-uid1000-1", "gv-set-root-4"} <= set(all_job_names()), True)
    check("the gVisor set jobs are the shards assign() gives", set(assign([f"b{i}" for i in range(40)], {}, GV_SET_SHARDS).values()),
          {m["shard"] for m in gvisor_matrix() if m["part"] == "set" and m["who"] == "root"})
    check("the gVisor rows expect both users", {("gv-builtins-uid1000", "pi-builtins", "uid1000"), ("gv-lib4-root", "pi-shell", "root"),
                                                ("gv-set-root", "pi-shell::zle_pty", "root")} <= set(exp), True)
    check("the map-limit control row is expected for both users", {("gv-orphan-uid1000", "testkit::suites::orphan_jobs", "uid1000"),
                                                                   ("gv-orphan-root", "testkit::suites::orphan_jobs", "root")} <= set(exp), True)
    gv_silent = [("gv-builtins-root", "pi-builtins", "root"), ("gv-set-uid1000", "pi-shell", "uid1000"), ("gv-lib4-uid1000", "pi-shell", "uid1000"),
                 ("gv-orphan-uid1000", "testkit::suites::orphan_jobs", "uid1000")]
    for k in gv_silent:
        if k in paths:
            os.rename(paths[k], paths[k] + ".planted")
    rc, out = summary()
    check("summary exit with a silent gVisor job", rc, 1)
    check("a silent gVisor builtins job reads UNKNOWN", "| pi-builtins, nextest default profile, gVisor (root) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("a silent gVisor builtins job is named", "`pi-builtins` (root): UNKNOWN: no result" in out, True)
    check("a silent gVisor set shard reads UNKNOWN", "| pi-shell set, gVisor (uid 1000) | **UNKNOWN** | 1 / 0 / 0 / 1 |" in out, True)
    check("its control row reads UNKNOWN", "| pi-shell orphan_jobs at 4 threads, gVisor: the map-limit control (uid 1000) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("its lib row reads UNKNOWN", "| pi-shell lib, one process, 4 threads, gVisor (uid 1000) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("the other gVisor rows pass", "| pi-builtins, nextest default profile, gVisor (uid 1000) | **PASS** | 1 / 0 / 0 / 0 |" in out
          and "| pi-shell set, gVisor (root) | **PASS** | 2 / 0 / 0 / 0 |" in out, True)
    # A gVisor unit that ran and failed reads FAIL with its test named.
    for k in gv_silent:
        if k in paths:
            os.rename(paths[k] + ".planted", paths[k])
    json.dump(result("gv-builtins-root", "pi-builtins", "root", "FAIL", 100, 1, passed=1, failed=1, failures=["pi-builtins::cp::tests::x"]),
              open(paths.get(("gv-builtins-root", "pi-builtins", "root"), os.path.join(res, "gv-builtins-root.json")), "w"))
    rc, out = summary()
    check("a failing gVisor unit fails its row", ("| pi-builtins, nextest default profile, gVisor (root) | **FAIL** | 0 / 0 / 1 / 0 |" in out, rc), (True, 1))
    check("a failing gVisor test is named", "`pi-builtins` (root): FAILED `pi-builtins::cp::tests::x`: **NEW**" in out, True)
    # A gVisor row's failure that the list names under its gVisor row key reads KNOWN.
    open(known_file, "w").write("gv-builtins-root\troot\tpi-builtins\tpi-builtins::cp::tests::x\tthe host's too\n")
    rc, out = summary()
    check("a listed gVisor failure is KNOWN", "| pi-builtins, nextest default profile, gVisor (root) | **KNOWN** | 0 / 1 / 0 / 0 |" in out, True)
    open(known_file, "w").write("# none\n")
    # skip-forms: a literal that says it skips is read by SKIP_MARKER or named as not a marker; a new
    # form fails the check until one of the two is true.
    tree = os.path.join(d, "tree")
    os.makedirs(os.path.join(tree, "crates", "c", "src"))
    src = os.path.join(tree, "crates", "c", "src", "lib.rs")
    exf = os.path.join(d, "exc.txt")
    open(src, "w").write('// skipped: a comment is no print\nfn t(case: &str) {\n'
                         '    eprintln!("{case}: skipped, it needs root");\n    eprintln!("CHILD skipped: {}", 1);\n'
                         '    eprintln!("NOT-RUN {case}: this kernel runs a program held open for writing");\n'
                         '    let c = \'"\';\n    eprintln!(r#"skipped mode 0200: "raw" ok"#);\n'
                         '    eprintln!("{case}: the host half is skipped: names do not fold");\n}\n')
    pfs = os.path.join(d, "partial-forms.txt")
    open(pfs, "w").write("c::t\t{case}: skipped, it needs root\tw\tr\n")
    open(os.path.join(tree, "crates", "c", "src", "more.rs"), "w").write(
        'fn m(case: &str) {\n    eprintln!("{case}: skipped, this filesystem does not clone");\n'
        '    eprintln!("no free /etc/services port: nothing to test");\n'
        '    eprintln!("this system carries no TCP urgent data: the mark is not checked");\n'
        '    eprintln!("{case}: it skipped nothing");\n}\n')
    open(exf, "w").write("crates/c/src/more.rs\tx: it skipped nothing\tsays nothing was skipped\n")
    check("skip-forms on known forms", skip_forms(tree, exf, pfs), ([], [], 2))
    # skip-lines, the run-time half, on a results directory: cow.rs's lines are read, the named partial
    # check is not a marker, and a failed test's lines are not read at all.
    rt = os.path.join(d, "rt")
    os.makedirs(os.path.join(rt, "sc-res-w", "logs"))
    check("skip-lines with no report", cmd_skip_lines(rt, exf)["status"], "UNKNOWN")
    with open(os.path.join(rt, "sc-res-w", "logs", "w.junit.xml"), "w") as f:
        f.write('<testsuites><testsuite name="p"><testcase classname="p" name="cow" time="1"><system-err>'
                + escape(cow_err + zftp + "\ncp: the host half is skipped: names do not fold in /tmp/.tmpX\n"
                         + "case: it skipped nothing\n")
                + '</system-err></testcase><testcase classname="p" name="f" time="1"><failure/><system-err>'
                'a failed test, skipping in a new way\n</system-err></testcase></testsuite></testsuites>')
    check("skip-lines on read and named lines", cmd_skip_lines(rt, exf)["status"], "PASS")
    # Controls: b523cbf8's rule read one `<prefix>: ` and no `nothing to test`; with it both halves
    # report cow.rs's form and the zftp give-up.
    g = globals()
    kept = g["SKIP_MARKER"]
    g["SKIP_MARKER"] = re.compile(r"^\s*(?:[^\n:]{1,200}:\s+|[A-Z][A-Z0-9_-]*\s+)?(?:skipped\b|skipping\b|SKIP\b|"
                                  r"not run\b|NOT-RUN\b|UNKNOWN:)|UNCOMPARED|nothing was checked|the test saw nothing", re.M)
    try:
        unread = skip_forms(tree, exf, pfs)[0]
        lines = cmd_skip_lines(rt, exf)["failures"]
    finally:
        g["SKIP_MARKER"] = kept
    check("skip-forms with the one-prefix rule", [u for u in unread if "more.rs" in u],
          ["crates/c/src/more.rs:2: 'x: y, z: skipped, this filesystem does not clone'",
           "crates/c/src/more.rs:3: 'no free /etc/services port: nothing to test'",
           "crates/c/src/more.rs:4: 'this system carries no TCP urgent data: the mark is not checked'"])
    check("skip-lines with the one-prefix rule", (len(lines), sum(zftp in l for l in lines),
          sum("host half" in l for l in lines)), (8, 1, 1))
    open(src, "a").write('fn u() { eprintln!("no check here, skipping quietly"); }\n')
    unread = skip_forms(tree, exf, pfs)[0]
    check("skip-forms catches a planted new form", unread, ["crates/c/src/lib.rs:10: 'no check here, skipping quietly'"])
    with open(os.path.join(rt, "sc-res-w", "logs", "set.log"), "w") as f:
        f.write(json.dumps({"type": "test", "event": "ok", "name": "q", "stdout": "no clone here, skipping quietly\n"}) + "\n")
    r = cmd_skip_lines(rt, exf)
    check("skip-lines catches a planted line", (r["status"], r["failures"]),
          ("FAIL", ["a skip line the summary does not read: 'no clone here, skipping quietly', printed 1 time(s), "
                    "first by sc-res-w/logs/set.log q"]))
    open(exf, "a").write("crates/c/src/lib.rs\tgone\tstale\n")
    check("skip-forms names a stale exception", skip_forms(tree, exf, pfs)[1], ["crates/c/src/lib.rs: 'gone'"])
    open(pfs, "a").write("c::t\t{case}: gone too\tw\tr\n")
    check("skip-forms names a stale partial-skip entry", skip_forms(tree, exf, pfs)[1],
          ["crates/c/src/lib.rs: 'gone'", "partial-skips.txt, c::t: '{case}: gone too'"])
    for line in ("x: skipped, this filesystem does not clone", "CHILD skipped: uid 1000", "skipped mode 0200: root",
                 "NOT-RUN t: this kernel", "SKIP: running as root", "skipping reftable coverage: x"):
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line)), True)
    # No binary list: the set rows are UNKNOWN, not empty passes.
    os.remove(os.path.join(build, "binaries-metadata.json"))
    rc, out = summary()
    check("summary without a binary list", ("| pi-shell set (runner) | **UNKNOWN** | - |" in out, rc), (True, 1))
    check("summary without a binary list (gVisor)", "| pi-shell set, gVisor (root) | **UNKNOWN** | - |" in out, True)

    # Known skips for the gVisor rows (known-failures.txt `skips: `): an entry for a gVisor row clears
    # that row's self-skip; the same skip in a host row stays open.
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"] in ("builtins", "gv-builtins-uid1000", "gv-builtins-root"):
            os.remove(os.path.join(res, f))
    gline = "skipped: under gVisor an attribute set after the mode changed is refused in some runs"

    def gskip(row, who):
        return dict(result(row, "pi-builtins", who, "UNKNOWN", 0, 1, passed=1, tests=[("a", 1.0), ("ro", 1.0)],
                           self_skipped=["ro"], skip_lines={"ro": [gline]}), skip_only=True)
    for row, who in (("gv-builtins-uid1000", "uid1000"), ("gv-builtins-root", "root"), ("builtins", "runner"), ("builtins", "root")):
        json.dump(gskip(row, who), open(os.path.join(res, f"ks-{row}-{who}.json"), "w"))
    open(known_file, "w").write("".join(f"gv-builtins-{w}\t{w}\tpi-builtins\tro\tskips: gVisor\tskipped: under gVisor {{}}\n" for w in GV_WHO))
    rc, out = summary()
    check("a gVisor known skip clears its gVisor row", ("| pi-builtins, nextest default profile, gVisor (root) | **KNOWN** |" in out,
          "| pi-builtins, nextest default profile, gVisor (uid 1000) | **KNOWN** |" in out), (True, True))
    check("the same skip in a host row stays open", "| pi-builtins, nextest default profile | **UNKNOWN** |" in out, True)
    open(known_file, "w").write("# none\n")
    # A gVisor self-skip is covered by the other user's gVisor pass, never by a host row's.
    def gnx(who, skipped, passed):
        return dict(result(f"gv-builtins-{who}", "pi-builtins", who, "UNKNOWN" if skipped else "PASS", 0, 1, passed=len(passed),
                           tests=[(n, 1.0) for n in passed + skipped], self_skipped=skipped), skip_only=bool(skipped))
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"].startswith("gv-builtins") or r["row"] == "builtins":
            os.remove(os.path.join(res, f))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    json.dump(gnx("uid1000", ["c"], ["a"]), open(os.path.join(res, "gb-uid1000.json"), "w"))
    json.dump(gnx("root", ["c"], ["a"]), open(os.path.join(res, "gb-root.json"), "w"))
    rc, out = summary()
    check("a gVisor self-skip is not covered by a host pass", "| pi-builtins, nextest default profile, gVisor (uid 1000) | **UNKNOWN** |" in out, True)
    json.dump(gnx("root", [], ["a", "c"]), open(os.path.join(res, "gb-root.json"), "w"))
    rc, out = summary()
    check("a gVisor self-skip is covered by the other user's gVisor pass",
          "| pi-builtins, nextest default profile, gVisor (uid 1000) | **PASS** |" in out, True)

    # A proven absence on the gVisor rows (known-failures.txt `absent: `, recorded at run time by the
    # test's probe): the record is read, not a printed line, and only an `absent: ` entry reads it.
    ab_line = "ABSENT: core dumps: /bin/sh killed by SIGQUIT with its core size limit raised left no core (it died of Some(3))"
    ab_why = ("absent: gVisor dumps no core and never sets WCOREDUMP (pkg/sentry/kernel/thread_group.go:321 at "
              "release-20261116.0)")
    ab_entries = "".join(f"gv-builtins-{w}\t{w}\tpi-builtins\tro\t{ab_why}\t{ab_line}\n" for w in GV_WHO)

    def gabs(who, recorded=None, skipped=("ro",), skip_lines=None, failures=(), passed=("a",)):
        """One gVisor pi-builtins result whose test `ro` recorded an absence (RECORDED, its line)."""
        r = result(f"gv-builtins-{who}", "pi-builtins", who, "FAIL" if failures else "UNKNOWN", 0, 1, passed=len(passed),
                   failed=len(failures), failures=list(failures), tests=[(n, 1.0) for n in list(passed) + ["ro"]],
                   self_skipped=list(skipped), skip_lines=skip_lines or {},
                   absent_lines={"ro": [recorded]} if recorded else {})
        r["skip_only"] = bool(skipped) and not failures
        return r

    def put_absent(**kw):
        for f in os.listdir(res):
            if json.load(open(os.path.join(res, f)))["row"].startswith(("gv-builtins", "builtins")):
                os.remove(os.path.join(res, f))
        for w in GV_WHO:
            json.dump(gabs(w, **kw), open(os.path.join(res, f"ab-{w}.json"), "w"))
        json.dump(nx("root", [], ["a", "ro"]), open(os.path.join(res, "b-root.json"), "w"))

    open(known_file, "w").write(ab_entries)
    put_absent(recorded=ab_line)
    rc, out = summary()
    check("a record that is exactly its `absent:` entry's line reads ABSENT and its unit PASSES",
          ("| pi-builtins, nextest default profile, gVisor (root) | **PASS** (1 absent) |" in out,
           "### Absent here: 2 test(s) whose run-time probe found what they need missing" in out,
           "2 test(s) read ABSENT" in out, '"absent":2' in out, "SKIPPED ITSELF `ro`" in out),
          (True, True, True, True, False))
    # Each way of reading it that is not that one fails the unit, and each is a control of the rule above.
    put_absent(recorded=ab_line + " and one more word")
    check("a record holding another line fails its unit",
          ("| pi-builtins, nextest default profile, gVisor (root) | **FAIL** |" in summary()[1],
           "its record holds a line its `absent:` entry does not name" in summary()[1]), (True, True))
    put_absent(recorded=None)
    check("a test with an `absent:` entry and no record fails its unit (the capability is here)",
          ("| pi-builtins, nextest default profile, gVisor (root) | **FAIL** |" in summary()[1],
           "it recorded no absence" in summary()[1]), (True, True))
    put_absent(recorded=ab_line, skip_lines={"ro": ["skipped: and it printed this too"]})
    check("a skip line beside the record fails its unit",
          "it printed a line its `absent:` entry does not name" in summary()[1], True)
    put_absent(recorded=ab_line, failures=["ro"], skipped=())
    check("a failed test with an `absent:` entry fails its unit",
          ("| pi-builtins, nextest default profile, gVisor (root) | **FAIL** |" in summary()[1],
           "no entry reads a failure of a test with an `absent:` entry as known" in summary()[1]), (True, True))
    open(known_file, "w").write("# none\n")
    put_absent(recorded=ab_line)
    check("a record no `absent:` entry names fails its unit",
          ("| pi-builtins, nextest default profile, gVisor (root) | **FAIL** |" in summary()[1],
           "it recorded an absence no `absent:` entry names" in summary()[1]), (True, True))
    # Records that could not be read: the unit is UNKNOWN, never KNOWN and never a pass.
    open(known_file, "w").write(ab_entries)
    put_absent(recorded=ab_line)
    for w in GV_WHO:
        r = json.load(open(os.path.join(res, f"ab-{w}.json")))
        r["absent_unread"] = "the absence records /sc/res/absent/x cannot be listed (No such file or directory)"
        json.dump(r, open(os.path.join(res, f"ab-{w}.json"), "w"))
    check("a run whose absence records cannot be read is UNKNOWN",
          ("| pi-builtins, nextest default profile, gVisor (root) | **UNKNOWN** |" in summary()[1],
           "the absence records cannot be read" in summary()[1]), (True, True))
    # A printed absence line (nothing recorded it) is a self-skip the other user's pass never covers.
    open(known_file, "w").write("# none\n")
    put_absent(recorded=None, skip_lines={"ro": [ab_line]})
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"] == "gv-builtins-root":
            json.dump(dict(result("gv-builtins-root", "pi-builtins", "root", "PASS", 0, 1, passed=2,
                                  tests=[("a", 1.0), ("ro", 1.0)])), open(os.path.join(res, f), "w"))
    check("a printed absence line is not covered by the other user's pass",
          "| pi-builtins, nextest default profile, gVisor (uid 1000) | **UNKNOWN** |" in summary()[1], True)
    # Coverage comes only from a reading of the test: a peer whose output held an absence line and
    # recorded nothing checked less than its name says, so its apparent pass covers no one (its own
    # unit is UNKNOWN for the same reason). With a peer that really passed, the skip is covered.
    for printed, want in ((["ro"], "**UNKNOWN**"), ([], "**PASS**")):
        for f in os.listdir(res):
            path = os.path.join(res, f)
            if json.load(open(path))["row"].startswith(("gv-builtins", "builtins")):
                os.remove(path)
        peer = result("gv-builtins-root", "pi-builtins", "root", "PASS", 0, 1, passed=2, tests=[("a", 1.0), ("ro", 1.0)])
        peer["printed_absent"] = list(printed)
        json.dump(peer, open(os.path.join(res, "ab-root.json"), "w"))
        json.dump(gnx("uid1000", ["ro"], ["a"]), open(os.path.join(res, "ab-uid1000.json"), "w"))
        json.dump(nx("root", [], ["a", "ro"]), open(os.path.join(res, "b-root.json"), "w"))
        check(f"a self-skip is covered only by a peer that read the test (peer printed {printed})",
              f"| pi-builtins, nextest default profile, gVisor (uid 1000) | {want} |" in summary()[1], True)
    # READER PROBE (CFO-6r5, Anthropic): the two other parts of the pass index, each with its control.
    for label, field, value, want in (("recorded an absence", "absent_lines", {"ro": [ab_line]}, "**UNKNOWN**"),
                                      ("records unread", "absent_unread", "the absence records x cannot be listed", "**UNKNOWN**"),
                                      ("control: neither", None, None, "**PASS**")):
        for f in os.listdir(res):
            path = os.path.join(res, f)
            if json.load(open(path))["row"].startswith(("gv-builtins", "builtins")):
                os.remove(path)
        peer = result("gv-builtins-root", "pi-builtins", "root", "PASS", 0, 1, passed=2, tests=[("a", 1.0), ("ro", 1.0)])
        if field:
            peer[field] = value
        json.dump(peer, open(os.path.join(res, "ab-root.json"), "w"))
        json.dump(gnx("uid1000", ["ro"], ["a"]), open(os.path.join(res, "ab-uid1000.json"), "w"))
        json.dump(nx("root", [], ["a", "ro"]), open(os.path.join(res, "b-root.json"), "w"))
        out = summary()[1]
        got = [l for l in out.splitlines() if "| pi-builtins, nextest default profile, gVisor (uid 1000) |" in l]
        print("READER PROBE", label, "->", (got[0][:160] if got else "NO ROW"))
        check(f"READER PROBE a self-skip is not covered by a peer that {label}",
              f"| pi-builtins, nextest default profile, gVisor (uid 1000) | {want} |" in out, True)
    # A retry's own absence records decide its outcome (record_retry): a retry whose records hold
    # the test checked less than its name, so its pass is a skip; records that cannot be read leave
    # the retry unread, so it is a failure with the reason; with no record it is a pass (the control).
    rt = tempfile.mkdtemp(prefix="sc-retry-")
    rlog = os.path.join(rt, "retry.log")
    open(rlog, "w").write("".join(json.dumps(e) + chr(10) for e in (
        {"type": "suite", "event": "started", "test_count": 1},
        {"type": "test", "event": "started", "name": "ro"},
        {"type": "test", "event": "ok", "name": "ro", "exec_time": 1.0},
        {"type": "suite", "event": "ok", "passed": 1, "failed": 0, "ignored": 0, "measured": 0, "filtered_out": 0})))
    held = os.path.join(rt, "held")
    os.mkdir(held)
    open(os.path.join(held, "ro"), "w").write("ABSENT: a retry fixture\n")
    empty_records = os.path.join(rt, "empty")
    os.mkdir(empty_records)
    retry_got = {}
    for label, where in (("records hold the test", held), ("records cannot be read", os.path.join(rt, "missing")),
                         ("no record (the control)", empty_records)):
        rpath = os.path.join(rt, label.replace(" ", "-") + ".json")
        json.dump(result("gv-set-root", "pi-shell::x", "root", "FAIL", 101, 1, failed=1,
                         tests=[("ro", 1.0)], failures=["ro"]), open(rpath, "w"))
        out = record_retry(rpath, "ro", rlog, "the binary again, as root", absent_dir=where)
        rec = json.load(open(rpath))["retries"]["ro"][-1]
        retry_got[label] = (out, bool(rec.get("absent_unread")))
    check("a retry's own absence records decide its outcome", retry_got,
          {"records hold the test": ("skip", False), "records cannot be read": ("fail", True),
           "no record (the control)": ("pass", False)})
    # A gVisor unit whose log cannot be read has no readable absence records either, so it says so
    # (absent_unread) and lends nothing; a host row's unread log does not (the control).
    no_log = os.path.join(rt, "no-such.log")
    gv_nolog = parse_libtest(no_log, "101", 1, "gv-set-root", "pi-shell::x", "root")
    host_nolog = parse_libtest(no_log, "101", 1, "set-root", "pi-shell::x", "root")
    check("a gVisor unit whose log cannot be read says its absence records are unread",
          (gv_nolog["status"], bool(gv_nolog.get("absent_unread")), host_nolog["status"], bool(host_nolog.get("absent_unread"))),
          ("UNKNOWN", True, "UNKNOWN", False))
    # The command lines gvisor-run.sh calls pass --absent on: `sc.py libtest`, `gv-control`,
    # `nextest` and `retried`, each run as the runner runs it. The rows above call the parsers
    # themselves, so an arm that dropped the directory still passed them. On a gVisor row a run
    # that names no records is unread, so each arm reads PASS (or `pass`) only when it hands the
    # directory on: with --absent and no record, PASS; with records that hold the test, its pass
    # is a skip; without --absent, UNKNOWN (or `fail`), the control that the flag decides it.
    sc_self = os.path.abspath(__file__)

    def arm(*args):
        """What one command line printed: a unit's status, self-skips and absent_unread, or a retry's outcome."""
        proc = subprocess.run([sys.executable, sc_self, *args], capture_output=True, text=True)
        if proc.returncode:
            return ("exit", proc.returncode, proc.stderr.strip()[-200:])
        if not proc.stdout.startswith("{"):
            return proc.stdout.strip()
        r = json.loads(proc.stdout)
        return (r["status"], r["self_skipped"], bool(r.get("absent_unread")))

    def own(r):
        return (r["status"], r["self_skipped"], bool(r.get("absent_unread")))

    olog = os.path.join(rt, "orphan.log")
    open(olog, "w").write("".join(json.dumps(e) + chr(10) for e in (
        [{"type": "suite", "event": "started", "test_count": len(ORPHAN_CONTROL_TESTS)}]
        + [e for t in ORPHAN_CONTROL_TESTS for e in ({"type": "test", "event": "started", "name": t},
                                                    {"type": "test", "event": "ok", "name": t, "exec_time": 0.1})]
        + [{"type": "suite", "event": "ok", "passed": len(ORPHAN_CONTROL_TESTS), "failed": 0, "ignored": 0,
            "measured": 0, "filtered_out": 0}])))
    junit_ro = os.path.join(rt, "ro.junit.xml")
    open(junit_ro, "w").write('<testsuites><testsuite name="pi-builtins" tests="1">'
                              '<testcase classname="pi-builtins" name="x::ro" time="1.0"/></testsuite></testsuites>')
    lib = [rlog, "0", "1", "gv-set-root", "pi-shell::x", "root"]
    ctl = [olog, "0", "1", "gv-orphan-root", "testkit::suites::orphan_jobs", "root"]
    nxa = [junit_ro, "0", "1", "gv-builtins-root", "pi-builtins", "root"]
    arms_got, arms_want = {}, {}
    for where, flag in (("no record", ["--absent", empty_records]), ("records hold the test", ["--absent", held]),
                        ("no --absent (the control)", [])):
        kw = {"absent_dir": flag[1]} if flag else {}
        arms_got[f"libtest, {where}"] = arm("libtest", *lib, *flag)
        arms_want[f"libtest, {where}"] = own(parse_libtest(*lib, **kw))
        arms_got[f"gv-control, {where}"] = arm("gv-control", *ctl, *flag)
        arms_want[f"gv-control, {where}"] = own(gv_control(*ctl, **kw))
        arms_got[f"nextest, {where}"] = arm("nextest", *nxa, *flag)
        arms_want[f"nextest, {where}"] = own(parse_junit(*nxa, (0,), (100,), **kw))
        for how, rpath in (("arm", os.path.join(rt, "arm-retry.json")), ("own", os.path.join(rt, "own-retry.json"))):
            json.dump(result("gv-set-root", "pi-shell::x", "root", "FAIL", 101, 1, failed=1,
                             tests=[("ro", 1.0)], failures=["ro"]), open(rpath, "w"))
        arms_got[f"retried, {where}"] = arm("retried", os.path.join(rt, "arm-retry.json"), "ro", rlog,
                                            "the binary again, as root", *flag)
        arms_want[f"retried, {where}"] = record_retry(os.path.join(rt, "own-retry.json"), "ro", rlog,
                                                      "the binary again, as root", **kw)
    check("the libtest, gv-control, nextest and retried command lines pass --absent on", arms_got, arms_want)
    check("  the control: the flag decides it (no record PASS and pass, records skip, no flag UNKNOWN and fail)",
          {k: (v[0] if isinstance(v, tuple) else v) for k, v in arms_want.items() if k.startswith(("libtest", "retried"))},
          {"libtest, no record": "PASS", "retried, no record": "pass", "libtest, records hold the test": "UNKNOWN",
           "retried, records hold the test": "skip", "libtest, no --absent (the control)": "UNKNOWN",
           "retried, no --absent (the control)": "fail"})
    shutil.rmtree(rt, ignore_errors=True)
    # A unit two jobs reported is rejected, and neither of its records lends a pass: with a
    # uid 1000 pass beside a uid 1000 self-skip of the same test, the pass used to cover root's
    # own self-skip, so root read PASS while uid 1000 read UNKNOWN (the reader's duplicate case).
    for f in os.listdir(res):
        path = os.path.join(res, f)
        if json.load(open(path))["row"].startswith(("gv-builtins", "builtins")):
            os.remove(path)
    json.dump(gnx("root", ["ro"], ["a"]), open(os.path.join(res, "ab-root.json"), "w"))
    json.dump(gnx("uid1000", ["ro"], ["a"]), open(os.path.join(res, "ab-uid1000.json"), "w"))
    json.dump(result("gv-builtins-uid1000", "pi-builtins", "uid1000", "PASS", 0, 1, passed=2,
                     tests=[("a", 1.0), ("ro", 1.0)]), open(os.path.join(res, "ab-uid1000-dup.json"), "w"))
    json.dump(nx("root", [], ["a", "ro"]), open(os.path.join(res, "b-root.json"), "w"))
    out = summary()[1]
    check("a unit two jobs reported covers no peer's self-skip",
          (all(f"| pi-builtins, nextest default profile, gVisor ({u}) | **UNKNOWN** |" in out for u in ("root", "uid 1000")),
           "two jobs reported this unit" in out), (True, True))
    for f in os.listdir(res):
        path = os.path.join(res, f)
        if json.load(open(path))["row"].startswith(("gv-builtins", "builtins")):
            os.remove(path)
    # `printed_absent` (both parsers write it) names each test whose output held an absence line. A line
    # SKIP_MARKER does not select (text before the marker) makes the test a plain pass to every other
    # rule, so its unit would read PASS on a test that says itself it checked less than its name. It
    # reads UNKNOWN: an absence is read from a record of this run, and nothing recorded this one.
    def put_printed(printed, recorded=None):
        for f in os.listdir(res):
            path = os.path.join(res, f)
            if not json.load(open(path))["row"].startswith(("gv-builtins", "builtins")):
                continue
            os.remove(path)
        for w in GV_WHO:
            r = result(f"gv-builtins-{w}", "pi-builtins", w, "PASS", 0, 1, passed=2, tests=[("a", 1.0), ("ro", 1.0)],
                       absent_lines={"ro": [recorded]} if recorded else {})
            r["printed_absent"] = list(printed)
            json.dump(r, open(os.path.join(res, f"ab-{w}.json"), "w"))
        json.dump(nx("root", [], ["a", "ro"]), open(os.path.join(res, "b-root.json"), "w"))

    open(known_file, "w").write("# none\n")
    put_printed(["ro"])
    check("a test that printed an absence line and recorded none leaves its unit UNKNOWN",
          ("| pi-builtins, nextest default profile, gVisor (root) | **UNKNOWN** |" in summary()[1],
           "printed an absence line and recorded none" in summary()[1]), (True, True))
    put_printed([])
    check("  the same unit with nothing printed passes (the control)",
          "| pi-builtins, nextest default profile, gVisor (root) | **PASS** |" in summary()[1], True)
    open(known_file, "w").write(ab_entries)
    put_printed(["ro"], recorded=ab_line)
    check("  a test that printed the line and recorded it is read by its `absent:` entry, not by this rule",
          ("| pi-builtins, nextest default profile, gVisor (root) | **PASS** (1 absent) |" in summary()[1],
           "printed an absence line and recorded none" in summary()[1]), (True, False))
    open(known_file, "w").write("# none\n")
    for f in os.listdir(res):
        if json.load(open(os.path.join(res, f)))["row"].startswith(("gv-builtins", "builtins")):
            os.remove(os.path.join(res, f))

    # known-failures.txt refuses an `absent: ` entry that is not a proof: another row, no source, no
    # `ABSENT: ` in its line, `*` for its unit, and a `skips: ` entry that reads an absence line.
    def kf(text):
        path = os.path.join(d, "kf-absent.txt")
        open(path, "w").write(text)
        try:
            known_rows(path)
            read_known_absent(path)
            return "taken"
        except SystemExit as e:
            return str(e.code)

    good = f"gv-set-root\troot\tpi-shell::process_signals\tt\t{ab_why}\t{ab_line}\n"
    check("a sound `absent:` entry is taken", kf(good), "taken")
    for name, text, want in (
        ("a host row", good.replace("gv-set-root\troot", "set-root\troot"), "names a gVisor row"),
        ("no source", good.replace(ab_why, "absent: gVisor dumps no core"), "cites the runtime's source"),
        ("no release", good.replace(" at release-20261116.0", ""), "cites the runtime's source"),
        ("no ABSENT: in the line", good.replace(ab_line, "core dumps: none here"), "is the probe's whole line"),
        ("a `skips:` entry reading an absence", f"gv-set-root\troot\tpi-shell::process_signals\tt\tskips: x\t{ab_line}\n",
         "never reads an absence line"),
        ("a test with an `absent:` and a `skips:` entry",
         good + "gv-set-root\troot\tpi-shell::process_signals\tt\tskips: x\tskipped: x\n", "has a `skips: `"),
        ("a test with an `absent:` and a known-failure entry",
         good + "gv-set-root\troot\tpi-shell::process_signals\tt\tflaky: x\n", "has a `skips: `"),
    ):
        check(f"known-failures.txt refuses an `absent:` entry: {name}", want in kf(text), True)
    pf = os.path.join(d, "pf-absent.txt")
    open(pf, "w").write(f"c::t\t{{case}}: {ab_line}\tw\tr\n")
    try:
        read_partial_skips(pf)
        got = "taken"
    except SystemExit as e:
        got = str(e.code)
    check("a partial-skip entry never reads an absence line", "never reads an absence line" in got, True)
    for line in (ab_line, "ABSENT: FICLONE: Operation not supported (os error 95)"):
        check(f"an absence line is a skip marker and a skip word: {line[:30]!r}",
              (bool(SKIP_MARKER.search(line + "\n")), bool(SKIP_WORD.search(line))), (True, True))

    # absent_records: a record ties to the one test whose name it is, and every way it cannot be read.
    adir = os.path.join(d, "absent-dir")
    os.makedirs(adir, exist_ok=True)
    open(os.path.join(adir, "ro"), "w").write(ab_line)
    check("a record ties to the one test of the unit whose name it is",
          absent_records(adir, "gv-set-root", {"m::ro", "m::a"}), ({"m::ro": [ab_line]}, None))
    check("a record whose name ties to no test cannot be read",
          absent_records(adir, "gv-set-root", {"m::a"})[1], "the absence record 'ro' names 0 test(s) of the unit, not one")
    check("a record whose name ties to two tests cannot be read",
          absent_records(adir, "gv-set-root", {"m::ro", "n::ro"})[1],
          "the absence record 'ro' names 2 test(s) of the unit, not one")
    nodir = os.path.join(d, "no-absent-dir")
    why = absent_records(nodir, "gv-set-root", set())[1]
    check("a directory of records that cannot be read is named, with the component that failed",
          (nodir in why, "No such file or directory" in why), (True, True))
    check("a gVisor row's run that names no directory of records cannot be read",
          absent_records(None, "gv-set-root", set()), (None, "the absence records were not named (no --absent DIR)"))
    check("a host row's run names none and has none", absent_records(None, "set-root", set()), ({}, None))
    # A record is the regular file the test wrote in the directory, never a link to one: a link to a
    # file with the same line (another run's, another tree's) is no evidence that this run recorded it.
    ldir = os.path.join(d, "absent-links")
    os.makedirs(ldir, exist_ok=True)
    outside = os.path.join(d, "outside-record")
    open(outside, "w").write(ab_line)
    os.symlink(outside, os.path.join(ldir, "ro"))
    got = absent_records(ldir, "gv-set-root", {"m::ro"})
    check("a record that is a link to a file outside the directory cannot be read, and is named",
          (got[0], "never a link" in (got[1] or "")), (None, True))
    os.remove(os.path.join(ldir, "ro"))
    os.symlink(os.path.join(d, "no-such-record"), os.path.join(ldir, "ro"))
    check("a dangling link cannot be read", absent_records(ldir, "gv-set-root", {"m::ro"})[0], None)
    os.remove(os.path.join(ldir, "ro"))
    os.link(outside, os.path.join(ldir, "ro"))
    got = absent_records(ldir, "gv-set-root", {"m::ro"})
    check("a record that is a second name of another file (two links) cannot be read",
          (got[0], "2 link(s)" in (got[1] or "")), (None, True))
    os.remove(os.path.join(ldir, "ro"))
    os.mkdir(os.path.join(ldir, "ro"))
    check("a record that is a directory cannot be read", absent_records(ldir, "gv-set-root", {"m::ro"})[0], None)
    # The directory is read as the records are: a link at it, or above it, brings in another unit's
    # records whole, and is refused by the path it stands at.
    os.rmdir(os.path.join(ldir, "ro"))
    real = os.path.join(d, "absent-real")
    os.makedirs(real, exist_ok=True)
    open(os.path.join(real, "ro"), "w").write(ab_line)
    check("a real directory of records is read", absent_records(real, "gv-set-root", {"m::ro"}),
          ({"m::ro": [ab_line]}, None))
    dlink = os.path.join(d, "absent-dir-link")
    if not os.path.lexists(dlink):
        os.symlink(real, dlink)
    got = absent_records(dlink, "gv-set-root", {"m::ro"})
    check("a directory of records that is a link cannot be read, and the link is named",
          (got[0], dlink in (got[1] or ""), "never a link" in (got[1] or "")), (None, True, True))
    above = os.path.join(d, "absent-above-link")
    if not os.path.lexists(above):
        os.symlink(os.path.dirname(real), above)
    check("a link above the directory cannot be read either",
          absent_records(os.path.join(above, "absent-real"), "gv-set-root", {"m::ro"})[0], None)
    # A record that is a named pipe with no writer would hold an ordinary open until the job's
    # deadline: the open does not wait, and fstat refuses the pipe before anything is read.
    fdir = os.path.join(d, "absent-fifo")
    os.makedirs(fdir, exist_ok=True)
    if not os.path.lexists(os.path.join(fdir, "ro")):
        os.mkfifo(os.path.join(fdir, "ro"))
    t0 = os.times().elapsed
    got = absent_records(fdir, "gv-set-root", {"m::ro"})
    took = os.times().elapsed - t0
    check("a record that is a named pipe cannot be read, and the reader does not wait for a writer",
          (got[0], "is no file of this run" in (got[1] or ""), took < 2), (None, True, True))
    # A `skips: ` entry never reads an absence line, whatever its pattern matches: `{...}` reads any
    # text, so an entry for an ordinary skip of the same test would pass a printed absence with no
    # record. The entry still reads that ordinary skip (the control).
    any_skip = {("set-root", "root", "u", "t"): [(literal_pattern("{message}"), "prior host exception", "{message}")]}
    check("a `skips:` pattern that matches an absence line does not read it",
          known_skip(any_skip, "set-root", "root", "u", "t", [ab_line]), None)
    check("  the same entry reads an ordinary skip line of the test",
          known_skip(any_skip, "set-root", "root", "u", "t", ["skipped: ordinary capability missing"]), "prior host exception")
    check("  nor does it read an absence line beside an ordinary one",
          known_skip(any_skip, "set-root", "root", "u", "t", ["skipped: ordinary capability missing", ab_line]), None)

    # The map-limit control needs each of its tests by name: a filter that selects nothing (the module
    # renamed or moved) exits 0 having run nothing, and must read UNKNOWN, not PASS.
    ctl_absent = os.path.join(d, "ctl-absent")
    os.makedirs(ctl_absent, exist_ok=True)

    def ctl(names, absent_dir=ctl_absent):
        p = os.path.join(d, "ctl.log")
        ev = [{"type": "suite", "event": "started", "test_count": len(names)}]
        for n in names:
            ev += [{"type": "test", "event": "started", "name": n}, {"type": "test", "event": "ok", "name": n, "exec_time": 0.1}]
        ev.append({"type": "suite", "event": "ok", "passed": len(names), "failed": 0})
        with open(p, "w") as f:
            f.write("".join(json.dumps(e) + "\n" for e in ev))
        return gv_control(p, "0", 1, "gv-orphan-root", "testkit::suites::orphan_jobs", "root", absent_dir=absent_dir)
    check("the map-limit control with each of its tests passes", ctl(list(ORPHAN_CONTROL_TESTS))["status"], "PASS")
    r = ctl([])
    check("a control whose filter selects nothing (the module renamed) is UNKNOWN",
          (r["status"], f"{len(ORPHAN_CONTROL_TESTS)} of the {len(ORPHAN_CONTROL_TESTS)} control tests did not run" in r["note"]), ("UNKNOWN", True))
    r = ctl(list(ORPHAN_CONTROL_TESTS[1:]))
    check("a control test that did not run is UNKNOWN and named",
          (r["status"], r["note"].endswith(ORPHAN_CONTROL_TESTS[0].rsplit("::", 1)[-1])), ("UNKNOWN", True))
    # The plan: cmd_plan's outputs for a dispatch with these inputs, or the message it stopped with.
    def plan_out(rows="all", silent="", plant="", event="workflow_dispatch", ref="refs/heads/x", seed="", cut=""):
        env = dict(GITHUB_EVENT_NAME=event, GITHUB_REF=ref, GITHUB_SHA="b" * 40, SC_INPUT_COMMIT="a" * 40,
                   SC_INPUT_ROWS=rows, SC_INPUT_SILENT=silent, SC_INPUT_PLANT=plant, SC_INPUT_SEED=seed,
                   SC_CUT=cut)
        kept_env = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
                cmd_plan()
            return dict(line.split("=", 1) for line in buf.getvalue().splitlines())
        except SystemExit as e:
            return str(e.code)
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    # The docs, changelog, rustfmt, membench and builtins-lint rows. The plan takes `plant` as one of them or nothing.
    for plant_in, ok in (("", True), ("docs", True), ("changelog", True), ("rustfmt", True), ("membench", True), ("builtins-lint", True),
                         ("bazel-lock", True),
                         ("both", False)):
        r = plan_out(plant=plant_in)
        check(f"plan with plant={plant_in!r}", isinstance(r, dict) and r.get("plant") == plant_in, ok)
    # The Rust gate's build seed. A dispatch takes auto (the newest cut's), build (this run's own)
    # or off, and a build is the seed's own proof: it runs the cold control beside the seeded jobs.
    for seed_in, want in (("", "auto"), ("auto", "auto"), ("build", "build"), ("off", "off")):
        r = plan_out(seed=seed_in)
        check(f"plan with seed={seed_in!r}", (r.get("seed"), r.get("seed_control")) if isinstance(r, dict) else r,
              (want, "true" if want == "build" else "false"))
    r = plan_out(seed="warm")
    check("plan: a seed input that is no mode fails, naming it and listing the modes",
          (isinstance(r, str), "'warm'" in r, all(s in r for s in SEEDS)), (True, True, True))
    # The cut builds its own seed, and runs the cold control on every fifth cut (SC_CUT, the cut
    # number of the newest `sami release CutN` commit). No number is no control, and says so.
    for cut_in, control in (("15", "true"), ("14", "false"), ("20", "true"), ("", "false"), ("none", "false")):
        r = plan_out(event="push", ref="refs/heads/release-candidate", cut=cut_in)
        check(f"plan: the cut {cut_in!r} builds its own seed, and runs the cold control on every fifth",
              (r.get("seed"), r.get("seed_control")) if isinstance(r, dict) else r, ("build", control))
    # The row selection (the dispatch input `rows`). Each job of sami-checks.yml but the plan and the
    # summary runs only when the plan names it in `jobs`, and some row's work reaches it.
    wf = workflow_jobs()
    gated = [j for j in wf if j not in ALWAYS_JOBS]
    check("plan: each row has its work", sorted(row_work()), sorted(ROW_KEYS))
    check("plan: each job's if: holds its gate", [j for j in gated if gate(j) not in wf[j]["if"]], [])
    check("plan: each job needs the plan", [j for j in gated if "plan" not in wf[j]["needs"]], [])
    check("plan: the summary needs each job", [j for j in gated if j not in wf["summary"]["needs"]], [])
    check("plan: every row reaches every job", plan_rows(ROW_KEYS, wf)[2], gated)
    r = plan_out(rows="docs,nosuch")
    check("plan: a row name that is no row fails, naming it and listing the rows",
          (isinstance(r, str), "'nosuch'" in r, all(k in r for k in ROW_KEYS)), (True, True, True))
    r = plan_out(rows="all,docs")
    check("plan: all stands alone", (isinstance(r, str), "'all'" in r), (True, True))
    full = dict(commit="a" * 40, rows=",".join(ROW_KEYS), jobs=json.dumps(gated), silent="", plant="",
                seed="auto", seed_control="false",
                set=json.dumps(set_matrix()), builtins=json.dumps(builtins_matrix()), workspace=json.dumps(workspace_matrix()),
                ts=json.dumps(ts_matrix()), gvisor=json.dumps(gvisor_matrix()), platforms=",".join(PLATFORMS))

    def picked(r):
        return {k: r.get(k) for k in full} if isinstance(r, dict) else r

    check("plan: a dispatch with rows=all runs every row and every job", picked(plan_out()), full)
    check("plan: the cut tests the pushed commit with every row and no control, whatever the inputs say",
          picked(plan_out(rows="docs", silent="docs", plant="docs", seed="off", event="push", ref="refs/heads/release-candidate")),
          dict(full, commit="b" * 40, seed="build"))
    r = plan_out(event="push", ref="refs/heads/feat/sami-checks")
    check("plan: a push of another branch plans nothing", (isinstance(r, str), "not on push of refs/heads/feat/sami-checks" in r), (True, True))
    # A prerequisite build runs only for a row whose job needs it (its needs: in sami-checks.yml).
    for rows, want_rows, want_jobs in (
            ("docs,changelog", "docs,changelog", ["docs", "changelog"]),
            ("ts-ca", "ts-ca", ["natives", "ts-ca"]),
            ("set-root", "set-runner,set-root,lib4", ["tools", "build", "set"]),
            ("lib4", "set-runner,set-root,lib4", ["tools", "build", "set"]),
            ("rust_test", "rust_test", ["build", "natives", "seed-linux", "rust-test", "rust-test-drift",
                                        "rust-test-cold", "rust-test-compare"]),
            ("rust_test_macos", "rust_test_macos", ["build", "seed-macos", "rust-test-macos"]),
            ("gv-orphan-root", "gv-set-uid1000,gv-set-root,gv-lib4-uid1000,gv-lib4-root,gv-orphan-uid1000,gv-orphan-root",
             ["tools", "build", "gvisor"]),
            ("skipforms", "set-runner,set-root,lib4,builtins,workspace,ts-small,ts-ca,skipforms," + ",".join(
                k for k in ROW_KEYS if k.startswith("gv-")),
             ["tools", "build", "natives", "set", "builtins", "workspace", "ts-small", "ts-ca", "gvisor", "skip-forms"]),
            ("windows", "windows", ["platforms", "windows-ts"]),
            ("rustfmt", "rustfmt", ["rustfmt"]),
            ("membench", "membench", ["membench"]),
            ("bazel-lock", "bazel-lock", ["bazel-lock"]),
            ("subagent-memory", "subagent-memory", ["natives", "subagent-memory"])):
        r = plan_out(rows=rows)
        check(f"plan: rows={rows} runs its rows and the jobs they need, and no other",
              (r.get("rows"), json.loads(r.get("jobs", "null"))) if isinstance(r, dict) else r, (want_rows, want_jobs))
    r = plan_out(rows="set-root,gv-builtins-uid1000,windows")
    check("plan: the matrices hold only the selected rows' entries",
          (r.get("set"), r.get("gvisor"), r.get("platforms"), r.get("builtins")) if isinstance(r, dict) else r,
          (json.dumps(set_matrix()), json.dumps([m for m in gvisor_matrix() if m["part"] == "builtins"]), "windows", "[]"))
    # The control: the same rows under a workflow whose docs job needs a build that needs the tools.
    fake = os.path.join(d, "fake-workflow.yml")
    open(fake, "w").write("jobs:\n  plan: {}\n  tools:\n    needs: plan\n  build:\n    needs: [plan, tools]\n"
                          "  docs:\n    needs: [plan, build]\n  summary:\n    needs: [plan, tools, build, docs]\n")
    check("plan: the jobs come from the workflow's needs (a docs job that needs a build)",
          plan_rows(["docs"], workflow_jobs(fake))[1:], (["docs"], ["tools", "build", "docs"]))
    # A control must be in the run: a plant or a silent job of a row it does not run fails the plan.
    for rows, silent, plant, ok in (("changelog", "", "docs", False), ("docs", "", "docs", True),
                                    ("docs", "set-root-2", "", False), ("set-root", "set-root-2", "", True),
                                    ("windows", "macos-bash", "", False), ("macos", "macos-bash", "", True),
                                    ("docs", "platforms", "", False), ("windows", "platforms", "", True)):
        r = plan_out(rows=rows, silent=silent, plant=plant)
        check(f"plan: rows={rows} with silent={silent!r} plant={plant!r}",
              (r.get("silent"), r.get("plant")) if isinstance(r, dict) else "does not run" in r and repr(silent or plant) in r,
              (silent, plant) if ok else True)
    check("docs, changelog, rustfmt, membench, builtins-lint, bazel-lock and subagent-memory are job names silent takes",
          {"docs", "changelog", "rustfmt", "membench", "builtins-lint", "bazel-lock", "subagent-memory"}
          <= set(all_job_names()), True)
    # Each plant lands where the job's tool reads it.
    ptree = os.path.join(d, "ptree")
    for what, body in (("docs", "//! pi-shell\n#![allow(x)]\nmod a;\npub mod bash;\npub mod b;\n"),
                       ("changelog", "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- x\n")):
        p = os.path.join(ptree, PLANTS[what][0])
        os.makedirs(os.path.dirname(p), exist_ok=True)
        open(p, "w").write(body)
        with contextlib.redirect_stdout(io.StringIO()):
            cmd_plant(what, ptree)
        check(f"the {what} plant", open(p).read().split("\n")[3:6],
              {"docs": [PLANTS["docs"][1], "pub mod bash;", "pub mod b;"],
               "changelog": ["", PLANTS["changelog"][1], ""]}[what])
    # The membench plant goes just after the line that makes the shell's kernel, at its indent; a file
    # with no such line stops the job (so the control cannot pass quietly).
    p = os.path.join(ptree, PLANTS["membench"][0])
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write("impl Shell {\n\tpub fn create() {\n\t\tlet root = 1;\n\t\tlet mut k = Kernel::new(engine, root);\n\t\tk.rand = 2;\n\t}\n}\n")
    with contextlib.redirect_stdout(io.StringIO()):
        cmd_plant("membench", ptree)
    check("the membench plant", open(p).read().split("\n")[3:6],
          ["\t\tlet mut k = Kernel::new(engine, root);", "\t\t" + PLANTS["membench"][1], "\t\tk.rand = 2;"])
    open(p, "w").write("impl Shell {}\n")
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cmd_plant("membench", ptree)
        stopped_plant = None
    except SystemExit as e:
        stopped_plant = str(e.code)
    check("the membench plant with no place for it", stopped_plant,
          f"::error::{PLANTS['membench'][0]} has no place for the membench plant")
    # The builtins-lint plant: two consts at the end of pi-builtins' library root, after a blank line
    # and a blank line apart, so that rustfmt reads each as a place of its own.
    p = os.path.join(ptree, PLANTS["builtins-lint"][0])
    os.makedirs(os.path.dirname(p), exist_ok=True)
    open(p, "w").write("//! pi-builtins\npub use a::b;")
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_plant("builtins-lint", ptree)
    check("the builtins-lint plant", (open(p).read().split("\n"), buf.getvalue().splitlines()),
          (["//! pi-builtins", "pub use a::b;", "", BUILTINS_LINT_PLANT_LINES[0], "", BUILTINS_LINT_PLANT_LINES[1], ""],
           [f"PLANT builtins-lint: {PLANTS['builtins-lint'][0]}:4: {BUILTINS_LINT_PLANT_LINES[0]}",
            f"PLANT builtins-lint: {PLANTS['builtins-lint'][0]}:6: {BUILTINS_LINT_PLANT_LINES[1]}"]))
    # The bazel-lock plant: one line at the end of the root Cargo.toml, after a last line with no newline too.
    p = os.path.join(ptree, PLANTS["bazel-lock"][0])
    open(p, "w").write("[workspace]\nmembers = []")
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_plant("bazel-lock", ptree)
    check("the bazel-lock plant", (open(p).read(), buf.getvalue()),
          (f"[workspace]\nmembers = []\n{PLANTS['bazel-lock'][1]}\n", f"PLANT bazel-lock: Cargo.toml:3: {PLANTS['bazel-lock'][1]}\n"))
    # A unified diff's first change in each file; a removed line that starts `-- ` is no header.
    dfile = os.path.join(d, "c.diff")
    open(dfile, "w").write("--- a/p/x.md\n+++ b/p/x.md\n@@ -3,5 +3,3 @@\n ## [Unreleased]\n \n-### Planted\n--- dashes\n"
                           " ## [1.0.0]\n@@ -20,2 +18,1 @@\n a\n-b\n--- a/p/y.md\n+++ b/p/y.md\n@@ -1 +1 @@\n-old\n+new\n")
    check("changed_lines", changed_lines(dfile), {"p/x.md": (5, ["-### Planted", "--- dashes"]), "p/y.md": (1, ["-old", "+new"])})
    # The summary: a docs or changelog job that reports nothing is UNKNOWN, and so is its row; a
    # planted run says whether its control caught the plant.
    res2, build2 = os.path.join(d, "res2"), os.path.join(d, "build2")
    os.makedirs(res2)
    os.makedirs(build2)
    json.dump(meta, open(os.path.join(build2, "binaries-metadata.json"), "w"))
    known2 = os.path.join(d, "known2.txt")
    open(known2, "w").write("# none\n")
    for i, (row, unit, who) in enumerate(expected_units(build2)[0]):
        json.dump(result(row, unit, who, "PASS", 0, 1, passed=1), open(os.path.join(res2, f"{i}.json"), "w"))

    def summary2(drop=(), plant_env="", rows_env=None, known_path=None, rust_env="rust_test=success rust_test_macos=success"):
        """cmd_summary on res2; with rows_env, rust_env as SC_ROWS, SC_RUST_TESTS (None: unset). Its verdict line is in vfile."""
        for k in drop:
            os.remove(os.path.join(res2, k))
        if os.path.exists(vfile):
            os.remove(vfile)
        env = dict(SC_PLANT=plant_env, SC_VERDICT=vfile, SC_ROWS=rows_env, SC_RUST_TESTS=rust_env)
        kept_env = {k: os.environ.get(k) for k in env}
        for k, v in env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                rc2 = cmd_summary(res2, build2, known_path or known2)
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        return rc2, buf.getvalue()

    vfile = os.path.join(d, "verdict.json")

    def verdict_record():
        return json.load(open(vfile)) if os.path.exists(vfile) else {}

    # parse_docs on cargo's own JSON lines, cut to the fields it reads: run 45370356750 (85936bf7),
    # run 45370374136 (plant=docs), and cargo doc of a crate that imports a crate that does not exist.
    planted = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"error","code":{"code":'
               '"rustdoc::broken_intra_doc_links"},"message":"unresolved link to `NoSuchItemPlanted`","spans":[{"file_name":'
               '"crates/pi-shell/src/lib.rs","line_start":36,"column_start":1,"is_primary":true,"label":null}],"rendered":'
               '"error: unresolved link to `NoSuchItemPlanted`"}}')
    tg = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"error","code":{"code":'
          '"rustdoc::broken_intra_doc_links"},"message":"unresolved link to `TERM_GRACE`","spans":[{"file_name":'
          '"crates/pi-shell/src/session.rs","line_start":%d,"column_start":%d,"is_primary":true,"label":'
          '"no item named `TERM_GRACE` in scope"}],"rendered":"error: unresolved link to `TERM_GRACE`"}}')
    nameddir = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"error","code":{"code":'
                '"rustdoc::broken_intra_doc_links"},"message":"unresolved link to `crate::bash::vm::zsh::nameddir`","spans":'
                '[{"file_name":"crates/pi-shell/src/bash/store.rs","line_start":1243,"column_start":9,"is_primary":true,'
                '"label":"no item named `zsh` in module `vm`"}],"rendered":"error: unresolved link to '
                '`crate::bash::vm::zsh::nameddir`"}}')
    private_warning = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"warning","code":{"code":'
                       '"rustdoc::private_intra_doc_links"},"message":"public documentation for `value` links to private '
                       'item `ASSIGN_PREVIEW_BYTES`","spans":[{"file_name":"crates/pi-shell/src/bash/event.rs","line_start":'
                       '812,"column_start":23,"is_primary":true,"label":"this item is private"}],"rendered":"warning: public '
                       'documentation for `value` links to private item `ASSIGN_PREVIEW_BYTES`"}}')
    e0432 = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"error","code":{"code":"E0432"},'
             '"message":"unresolved import `nosuch`","spans":[{"file_name":"src/lib.rs","line_start":1,"column_start":5,'
             '"is_primary":true,"label":"use of unresolved module or unlinked crate `nosuch`"}],"rendered":'
             '"error[E0432]: unresolved import `nosuch`"}}')
    note_e0432 = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"failure-note","code":null,'
                  '"message":"For more information about this error, try `rustc --explain E0432`.","spans":[],"rendered":'
                  '"For more information about this error, try `rustc --explain E0432`."}}')
    artifact = '{"reason":"compiler-artifact","target":{"name":"clean","kind":["lib"]}}'
    finished_no, finished_yes = '{"reason":"build-finished","success":false}', '{"reason":"build-finished","success":true}'

    def docs(lines, code):
        p = os.path.join(d, "docs.jsonl")
        open(p, "w").write("\n".join(lines) + "\n")
        r = parse_docs("public", p, os.path.join(d, "docs-absent.log"), code, 1)
        return r["status"], r["failures"], r["note"]

    pl = "crates/pi-shell/src/lib.rs:36:1: unresolved link to 'NoSuchItemPlanted'"
    tg40 = "crates/pi-shell/src/session.rs:40:27: unresolved link to 'TERM_GRACE' (no item named 'TERM_GRACE' in scope)"
    tg42 = "crates/pi-shell/src/session.rs:42:46: unresolved link to 'TERM_GRACE' (no item named 'TERM_GRACE' in scope)"
    nd = ("crates/pi-shell/src/bash/store.rs:1243:9: unresolved link to 'crate::bash::vm::zsh::nameddir' "
          "(no item named 'zsh' in module 'vm')")
    check("docs: the planted link", docs([planted, finished_no], "101"),
          ("FAIL", [pl], "1 broken intra-doc link(s), to 1 distinct target(s)"))
    check("docs: two links, and a warning of another lint", docs([private_warning, tg % (40, 27), nameddir, finished_no], "101"),
          ("FAIL", [tg40, nd], "2 broken intra-doc link(s), to 2 distinct target(s)"))
    check("docs: one target linked twice", docs([tg % (40, 27), tg % (42, 46), finished_no], "101"),
          ("FAIL", [tg40, tg42], "2 broken intra-doc link(s), to 1 distinct target(s)"))
    # The lint's other form in the private build of run 45442475434: a link that names two items.
    ambiguous = ('{"reason":"compiler-message","package_id":"pi-shell","message":{"level":"error","code":{"code":'
                 '"rustdoc::broken_intra_doc_links"},"message":"`deref` is both a function and a macro","spans":[{"file_name":'
                 '"crates/pi-shell/src/bash/vm/state.rs","line_start":310,"column_start":26,"is_primary":true,"label":'
                 '"ambiguous link"}],"rendered":"error: `deref` is both a function and a macro"}}')
    check("docs: an ambiguous link", docs([ambiguous, finished_no], "101")[:2],
          ("FAIL", ["crates/pi-shell/src/bash/vm/state.rs:310:26: 'deref' is both a function and a macro (ambiguous link)"]))
    check("docs: another error", docs([e0432, note_e0432, finished_no], "101"),
          ("UNKNOWN", [], "exit 101, and no broken-link error: error[E0432]: unresolved import `nosuch`"))
    check("docs: clean", docs([artifact, finished_yes], "0")[:2], ("PASS", []))
    check("docs: exit 0 with no build-finished", docs([artifact], "0")[0], "UNKNOWN")
    check("docs: the time bound", docs([planted], "124")[0], "UNKNOWN")
    check("docs: no output", parse_docs("private", os.path.join(d, "absent.jsonl"), "x", "0", 1)["status"], "UNKNOWN")
    # parse_changelog on fix-changelogs.ts's own output: run 45370388127 (plant=changelog on 85936bf7)
    # with its diff of the planted file; the tool at 85936bf7 on a clean tagged repository, with an
    # argument it does not take, and outside a repository (git exits 128).
    six = ("Fixed 6 changelog(s) since v18.18.6-sami.20261123-214229 (check, not written):\n"
           + "".join(f"  packages/{p}/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released "
                     f"duplicate(s), {e} removed empty heading(s){c}\n"
                     for p, e, c in (("agent", 0, ""), ("ai", 0, ", 18 collapsed release(s)"), ("browser-relay", 1, ""),
                                     ("coding-agent", 0, ", 9 collapsed release(s)"), ("natives", 0, ""),
                                     ("tui", 0, ", 5 collapsed release(s)"))))
    relay_diff = ("--- a/packages/browser-relay/CHANGELOG.md\n+++ b/packages/browser-relay/CHANGELOG.md\n@@ -2,8 +2,6 @@\n"
                  " \n ## [Unreleased]\n \n-### Planted empty heading\n-\n ## [18.18.2] - 2026-11-08\n \n ### Added\n")

    def clog(text, code, diff_text="", write_exit="0"):
        lp, dp = os.path.join(d, "changelog.log"), os.path.join(d, "changelog.diff")
        open(lp, "w").write(text)
        open(dp, "w").write(diff_text)
        return parse_changelog(lp, code, 1, "14", dp, write_exit)

    r = clog(six, "1", relay_diff)
    check("changelog: the planted heading", (r["status"], r["passed"], r["failed"], r["note"], r["failures"][2:3]),
          ("FAIL", 8, 6, "6 of 14 CHANGELOGs would be rewritten (since v18.18.6-sami.20261123-214229)",
           ["packages/browser-relay/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released "
            "duplicate(s), 1 removed empty heading(s); from line 5: -### Planted empty heading | -"]))
    check("changelog: a file the write run left unchanged", r["failures"][:1] and r["failures"][0].endswith(
          "; the write run left it unchanged"), True)
    r = clog(six, "1", "", "1")
    check("changelog: the write run failed", (r["status"], r["failures"][2:3]), ("FAIL", [
          "packages/browser-relay/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released "
          "duplicate(s), 1 removed empty heading(s); the write run failed (exit 1)"]))
    check("changelog: a list shorter than its count", clog(six.rsplit("  packages/tui", 1)[0], "1")["status"], "UNKNOWN")
    r = clog("Changelogs already clean since v1.0.0.\n", "0")
    check("changelog: clean", (r["status"], r["passed"], r["note"]), ("PASS", 14, "14 CHANGELOGs, clean since v1.0.0"))
    check("changelog: exit 0 with no clean line", clog("", "0")["status"], "UNKNOWN")
    check("changelog: an argument the tool does not take", (clog("Unknown argument: --bogus\n", "1")["status"],
          clog("Unknown argument: --bogus\n", "1")["note"]), ("UNKNOWN", "exit 1: Unknown argument: --bogus"))
    check("changelog: git failed", clog("Failed with exit code 128\n", "1")["note"], "exit 1: Failed with exit code 128")
    check("changelog: the time bound", clog(six, "124")["note"], "exit 124: the time bound or a signal ended it")
    # An internal compiler error: the level rustc's JSON gives one (rustc_errors Level::Bug).
    ice = json.dumps({"reason": "compiler-message", "package_id": "pi-shell", "message": {
        "level": "error: internal compiler error", "code": None, "message": "unexpected panic", "spans": [],
        "rendered": "error: internal compiler error: unexpected panic"}})
    check("docs: a link and an internal compiler error", docs([planted, ice, finished_no], "101"),
          ("FAIL", [pl], "1 broken intra-doc link(s), to 1 distinct target(s); and 1 other error(s), the first: "
                         "error: internal compiler error: unexpected panic"))
    check("docs: an internal compiler error alone", docs([ice, finished_no], "101"),
          ("UNKNOWN", [], "exit 101, and no broken-link error: error: internal compiler error: unexpected panic"))
    # The summary with these rows: the docs row's two units, each planted run's verdict, and a docs or
    # changelog job that reports nothing.
    docs_i = {json.load(open(os.path.join(res2, f)))["unit"]: f for f in os.listdir(res2)
              if json.load(open(os.path.join(res2, f)))["row"] == "docs"}
    log_i = [f for f in os.listdir(res2) if json.load(open(os.path.join(res2, f)))["row"] == "changelog"]
    check("the docs row's units", sorted(docs_i), ["private", "public"])
    docs_i = {u: docs_i.get(u, f"docs-{u}.json") for u in ("public", "private")}
    rc, out = summary2()
    check("summary: docs and changelog rows pass", ("| rustdoc intra-doc links (pi-shell) | **PASS** | 2 / 0 / 0 / 0 |" in out,
          "| CHANGELOG format (fix-changelogs --check) | **PASS** | 1 / 0 / 0 / 0 |" in out, rc), (True, True, 0))
    # A subset run: each row it did not run reads NOT RUN (never PASS, never absent), its top says it
    # covered a subset, and its verdict line names the rows that ran, those that did not, and the
    # verdict over the first.
    all_titles = ROWS + RUST_JOBS
    ran = ("docs", "changelog")
    rc, out = summary2(rows_env="docs,changelog", rust_env="rust_test=skipped rust_test_macos=skipped")
    check("summary: each row a subset run did not run reads NOT RUN",
          [k for t, k in all_titles if (f"| {t} | **NOT RUN** | - | - | - |" in out) == (k in ran)], [])
    check("summary: only the rows a subset run ran read PASS",
          [k for t, k in all_titles if f"| {t} | **PASS** |" in out], list(ran))
    check("summary: a subset run says so at its top, and passes over the rows it ran",
          (f"**A subset of the rows**: 2 of {len(ROW_KEYS)} rows ran (docs, changelog); the other {len(ROW_KEYS) - 2} read NOT RUN." in out, rc),
          (True, 0))
    rec = verdict_record()
    check("summary: a subset run's verdict line",
          (out.splitlines()[2:3] == [f"sami-checks verdict: `{json.dumps(rec, separators=(',', ':'))}`"],
           {k: rec.get(k) for k in ("verdict", "subset", "rows_run", "rows_not_run", "plant", "plant_caught")},
           rec.get("rows", {}).get("docs"), rec.get("rows", {}).get("set-runner"), rec.get("rows", {}).get("rust_test_macos")),
          (True, {"verdict": "PASS", "subset": True, "rows_run": list(ran), "rows_not_run": [k for k in ROW_KEYS if k not in ran],
                  "plant": None, "plant_caught": None}, "PASS", "NOT RUN", "NOT RUN"))
    rc, out = summary2(rust_env="rust_test=success rust_test_macos=success")
    rec = verdict_record()
    check("summary: a run of every row has no NOT RUN row and is no subset",
          ("NOT RUN" in out, "A subset of the rows" in out, rec.get("verdict"), rec.get("subset"), rec.get("rows_not_run"),
           rec.get("rows_run") == list(ROW_KEYS), list(rec.get("rows", {})) == list(ROW_KEYS), rc),
          (False, False, "PASS", False, [], True, True, 0))
    # The Rust rows without their jobs' conclusions: each selected one reads UNKNOWN, never absent.
    rc, out = summary2(rows_env="rust_test,rust_test_macos", rust_env=None)
    rec = verdict_record()
    check("summary: a selected Rust row with no conclusion reads UNKNOWN",
          (rec.get("verdict"), rec.get("rows_run"), {k: rec.get("rows", {}).get(k) for k in ("rust_test", "rust_test_macos")}, rc),
          ("UNKNOWN", ["rust_test", "rust_test_macos"], {"rust_test": "UNKNOWN", "rust_test_macos": "UNKNOWN"}, 2))
    rc, out = summary2(rust_env=None)
    rec = verdict_record()
    check("summary: a run of every row with no Rust conclusion is UNKNOWN, each row named",
          (rec.get("verdict"), list(rec.get("rows", {})) == list(ROW_KEYS), rc), ("UNKNOWN", True, 2))
    rc, out = summary2(rows_env="docs", plant_env="docs")
    rec = verdict_record()
    check("summary: a planted subset run fails, and its verdict line says whether the control caught the plant",
          tuple(rec.get(k) for k in ("verdict", "subset", "rows_run", "plant", "plant_caught")) + (rc,),
          ("FAIL", True, ["docs"], "docs", False, 1))
    # A known-failure entry of a row the run did not run is not listed for removal: its unit did not report.
    set_unit = next(e for e in expected_units(build2)[0] if e[0] == "set-runner")
    known3 = os.path.join(d, "known3.txt")
    open(known3, "w").write(f"set-runner\trunner\t{set_unit[1]}\tno::such_test\tgone from the tree\n")
    rc, out = summary2(known_path=known3)
    check("summary: a known entry whose test is gone is listed (the control)", ("`no::such_test`: no longer in its unit" in out, rc), (True, 1))
    rc, out = summary2(known_path=known3, rows_env="docs,changelog")
    check("summary: a known entry of a row the run did not run is not listed", ("no::such_test" in out, rc), (False, 0))
    rc, out = summary2(plant_env="docs")
    check("summary: a planted docs run whose row passed", ("**Planted run (`plant=docs`)**" in out,
          "**THE CONTROL FAILED**: the row reads PASS, and these units do not read FAIL naming `NoSuchItemPlanted`: "
          "`public`, `private`." in out, rc), (True, True, 1))
    # On the real tree the row fails without the plant (run 45442475434: 21 and 46 links), so a FAIL
    # that does not name the plant must read as a control that failed.
    for u in ("public", "private"):
        json.dump(result("docs", u, "runner", "FAIL", "101", 1, 0, 1, failures=[tg40]), open(os.path.join(res2, docs_i[u]), "w"))
    rc, out = summary2(plant_env="docs")
    check("summary: a planted docs run whose units fail without naming the plant",
          ("**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `NoSuchItemPlanted`: "
           "`public`, `private`." in out, rc), (True, 1))
    json.dump(result("docs", "public", "runner", "FAIL", "101", 1, 0, 1, failures=[pl]), open(os.path.join(res2, docs_i["public"]), "w"))
    rc, out = summary2(plant_env="docs")
    check("summary: a planted docs run that only one unit names",
          ("| rustdoc intra-doc links (pi-shell) | **FAIL** | 0 / 0 / 2 / 0 |" in out,
           "**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `NoSuchItemPlanted`: `private`." in out,
           rc), (True, True, 1))
    json.dump(result("docs", "private", "runner", "FAIL", "101", 1, 0, 2, failures=[pl, tg40]),
              open(os.path.join(res2, docs_i["private"]), "w"))
    rc, out = summary2(plant_env="docs")
    check("summary: a planted docs run that both units name",
          ("The control caught it: the row reads FAIL, and each of its units (`public`, `private`) names `NoSuchItemPlanted`." in out,
           f"`private` (runner): FAILED `{tg40}`: **NEW**" in out, rc), (True, True, 1))
    six_r = clog(six, "1", relay_diff)
    json.dump(dict(six_r, failures=[f for f in six_r["failures"] if "browser-relay" not in f]), open(os.path.join(res2, log_i[0]), "w"))
    rc, out = summary2(plant_env="changelog")
    check("summary: a planted changelog run whose row fails without naming the plant",
          ("**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `Planted empty heading`: "
           "`changelogs`." in out, rc), (True, 1))
    json.dump(six_r, open(os.path.join(res2, log_i[0]), "w"))
    rc, out = summary2(plant_env="changelog")
    check("summary: a planted changelog run that names the plant",
          ("The control caught it: the row reads FAIL, and each of its units (`changelogs`) names `Planted empty heading`." in out,
           rc), (True, 1))
    # The rustfmt plant: each workspace's unit must name it, and the summary names its place in words.
    fmt_files = {json.load(open(os.path.join(res2, f)))["unit"]: f for f in os.listdir(res2)
                 if json.load(open(os.path.join(res2, f)))["row"] == "rustfmt"}
    check("the rustfmt row's units", sorted(fmt_files), sorted(fmt_ws))
    planted_fmt = "crates/pi-ast/src/lib.rs:90: fn sc_rustfmt_plant(){}"
    for u, f in fmt_files.items():
        json.dump(result("rustfmt", u, "runner", "FAIL", "1", 1, 0, 1, failures=[planted_fmt]), open(os.path.join(res2, f), "w"))
    rc, out = summary2(rows_env="rustfmt", plant_env="rustfmt")
    check("summary: a planted rustfmt run that each workspace names",
          ("added `` fn sc_rustfmt_plant(){} `` to the first target root of each cargo workspace the row checks before it ran. "
           "The control caught it" in out, rc), (True, 1))
    json.dump(result("rustfmt", fmt_ws[-1], "runner", "PASS", "0", 1, 2), open(os.path.join(res2, fmt_files[fmt_ws[-1]]), "w"))
    rc, out = summary2(rows_env="rustfmt", plant_env="rustfmt")
    check("summary: a planted rustfmt run that one workspace does not name",
          (f"**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `sc_rustfmt_plant`: `{fmt_ws[-1]}`." in out,
           rc), (True, 1))
    for u, f in fmt_files.items():
        json.dump(result("rustfmt", u, "runner", "PASS", "0", 1, 2), open(os.path.join(res2, f), "w"))
    # A workspace whose every place is upstream's own reads KNOWN, the row too, and each place is listed.
    upstream_place = "sdk/rust/omp-rpc/src/client.rs:479: // Host tool and URI frames were consumed above; only malformed ones get here."
    json.dump(dict(result("rustfmt", fmt_ws[-1], "runner", "KNOWN", "1", 1, 0, 0), upstream_places=[upstream_place],
                   upstream_base="9058ab9d229663e229e2867824ba6df6f21e9e59"), open(os.path.join(res2, fmt_files[fmt_ws[-1]]), "w"))
    rc, out = summary2(rows_env="rustfmt")
    check("summary: upstream's own rustfmt places read KNOWN, each listed with the base",
          (f"| rustfmt: cargo fmt --check, per cargo workspace | **KNOWN** | {len(fmt_ws) - 1} / 1 / 0 / 0 |" in out,
           f"`{fmt_ws[-1]}` (runner): KNOWN `{upstream_place}`: upstream's own: the same run fails at the upstream base `9058ab9d2296` "
           "on lines the fork left as they are"
           in out, rc), (True, True, 0))
    json.dump(result("rustfmt", fmt_ws[-1], "runner", "PASS", "0", 1, 2), open(os.path.join(res2, fmt_files[fmt_ws[-1]]), "w"))
    # The builtins-lint row: a planted run must find each unit FAIL naming its own plant; a unit that
    # counts its findings lists the first of each kind among the details, and counts them all by lint
    # and by file in a section of its own.
    bl_files = {json.load(open(os.path.join(res2, f)))["unit"]: f for f in os.listdir(res2)
                if json.load(open(os.path.join(res2, f)))["row"] == "builtins-lint"}
    check("the builtins-lint row's units", sorted(bl_files), sorted(BUILTINS_LINT_UNITS))
    bl_title = next(t for t, k in ROWS if k == "builtins-lint")
    rsync_a, lib_rs = "crates/pi-builtins/src/rsync/a.rs", "crates/pi-builtins/src/lib.rs"
    many = [f"{rsync_a}:{i}:1: clippy::doc_markdown: item in documentation is missing backticks" for i in range(1, 31)]
    clip_planted = f"{lib_rs}:256:43: clippy::redundant_static_lifetimes: constants have by default a 'static lifetime ({BUILTINS_LINT_PLANT_LINES[0]})"
    fmt_planted = f"{lib_rs}:258: {BUILTINS_LINT_PLANT_LINES[1]}"

    def bl_result(unit, failures, known=(), mine_keys=(), known_keys=()):
        return dict(result("builtins-lint", unit, "runner", "FAIL" if failures else "KNOWN", "0", 1, 0, len(failures), failures=failures,
                           note=f"{len(failures)} a fork change's, {len(known)} upstream's own"),
                    upstream_places=list(known), unsorted_places=[], upstream_base=bsha, breakdown=lint_breakdown(list(mine_keys), list(known_keys), []))

    json.dump(bl_result("clippy", many + [clip_planted], ["k1", "k2"], [(rsync_a, "clippy::doc_markdown")] * 30
                        + [(lib_rs, "clippy::redundant_static_lifetimes")], [("crates/pi-builtins/src/cp.rs", "clippy::x")] * 2),
              open(os.path.join(res2, bl_files["clippy"]), "w"))
    json.dump(bl_result("rustfmt", [fmt_planted], (), [(lib_rs, None)]), open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint", plant_env="builtins-lint")
    check("summary: a planted builtins-lint run that each unit names (the clippy unit past its listed failures)",
          (f"The control caught it: the row reads FAIL, and each of its units (`clippy`, `rustfmt`) names `{BUILTINS_LINT_PLANT}`." in out,
           out.count(f"(runner): FAILED `{rsync_a}:"), "`clippy` (runner): and 6 more FAILED (the section below" in out,
           f"### {bl_title}: `clippy` read FAIL" in out, "| `clippy::doc_markdown` | 30 | 0 | 0 |" in out,
           "| `crates/pi-builtins/src/cp.rs` | 0 | 2 | 0 |" in out, f"| `{lib_rs}` | 1 | 0 | 0 |" in out, rc),
          (True, LISTED_PER_KIND, True, True, True, True, True, 1))
    json.dump(bl_result("rustfmt", [f"{lib_rs}:12: fn x(){{}}"], (), [(lib_rs, None)]), open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint", plant_env="builtins-lint")
    check("summary: a planted builtins-lint run whose rustfmt unit does not name the plant",
          (f"**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `{BUILTINS_LINT_PLANT}`: `rustfmt`." in out, rc),
          (True, 1))
    json.dump(bl_result("clippy", [], ["k1"], (), [("crates/pi-builtins/src/cp.rs", "clippy::x")]), open(os.path.join(res2, bl_files["clippy"]), "w"))
    json.dump(dict(result("builtins-lint", "rustfmt", "runner", "PASS", "0", 1, 1), upstream_places=[], unsorted_places=[], upstream_base=""),
              open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint")
    check("summary: a builtins-lint row whose findings are each upstream's own reads KNOWN",
          (f"| {bl_title} | **KNOWN** | 1 / 1 / 0 / 0 |" in out, rc), (True, 0))
    # A builtins-lint entry names a range of lines of a file in one unit: a fork place in it reads
    # KNOWN with its reason, and one a line past it NEW; a range that holds no fork place of its
    # unit is listed for removal; an entry on the other unit holds none of this unit's places.
    rm_rs = "crates/pi-builtins/src/rm.rs"
    why_bl = "upstream block not rustfmt-formatted; formatting the fork line re-indents 3 upstream lines"
    known_bl = os.path.join(d, "known-bl.txt")
    open(known_bl, "w").write(f"builtins-lint\trunner\trustfmt\t{rm_rs}:100-200\t{why_bl}\n")
    in_range, past_range = f"{rm_rs}:200: fn y(){{}}", f"{rm_rs}:201: fn z(){{}}"
    json.dump(bl_result("rustfmt", [in_range], (), [(rm_rs, None)]), open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint", known_path=known_bl)
    check("summary: a builtins-lint place inside a listed range reads KNOWN",
          (f"| {bl_title} | **KNOWN** | 0 / 2 / 0 / 0 |" in out, f"FAILED `{in_range}`: KNOWN ({why_bl})" in out, rc), (True, True, 0))
    json.dump(bl_result("rustfmt", [in_range, past_range], (), [(rm_rs, None)] * 2), open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint", known_path=known_bl)
    check("summary: a builtins-lint place a line past a listed range is NEW",
          (f"| {bl_title} | **FAIL** | 0 / 1 / 1 / 0 |" in out, f"FAILED `{past_range}`: **NEW**" in out,
           f"FAILED `{in_range}`: KNOWN ({why_bl})" in out, rc), (True, True, True, 1))
    json.dump(dict(result("builtins-lint", "rustfmt", "runner", "PASS", "0", 1, 1), upstream_places=[], unsorted_places=[], upstream_base=""),
              open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint", known_path=known_bl)
    check("summary: a builtins-lint range that holds no fork place is listed for removal",
          (f"- `rustfmt` (runner) `{rm_rs}:100-200`: holds no fork place of its unit (listed for: {why_bl})" in out, rc), (True, 1))
    open(known_bl, "w").write(f"builtins-lint\trunner\tclippy\t{rm_rs}:100-200\t{why_bl}\n")
    clippy_in = f"{rm_rs}:150:5: clippy::x: y"
    json.dump(bl_result("clippy", [clippy_in], (), [(rm_rs, "clippy::x")]), open(os.path.join(res2, bl_files["clippy"]), "w"))
    json.dump(bl_result("rustfmt", [in_range], (), [(rm_rs, None)]), open(os.path.join(res2, bl_files["rustfmt"]), "w"))
    rc, out = summary2(rows_env="builtins-lint", known_path=known_bl)
    check("summary: a builtins-lint range holds places of its own unit only",
          (f"`rustfmt` (runner): FAILED `{in_range}`: **NEW**" in out, f"`clippy` (runner): FAILED `{clippy_in}`: KNOWN ({why_bl})" in out,
           f"| {bl_title} | **FAIL** | 0 / 1 / 1 / 0 |" in out, rc), (True, True, True, 1))
    for u, f in bl_files.items():
        json.dump(result("builtins-lint", u, "runner", "PASS", "0", 1, 1), open(os.path.join(res2, f), "w"))
    # The clippy row: a crate that did not lint every unit names each one UNKNOWN beside the finding
    # it read; one whose every failure is known reads UNKNOWN, not KNOWN, beside a unit not linted.
    clippy_title = next(t for t, k in ROWS if k == "clippy")
    vfs_file = next(f for f in os.listdir(res2) if f.endswith(".json")
                    and (json.load(open(os.path.join(res2, f)))["row"], json.load(open(os.path.join(res2, f)))["unit"]) == ("clippy", "pi-vfs"))
    json.dump(lib_stopped, open(os.path.join(res2, vfs_file), "w"))
    rc, out = summary2(rows_env="clippy")
    check("summary: a clippy crate whose lib stopped names its finding FAILED and each unit it did not lint UNKNOWN",
          (f"| {clippy_title} | **FAIL** | 5 / 0 / 1 / 0 |" in out,
           f"`pi-vfs` (runner): FAILED `crates/pi-vfs/src/lib.rs:12: clippy::too_long_first_doc_paragraph: {long_doc}`" in out,
           f'`pi-vfs` (runner): UNKNOWN: 3 unit(s) not linted, so their findings are not known: {skipped}: `bin "vb" test`, '
           '`test "ta"`, `test "tb"`' in out, "fewer here than in the clippy baseline" in out, rc), (True, True, True, False, 1))
    known_c = write("known-clippy.txt", f"clippy\trunner\tpi-vfs\tcrates/pi-vfs/src/lib.rs:12: clippy::too_long_first_doc_paragraph: "
                                        f"{long_doc}\tbeing fixed\n")
    rc, out = summary2(rows_env="clippy", known_path=known_c)
    check("summary: a clippy crate whose every failure is known reads UNKNOWN beside units it did not lint",
          (f"| {clippy_title} | **UNKNOWN** | 5 / 0 / 0 / 1 |" in out,
           "`pi-vfs` (runner): UNKNOWN: every failure is known, but 3 unit(s) of the crate were not linted, each named below" in out),
          (True, True))
    json.dump(result("clippy", "pi-vfs", "runner", "PASS", "0", 1, 1), open(os.path.join(res2, vfs_file), "w"))
    # The memory bench: a planted run names the shell line, and the summary lists every line it printed.
    mb_file = next(f for f in os.listdir(res2) if json.load(open(os.path.join(res2, f)))["row"] == "membench")
    planted_mb = mb([shell_miss, vproc_ok] + others, 0)
    json.dump(dict(result("membench", MEMBENCH_UNIT, "runner", "FAIL", "0", 61, 1, 1, failures=planted_mb[1], note=planted_mb[2]),
                   bench_lines=[line.replace("`", "'") for line in [shell_miss, vproc_ok] + others]),
              open(os.path.join(res2, mb_file), "w"))
    rc, out = summary2(rows_env="membench", plant_env="membench")
    check("summary: a planted membench run whose shell line reads MISS",
          (f"added `` {PLANTS['membench'][1]} `` to `{PLANTS['membench'][0]}` before it ran. The control caught it: the row reads "
           f"FAIL, and each of its units (`{MEMBENCH_UNIT}`) names `memory shell:`." in out,
           f"### pi-shell memory bench, release (benches/memory.rs: its PASS/MISS targets): `{MEMBENCH_UNIT}` read FAIL, exit 0" in out,
           "1 of 2 target(s) PASS, 1 MISS; exit 0" in out,
           "- `memory sizes: Vproc 512 B, Frame 128 B`" in out, rc), (True, True, True, True, 1))
    vproc_miss = vproc_ok.replace("PASS", "MISS")
    json.dump(dict(result("membench", MEMBENCH_UNIT, "runner", "FAIL", "0", 61, 1, 1, failures=[vproc_miss]), bench_lines=[]),
              open(os.path.join(res2, mb_file), "w"))
    rc, out = summary2(rows_env="membench", plant_env="membench")
    check("summary: a planted membench run whose MISS is not the shell line",
          (f"**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `memory shell:`: `{MEMBENCH_UNIT}`." in out,
           rc), (True, 1))
    # The job uploads cargo's message stream beside the result: as .jsonl the summary does not read it
    # as a unit's result (as .json, one message is a dict with no row, and the summary stops).
    mb_logs = os.path.join(res2, "logs")
    os.makedirs(mb_logs, exist_ok=True)
    cargo_msg = json.dumps({"reason": "build-finished", "success": False}) + "\n"
    json.dump(dict(pr, bench_lines=pr["bench_lines"]), open(os.path.join(res2, mb_file), "w"))
    open(os.path.join(mb_logs, "membench-build.jsonl"), "w").write(cargo_msg)
    rc, out = summary2(rows_env="membench")
    check("summary: cargo's stream uploaded as .jsonl, and the bench's stderr listed",
          ("| pi-shell memory bench, release (benches/memory.rs: its PASS/MISS targets) | **FAIL** |" in out,
           "Its stderr:" in out, "- `  left: 271`" in out, "- `assertion 'left == right' failed: every idle vproc holds its task`" in out),
          (True, True, True, True))
    os.rename(os.path.join(mb_logs, "membench-build.jsonl"), os.path.join(mb_logs, "membench-build.json"))
    try:
        summary2(rows_env="membench")
        as_json = "read"
    except (KeyError, TypeError) as e:
        as_json = type(e).__name__
    check("summary: the same stream as .json is read as a result (why the job names it .jsonl)", as_json, "KeyError")
    shutil.rmtree(mb_logs)
    json.dump(result("membench", MEMBENCH_UNIT, "runner", "PASS", "0", 1, 2), open(os.path.join(res2, mb_file), "w"))
    # The bazel-lock row: a planted run must find its one unit FAIL naming the planted Cargo.toml; a FAIL
    # that names only other files (a tree already stale elsewhere) is a control that failed.
    blk = next(f for f in os.listdir(res2) if json.load(open(os.path.join(res2, f)))["row"] == "bazel-lock")
    blk_title = next(t for t, k in ROWS if k == "bazel-lock")
    planted_lock = f"@@//Cargo.toml: the lock records sha256 {a64[:12]}, the file is {b64[:12]}; Bazel names it"
    json.dump(result("bazel-lock", BAZEL_LOCK_UNIT, "runner", "FAIL", "8", 9, 18, 1, failures=[planted_lock]),
              open(os.path.join(res2, blk), "w"))
    rc, out = summary2(rows_env="bazel-lock", plant_env="bazel-lock")
    check("summary: a planted bazel-lock run whose unit names the planted Cargo.toml",
          (f"added `` {PLANTS['bazel-lock'][1]} `` to `Cargo.toml` before it ran. The control caught it: the row reads FAIL, and "
           f"each of its units (`{BAZEL_LOCK_UNIT}`) names `@@//Cargo.toml:`." in out,
           f"| {blk_title} | **FAIL** | 0 / 0 / 1 / 0 |" in out, f"`{BAZEL_LOCK_UNIT}` (runner): FAILED `{planted_lock}`" in out, rc),
          (True, True, True, 1))
    json.dump(result("bazel-lock", BAZEL_LOCK_UNIT, "runner", "FAIL", "8", 9, 17, 2,
                     failures=[f"@@//Cargo.lock: the lock records sha256 {a64[:12]}, the file is {b64[:12]}; Bazel names it",
                               f"@@//crates/pi-shell/Cargo.toml: the lock records sha256 {a64[:12]}, the file is {c64[:12]}"]),
              open(os.path.join(res2, blk), "w"))
    rc, out = summary2(rows_env="bazel-lock", plant_env="bazel-lock")
    check("summary: a planted bazel-lock run whose failures name other Cargo files only",
          (f"**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `@@//Cargo.toml:`: "
           f"`{BAZEL_LOCK_UNIT}`." in out, rc), (True, 1))
    json.dump(result("bazel-lock", BAZEL_LOCK_UNIT, "runner", "PASS", "0", 1, 19), open(os.path.join(res2, blk), "w"))
    rc, out = summary2(drop=[f for f in docs_i.values() if os.path.exists(os.path.join(res2, f))] + log_i)
    check("summary: no docs or changelog result", ("| rustdoc intra-doc links (pi-shell) | **UNKNOWN** | 0 / 0 / 0 / 2 |" in out,
          "| CHANGELOG format (fix-changelogs --check) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out,
          "`public` (runner): UNKNOWN: no result" in out, "`private` (runner): UNKNOWN: no result" in out,
          "`changelogs` (runner): UNKNOWN: no result" in out, rc), (True, True, True, True, True, 2))
    # A row reads the same in a run of that row alone as in a run of every row of the same commit. The
    # summary step is run as the workflow runs it, on the results the planned rows' jobs upload: each
    # row's unit results, the passing tests' output of each row that has some (TEST_OUTPUT_ROWS), and
    # the skip prints row's run-time unit (sc.py skip-lines) computed on what is there. Among the rows:
    # a failed set unit, an UNKNOWN workspace unit, the docs and changelog rows with no result, and a
    # failed Rust job, beside passing rows. Each row's subset is what the plan runs for it.
    for i, f in enumerate(sorted(os.listdir(res2))):
        r = json.load(open(os.path.join(res2, f)))
        if r["row"] == "set-runner" and i % 2 == 0:
            json.dump(dict(r, status="FAIL", failed=1, failures=["x::y"]), open(os.path.join(res2, f), "w"))
        elif r["row"] == "workspace":
            json.dump(dict(r, status="UNKNOWN", note="the time bound ended it"), open(os.path.join(res2, f), "w"))
        elif (r["row"], r["unit"]) == ("skipforms", "runtime"):
            os.remove(os.path.join(res2, f))
    # A test that skipped itself as one user and passed as the other, on the same runtime: covered, so
    # its unit passes, but only where the other user's row ran too.
    for skipper, passer in (("set-runner", "set-root"), ("lib4", "set-root"), ("gv-set-uid1000", "gv-set-root"),
                            ("gv-lib4-root", "gv-set-uid1000"), ("gv-builtins-uid1000", "gv-builtins-root")):
        rs = {f: json.load(open(os.path.join(res2, f))) for f in sorted(os.listdir(res2))}
        f, r = next((f, r) for f, r in rs.items() if r["row"] == skipper and r["status"] == "PASS")
        name = f"cover::{skipper}"
        json.dump(dict(r, status="UNKNOWN", skip_only=True, self_skipped=[name], tests=[[name, 1.0]]),
                  open(os.path.join(res2, f), "w"))
        g, s = next((g, s) for g, s in rs.items() if s["row"] == passer and s["unit"] == r["unit"])
        json.dump(dict(s, tests=s["tests"] + [[name, 1.0]]), open(os.path.join(res2, g), "w"))
    outputs = os.path.join(d, "outputs")
    for k in TEST_OUTPUT_ROWS:
        os.makedirs(os.path.join(outputs, k))
        open(os.path.join(outputs, k, "t.junit.xml"), "w").write(
            f'<testsuites><testsuite name="{k}"><testcase classname="{k}" name="t" time="1"/></testsuite></testsuites>')
    no_exceptions = os.path.join(d, "no-exceptions.txt")
    open(no_exceptions, "w").write("# none\n")
    title_of = {k: t for t, k in ROWS + RUST_JOBS}

    def step(rows):
        """(each row's verdict, each row's table line) in the summary step of a run of these rows."""
        sub = os.path.join(d, "step")
        shutil.rmtree(sub, ignore_errors=True)
        os.makedirs(os.path.join(sub, "sc-skip-lines"))
        for f in os.listdir(res2):
            if json.load(open(os.path.join(res2, f)))["row"] in rows:
                shutil.copy(os.path.join(res2, f), sub)
        for k in TEST_OUTPUT_ROWS:
            if k in rows:
                shutil.copytree(os.path.join(outputs, k), os.path.join(sub, "out-" + k))
        json.dump(cmd_skip_lines(sub, no_exceptions), open(os.path.join(sub, "sc-skip-lines", "skip-lines.json"), "w"))
        env = dict(SC_PLANT="", SC_VERDICT=vfile, SC_ROWS=",".join(rows), SC_RUST_TESTS="rust_test=failure rust_test_macos=success")
        kept_env = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        if os.path.exists(vfile):
            os.remove(vfile)
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                cmd_summary(sub, build2, known2)
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        got = verdict_record().get("rows", {})
        lines = {k: ln for ln in buf.getvalue().splitlines() for k, t in title_of.items() if ln.startswith(f"| {t} | **")}
        return {r: got.get(r) for r in rows}, {r: lines.get(r) for r in rows}

    full_v, full_l = step(list(ROW_KEYS))
    differ = []
    for k in ROW_KEYS:
        sub_rows = plan_rows([k], wf)[1]
        v, ln = step(sub_rows)
        differ += [f"rows={k}: {r} reads {v[r]} alone, {full_v[r]} in the full run" for r in sub_rows
                   if v[r] != full_v[r] or ln[r] != full_l[r]]
    check("summary: each row reads the same alone as in a run of every row", (differ, sorted(set(full_v.values()))),
          ([], ["FAIL", "PASS", "UNKNOWN"]))
    check("summary: the skip prints row's run-time unit read every test row's output in the full run",
          full_v.get("skipforms"), "PASS")
    # First seen at this cut: the summary against the previous cut's report (SC_PREVIOUS, the
    # directory sc.py previous-report fills). res3 holds every unit the plan expects; this cut fails
    # on a new finding (the docs plant's link), on a test that passed at the previous cut, on a kind of
    # CHANGELOG rewrite new to a file that needed another there, on one more of a rewrite a file needed
    # there, on a memory bench panic with another assertion, and on findings the previous cut had too:
    # a set test that failed there, a docs link and a clippy finding at another line, a coding-agent
    # test that failed in another shard there, and a platform test that failed there and timed out
    # here. The pi-builtins lint row has no result at the previous cut (a row new at this cut), and
    # rust_test failed here and passed there. Only the plant, the test that passed, the two CHANGELOG
    # findings, the other panic, the lint unit and the Rust row are first seen.
    res3, prev3, known3 = os.path.join(d, "res3"), os.path.join(d, "prev3"), os.path.join(d, "known3.txt")
    os.makedirs(res3)
    open(known3, "w").write("# none\n")
    units3 = expected_units(build2)[0]
    at3 = {u: os.path.join(res3, f"{i}.json") for i, u in enumerate(units3)}
    set3 = next(u for u in units3 if u[0] == "set-runner")
    ca3 = [u for u in units3 if u[0] == "ts-ca"]
    docs3, docs3p = ("docs", "public", "runner"), ("docs", "private", "runner")
    link = "crates/pi-shell/src/{}.rs:{}:{}: unresolved link to '{}' (no item named '{}' in scope)"
    planted3 = link.format("lib", 36, 1, "NoSuchItemPlanted", "NoSuchItemPlanted")
    log3 = "packages/x/CHANGELOG.md: 0 promoted item(s), {} collapsed release(s); from line {}: -## [1.0.0]"
    clog3 = ("packages/y/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released duplicate(s), "
             "{} removed empty heading(s), 3 collapsed release(s); from line 7: -### Planted empty heading")
    panic3 = "exit 101: thread 'main' panicked at crates/pi-shell/benches/memory.rs:{}:2: assertion failed: {}"
    bench3 = ("membench", MEMBENCH_UNIT, "runner")
    lint3 = "crates/pi-vfs/src/lib.rs:{}:{}: clippy::needless_return: unneeded 'return' statement"
    here3 = {set3: ["standing::t", "newly::t"], docs3: [planted3, link.format("a", 3372, 8, "Job::facts", "Job")],
             ca3[0]: ["moved::t"], ("changelog", "changelogs", "runner"): [log3.format(29, 1713), clog3.format(1)],
             bench3: [panic3.format(251, "every idle vproc frees its frame")],
             ("macos", PLATFORM_CRATES, "runner"): ["pi-shell::slow::t (TIMEOUT)"], ("clippy", "pi-vfs", "runner"): [lint3.format(12, 5)],
             ("builtins-lint", "clippy", "runner"): ["crates/pi-builtins/src/a.rs:1:1: clippy::x: y", "crates/pi-builtins/src/a.rs:2:1: clippy::x: y"]}
    there3 = {set3: ["standing::t"], docs3: [link.format("a", 3370, 8, "Job::facts", "Job")], ca3[1]: ["moved::t"],
              ("changelog", "changelogs", "runner"): [log3.format(28, 1719), clog3.format(0)], ("macos", PLATFORM_CRATES, "runner"): ["pi-shell::slow::t"],
              ("clippy", "pi-vfs", "runner"): [lint3.format(10, 9)], bench3: [panic3.format(249, "the shell stays under its bound")]}

    def unit3(u, failures, passed=("t",)):
        return result(*u, "FAIL" if failures else "PASS", 1 if failures else 0, 1, passed=len(passed), failed=len(failures),
                      failures=failures, tests=[(t, 1.0) for t in list(passed) + list(failures)])

    for u in units3:
        json.dump(unit3(u, here3.get(u, [])), open(at3[u], "w"))
    prev_units3 = [unit3(u, there3.get(u, []), ("t", "newly::t") if u == set3 else ("t",)) for u in units3 if u[0] != "builtins-lint"]
    prev_rows3 = {"rust_test": "PASS", "rust_test_macos": "PASS"}
    from3 = "run 1 (a hand-made previous cut), of aaaaaaaaaaaa"

    def previous3(results=None, raw=None, rows=prev_rows3, about=None):
        """A previous cut's report in prev3: results.json (RESULTS, or the text RAW), verdict.json's rows, about.json."""
        shutil.rmtree(prev3, ignore_errors=True)
        os.makedirs(prev3)
        if raw is not None:
            open(os.path.join(prev3, "results.json"), "w").write(raw)
        elif results is not None:
            json.dump(results, open(os.path.join(prev3, "results.json"), "w"))
        if rows is not None:
            json.dump({"rows": rows}, open(os.path.join(prev3, "verdict.json"), "w"))
        if about is not None:
            json.dump(about, open(os.path.join(prev3, "about.json"), "w"))
        return prev3

    def summary3(previous, plant_env="", rows_env=None, rust_env="rust_test=failure rust_test_macos=success", base=None):
        """cmd_summary on res3 against PREVIOUS (SC_PREVIOUS; None: unset) and BASE (SC_BASE, the
        merge base's report; None: unset): (its summary, its verdict record)."""
        env = dict(SC_PLANT=plant_env, SC_VERDICT=vfile, SC_ROWS=rows_env, SC_RUST_TESTS=rust_env, SC_PREVIOUS=previous,
                   SC_BASE=base)
        kept_env = {k: os.environ.get(k) for k in env}
        for k, v in env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        if os.path.exists(vfile):
            os.remove(vfile)
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                cmd_summary(res3, build2, known3)
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        return buf.getvalue(), verdict_record()

    def seen3(rec):
        s = rec.get("first_seen")
        return [(e["kind"], e["row"], e["unit"], e["finding"], e["reading"], e["previous"]) for e in s] if isinstance(s, list) else s

    plant_entry = ("failure", "docs", "public", planted3, "NEW", "its unit did not have it at the previous cut")
    want3 = [("failure", "set-runner", set3[1], "newly::t", "NEW", "it passed at the previous cut"), plant_entry,
             ("failure", "changelog", "changelogs", log3.format(29, 1713), "NEW",
              "the previous cut counted 28 collapsed release(s) in it, this cut 29"),
             ("failure", "changelog", "changelogs", clog3.format(1), "NEW", "its unit did not have it at the previous cut"),
             ("failure", "membench", MEMBENCH_UNIT, panic3.format(251, "every idle vproc frees its frame"), "NEW",
              "its unit did not have it at the previous cut"),
             ("unit", "builtins-lint", "clippy", "2 failure(s)", None, "the previous cut's report has no result for its unit"),
             ("row", "rust_test", None, "the row reads FAIL", None, "it read PASS at the previous cut, and no unit of it "
              "could be read here, so its findings were not compared")]
    # The same reading in verdict.json: a failure whose test has a shape no row of the table names
    # is never KNOWN there either. With no known-failure entry for it, no retry can make it KNOWN, so
    # it reads NEW, and the detail names the shape; with an entry, a retry could have, so it reads
    # UNKNOWN. Red before: both read UNKNOWN. The control is the same fixture without that shape.
    # The unit holds a failure the reader read (standing::t), so it reads FAIL.
    shape_seen = "nextest_outcomes.py:45: no row names a <rerunFailure> of type 'test infrastructure failure'"
    json.dump(dict(unit3(set3, here3[set3]), unreadable={"newly::t": shape_seen}), open(at3[set3], "w"))
    for entry, want in ((None, "NEW"), ("flaky: a race", "UNKNOWN")):
        open(known3, "w").write(f"set-runner\trunner\t{set3[1]}\tnewly::t\t{entry}\n" if entry else "# none\n")
        out, rec = summary3(previous3(prev_units3, about={"from": from3, "why": None}))
        said_seen = (f"{os.path.basename(__file__)}: a result this reader has no row for: newly::t: {shape_seen})")
        check(f"first seen: a failure whose shape has no row {'and no known-failure entry reads NEW' if want == 'NEW' else 'and a known-failure entry reads UNKNOWN'}, "
              "and the summary names the shape",
              ([e["reading"] for e in rec["first_seen"] if e["finding"] == "newly::t"],
               (f"FAILED `newly::t`: **NEW** (no known-failure entry names it, so no retry could make it KNOWN; {said_seen}" if want == "NEW"
                else f"FAILED `newly::t`: UNKNOWN ({said_seen}") in out,
               "an attempt of it has a shape no row of the outcome table names, and a known-failure entry names it" in out,
               "FAILED `newly::t`: **NEW** (an attempt of it has a shape no row of the outcome table names, and no "
               "known-failure entry names it, so no retry could make it KNOWN; the detail below names the shape); "
               "it passed at the previous cut" in out),
              ([want], True, want == "UNKNOWN", want == "NEW"))
    open(known3, "w").write("# none\n")
    json.dump(unit3(set3, here3[set3]), open(at3[set3], "w"))
    out, rec = summary3(previous3(prev_units3, about={"from": from3, "why": None}))
    check("  the control: the same failure with no such shape reads NEW, and its first-seen line names no shape",
          ([e["reading"] for e in rec["first_seen"] if e["finding"] == "newly::t"],
           "FAILED `newly::t`: **NEW**; it passed at the previous cut" in out), (["NEW"], True))
    # The workflow's account of first_seen names each reading an entry can have, with its rule, and
    # row_first_seen's own account names them too. Red before: it named NEW and KNOWN only, and
    # nothing of UNKNOWN or of a unit entry's null. The control: the account is found and names NEW.
    lines = open(WORKFLOW).read().splitlines()
    start = next((i for i, l in enumerate(lines) if l.startswith("# First seen at this cut")), None)
    told = " ".join(l[2:] for l in lines[start:next(i for i in range(start, len(lines)) if lines[i].startswith("# Artifacts:"))]) if start is not None else ""
    check("the workflow's account of first_seen names each reading with its rule, and a unit entry's null",
          ("The reading of a failure is NEW, KNOWN or UNKNOWN" in told, "KNOWN when the known-failure list answers for it" in told,
           "UNKNOWN when an attempt of its test has a shape no row of" in told, "a known-failure entry names the test" in told,
           "list and its leg disagree on the test" in told, "NEW, the shape named when there is one" in told,
           "A unit entry's reading is null" in told, all(w in (row_first_seen.__doc__ or "") for w in ("NEW", "KNOWN", "UNKNOWN", "null"))),
          (True,) * 8)
    check("  the control: the account is found, and names NEW", (start is not None, "NEW" in told), (True, True))
    check("first seen: a new finding (the plant's link) is in first_seen",
          (isinstance(seen3(rec), list), plant_entry in (seen3(rec) if isinstance(seen3(rec), list) else [])), (True, True))
    check("first seen: a finding at both cuts is not (a set test that failed at both, a docs link and a clippy finding at "
          "another line, a coding-agent test in another shard, a platform test that timed out here): first_seen is the new "
          "finding, the test that passed there, the new kind and the one more of a CHANGELOG rewrite, the other panic, the "
          "unit with no result there and the Rust row that passed there",
          (seen3(rec), rec.get("first_seen_why"), rec.get("first_seen_against")),
          (want3, None, from3))
    head = out.find(f"### First seen at this cut: 7, against {from3}")
    check("first seen: the summary lists them first, before the table and the standing failures",
          (head > 0, head < out.find("| Row | Verdict |"), head < out.find("### Each failing test"),
           f"FAILED `{planted3}`: **NEW**; its unit did not have it at the previous cut" in out[head:out.find("| Row | Verdict |")],
           f"FAILED `{planted3}`: **NEW**; **first seen at this cut** (its unit did not have it at the previous cut)" in out,
           "FAILED `standing::t`: **NEW**\n" in out),
          (True, True, True, True, True, True))
    check("first seen: a unit with no result at the previous cut names its failures",
          [(e["failed"], e["failures"]) for e in rec.get("first_seen", []) if e["kind"] == "unit"] if isinstance(rec.get("first_seen"), list) else None,
          [(2, here3[("builtins-lint", "clippy", "runner")])])
    # What a finding is across cuts (finding_keys): what moves is taken out, what tells two apart is kept.
    check("finding_keys: the same finding at two cuts",
          [set(finding_keys(row, a)) == set(finding_keys(row, b)) for row, a, b in (
              ("clippy", "crates/x/src/a.rs:12: clippy::m: n (3 here, 1 in the baseline)", "crates/x/src/a.rs:40: clippy::m: n (2 here, 1 in the baseline)"),
              ("docs", "crates/x/src/a.rs:12:5: unresolved link to 'A'", "crates/x/src/a.rs:19:9: unresolved link to 'A'"),
              ("changelog", log3.format(28, 1719), log3.format(29, 1713)),
              ("membench", "memory shell: 4194 bytes after create + ':' (target ≤ 4096) MISS",
               "memory shell: 5000 bytes after create + ':' (target ≤ 4096) MISS"),
              ("membench", panic3.format(249, "state_bytes <= 256"), panic3.format(251, "state_bytes <= 256")),
              ("checkts", "check:ts: exit 2: a.ts(3,5): error TS2322: Type 'x' / Found 1 error.",
               "check:ts: exit 2: a.ts(9,5): error TS2322: Type 'x' / Found 1 error."),
              ("skipforms", "a skip print the summary does not read: crates/a.rs:3: 'skipped x'", "a skip print the summary does not read: crates/a.rs:9: 'skipped x'"),
              ("skipforms", "a skip line the summary does not read: 'skipped x', printed 2 time(s), first by r t",
               "a skip line the summary does not read: 'skipped x', printed 5 time(s), first by r u"),
              ("macos", "pi-shell::a::b (TIMEOUT)", "pi-shell::a::b"),
              ("rust_test", "Rust tests: //crates/a:a_test b passed 7 tests, and .github/sami/rust-test-root-targets.txt names 8",
               "Rust tests: //crates/a:a_test b passed 9 tests, and .github/sami/rust-test-root-targets.txt names 10"),
              ("rust_test", "Rust test printed: crates/a/src/lib.rs:3: a doctest rustdoc runs prints (println!)",
               "Rust test printed: crates/a/src/lib.rs:90: a doctest rustdoc runs prints (println!)"),
              ("rust_test", "Rust tests: //crates/a:a_test wrote 3 lines outside libtest's record that x does not name "
               "(a skip in other words?), the first: hello",
               "Rust tests: //crates/a:a_test wrote 5 lines outside libtest's record that x does not name "
               "(a skip in other words?), the first: goodbye"))],
          [True] * 12)
    check("finding_keys: two findings stay two",
          [set(finding_keys(row, a)) == set(finding_keys(row, b)) for row, a, b in (
              ("docs", "crates/x/src/a.rs:12:5: unresolved link to 'A'", "crates/x/src/b.rs:12:5: unresolved link to 'A'"),
              ("builtins-lint", "crates/b/src/a.rs:1:1: clippy::x: y (fn a() {)", "crates/b/src/a.rs:1:1: clippy::x: y (fn b() {)"),
              ("changelog", clog3.format(0), clog3.format(1)),
              ("membench", panic3.format(249, "the shell stays under its bound"), panic3.format(249, "every idle vproc frees its frame")),
              ("membench", panic3.format(249, "state_bytes <= 256"), panic3.format(251, "state_bytes <= 128")),
              ("membench", "exit 101: x", "exit 134: x"),
              ("checkts", "check:ts: exit 2: a.ts(3,5): error TS2322: Type 'x'", "check:ts: exit 2: a.ts(3,5): error TS2345: Type 'x'"),
              ("set-runner", "a::b_1", "a::b_2"),
              ("rust_test", "Rust tests: //crates/a:a_test b_1 failed and is not in x", "Rust tests: //crates/a:a_test b_2 failed and is not in x"),
              ("rust_test", "Rust tests: //crates/a:a_test b failed and is not in x", "Rust test skips: //crates/a:a_test b failed and is not in x"),
              ("rust_test", "Rust tests: //crates/a:a_test b failed and is not in x", "Rust tests: //crates/b:b_test b failed and is not in x"))],
          [False] * 11)
    # check:ts's one failure holds every type error of its last lines: another error among them is
    # first seen, and the same errors at other places are standing.
    check("finding_keys: check:ts names each type error of its last lines",
          (finding_keys("checkts", "check:ts: exit 2: a.ts(3,5): error TS2322: Type 'x' / b.ts(9,1): error TS2345: Type 'y' / Found 2 errors."),
           set(finding_keys("checkts", "check:ts: exit 2: a.ts(3,5): error TS2322: Type 'x' / Found 1 error."))
           < set(finding_keys("checkts", "check:ts: exit 2: a.ts(4,5): error TS2322: Type 'x' / c.ts(1,1): error TS2300: Type 'z' / Found 2 errors."))),
          ({"a.ts: error TS2322: Type 'x'": 1, "b.ts: error TS2345: Type 'y'": 1}, True))
    check("finding_keys: a CHANGELOG counts each kind of rewrite it needs",
          finding_keys("changelog", clog3.format(2)), {"packages/y/CHANGELOG.md: removed empty heading(s)": 2,
                                                       "packages/y/CHANGELOG.md: collapsed release(s)": 3})
    # A ts row's failure that the tested commit's merge base with E9 fails as well is the base's,
    # not this commit's: it reads KNOWN, naming the run the comparison read (read_base). A failure
    # the base does not have still FAILs, whatever else the base fails; a row that is no test row
    # (set-runner here, and checkts) is never compared, so its failure stays FAIL even when the
    # base report holds it; and a base report that could not be read leaves the failure UNKNOWN,
    # named, never PASS and never known.
    base3dir = prev3 + "-base"
    from_base3 = "run 2 (a hand-made merge base), of bbbbbbbbbbbb"

    def base3(results=None, about=None):
        """A merge base's report in base3dir: results.json (RESULTS) and about.json (ABOUT)."""
        shutil.rmtree(base3dir, ignore_errors=True)
        os.makedirs(base3dir)
        if results is not None:
            json.dump(results, open(os.path.join(base3dir, "results.json"), "w"))
        if about is not None:
            json.dump(about, open(os.path.join(base3dir, "about.json"), "w"))
        return base3dir

    base_read = {}
    for label, base3arg in (
            ("the base fails the same test", lambda: base3([unit3(ca3[0], ["moved::t"]), unit3(set3, ["standing::t", "newly::t"])],
                                                           {"from": from_base3})),
            ("the base fails another test", lambda: base3([unit3(ca3[0], ["elsewhere::t"])], {"from": from_base3})),
            ("the base fails it in another unit", lambda: base3([unit3(ca3[1], ["moved::t"])], {"from": from_base3})),
            ("no base report", lambda: None),
            ("a base report the step could not get", lambda: base3(None, {"from": from_base3, "why": "run 2's sc-report expired"}))):
        out3b, rec3b = summary3(previous3(prev_units3), base=base3arg())
        rows3b = rec3b.get("rows") or {}
        base_read[label] = (rows3b.get("ts-ca"), rows3b.get("set-runner"), from_base3 in out3b)
    check("summary: a ts failure the merge base fails too reads KNOWN by the base's run, one it does not have still FAILs, "
          "a row that is no test row is never compared, and a base report that could not be read reads UNKNOWN, never PASS",
          base_read,
          {"the base fails the same test": ("KNOWN", "FAIL", True),
           "the base fails another test": ("FAIL", "FAIL", False),
           "the base fails it in another unit": ("FAIL", "FAIL", False),
           "no base report": ("UNKNOWN", "FAIL", False),
           "a base report the step could not get": ("UNKNOWN", "FAIL", True)})
    # A previous report that could not be read is UNKNOWN, naming why, never an empty first_seen: none
    # named, its results.json missing, one that does not parse, one that holds no result or no unit
    # results, and the fetch step's own reason (about.json).
    for label, prev, why in (
            ("no previous report named", lambda: None, "no previous report was given to the summary (SC_PREVIOUS is not set)"),
            ("a missing previous report", previous3, f"its results.json is not there ({prev3}/results.json); no about.json says why"),
            ("a previous report that does not parse", lambda: previous3(raw='[{"row": "set-runner", '),
             "its results.json does not parse (JSONDecodeError: "),
            ("a previous report that holds no result", lambda: previous3(raw="[]"),
             "its results.json holds no unit result, so there is nothing to compare with"),
            ("a previous report that holds no unit results", lambda: previous3(raw='[{"row": "set-runner"}]'),
             "its results.json is not a list of unit results: entry 0 has no unit, who, status, failures, tests"),
            ("a previous report the fetch step could not get",
             lambda: previous3(prev_units3, about={"from": "run 7", "why": "run 7's sc-report expired"}), "run 7's sc-report expired")):
        out, rec = summary3(prev())
        check(f"first seen: {label} reads UNKNOWN, naming why",
              (rec.get("first_seen"), (rec.get("first_seen_why") or "").startswith(why), rec.get("first_seen_why"),
               "### First seen at this cut: UNKNOWN\n" in out, "**first seen at this cut**" in out),
              ("UNKNOWN", True, rec.get("first_seen_why"), True, False))
    # A planted run's plant must read first seen (plant_first_seen): the comparison's own control,
    # which fails when the previous cut had the plant too.
    json.dump(unit3(docs3p, [planted3]), open(at3[docs3p], "w"))
    out, rec = summary3(previous3(prev_units3), plant_env="docs", rows_env="docs")
    check("first seen: a planted run's plant reads first seen in each unit of its row",
          (rec.get("plant_caught"), rec.get("plant_first_seen"), "the comparison's control caught it" in out), (True, True, True))
    out, rec = summary3(previous3([dict(r, failures=[planted3]) if r["row"] == "docs" else r for r in prev_units3]),
                        plant_env="docs", rows_env="docs")
    check("first seen: a plant the previous cut had too fails the control",
          (rec.get("plant_first_seen"), "**THE FIRST-SEEN CONTROL FAILED**: the plant `NoSuchItemPlanted` does not read "
           "first seen at this cut in `public`, `private`." in out), (False, True))
    out, rec = summary3(previous3(), plant_env="docs", rows_env="docs")
    check("first seen: a planted run with no previous report", rec.get("plant_first_seen"), "UNKNOWN")
    out, rec = summary3(previous3([r for r in prev_units3 if r["row"] != "docs"]), plant_env="docs", rows_env="docs")
    check("first seen: a plant in a row the previous cut has no result for reads first seen, named in its unit's entry",
          (rec.get("plant_first_seen"), [(e["kind"], e["unit"], planted3 in e.get("failures", [])) for e in rec.get("first_seen", [])]
           if isinstance(rec.get("first_seen"), list) else None),
          (True, [("unit", "public", True), ("unit", "private", True)]))
    json.dump(unit3(docs3p, []), open(at3[docs3p], "w"))
    # A planted empty heading in a CHANGELOG that already had an empty heading to remove: one more of
    # that rewrite, so first seen.
    cl3 = ("changelog", "changelogs", "runner")
    relay = ("packages/browser-relay/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released "
             "duplicate(s), {} removed empty heading(s), 0 collapsed release(s); from line 5: -### {}")
    json.dump(unit3(cl3, [relay.format(2, "Planted empty heading")]), open(at3[cl3], "w"))
    out, rec = summary3(previous3([dict(r, failures=[relay.format(1, "Old")]) if r["row"] == "changelog" else r for r in prev_units3]),
                        plant_env="changelog", rows_env="changelog")
    check("first seen: a planted empty heading in a CHANGELOG that had one to remove reads first seen",
          (rec.get("plant_caught"), rec.get("plant_first_seen"), seen3(rec)),
          (True, True, [("failure", "changelog", "changelogs", relay.format(2, "Planted empty heading"), "NEW",
                         "the previous cut counted 1 removed empty heading(s) in it, this cut 2")]))
    json.dump(unit3(cl3, here3[cl3]), open(at3[cl3], "w"))
    # A plant past the first FIRST_SEEN_NAMED failures of a unit with no result at the previous cut is
    # named in that unit's entry, and the control reads only the entries.
    blc, blf = ("builtins-lint", "clippy", "runner"), ("builtins-lint", "rustfmt", "runner")
    plant_c = f"crates/pi-builtins/src/lib.rs:90:1: clippy::redundant_static_lifetimes: constants have by default a 'static lifetime ({BUILTINS_LINT_PLANT_LINES[0]})"
    plant_f = f"crates/pi-builtins/src/lib.rs:92: {BUILTINS_LINT_PLANT_LINES[1]}"
    many = [f"crates/pi-builtins/src/a.rs:{i}:1: clippy::x: y (fn f{i}() {{)" for i in range(1, FIRST_SEEN_NAMED + 2)]
    json.dump(unit3(blc, many + [plant_c]), open(at3[blc], "w"))
    json.dump(unit3(blf, [plant_f]), open(at3[blf], "w"))
    out, rec = summary3(previous3(prev_units3), plant_env="builtins-lint", rows_env="builtins-lint")
    check("first seen: a plant past the tenth failure of a unit with no previous result is named in its entry",
          (rec.get("plant_caught"), rec.get("plant_first_seen"),
           [(e["unit"], e["failed"], e["failures"]) for e in rec.get("first_seen", [])] if isinstance(rec.get("first_seen"), list) else None),
          (True, True, [("clippy", FIRST_SEEN_NAMED + 2, many[:FIRST_SEEN_NAMED] + [plant_c]), ("rustfmt", 1, [plant_f])]))
    json.dump(unit3(blc, here3[blc]), open(at3[blc], "w"))
    json.dump(unit3(blf, []), open(at3[blf], "w"))
    # A unit two jobs reported at the previous cut counts a finding at the fewer places, so a second
    # place of a standing link here is first seen; a test that skipped itself there did not pass.
    moved = link.format("a", 3372, 8, "Job::facts", "Job")
    again = link.format("a", 3400, 8, "Job::facts", "Job")
    json.dump(unit3(docs3, [planted3, moved, again]), open(at3[docs3], "w"))
    doubled = prev_units3 + [r for r in prev_units3 if (r["row"], r["unit"]) == ("docs", "public")]
    out, rec = summary3(previous3(doubled), rows_env="docs")
    check("first seen: a previous unit two jobs reported counts a finding at the fewer places",
          [e[3:] for e in seen3(rec) if e[1] == "docs"] if isinstance(seen3(rec), list) else seen3(rec),
          [(planted3, "NEW", "its unit did not have it at the previous cut, and read UNKNOWN there, so it may have been missed")]
          + [(f, "NEW", "the previous cut had it at 1 place(s) of its unit, this cut at 2") for f in (moved, again)])
    json.dump(unit3(docs3, here3[docs3]), open(at3[docs3], "w"))
    skipped = [dict(r, status="UNKNOWN", self_skipped=["newly::t"]) if r["unit"] == set3[1] and r["row"] == "set-runner" else r
               for r in prev_units3]
    out, rec = summary3(previous3(skipped), rows_env="set-runner,set-root,lib4")
    check("first seen: a test that skipped itself at the previous cut did not pass there",
          [e[3:] for e in seen3(rec) if e[3] == "newly::t"] if isinstance(seen3(rec), list) else seen3(rec),
          [("newly::t", "NEW", "its unit did not have it at the previous cut, and read UNKNOWN there, so it may have been missed")])
    # Nothing first seen, and a Rust row not compared: the summary says so, never that nothing is new.
    out, rec = summary3(previous3(load_results(res3), rows=dict(prev_rows3, rust_test="FAIL")))
    check("first seen: none among what was compared, beside what was not",
          (rec.get("first_seen"), "### First seen at this cut: none, against" in out,
           "No failure the comparison could read is new at this cut" in out, "none is new at this cut" in out),
          ([], True, True, False))
    # A Rust row that failed at both cuts is not compared: the summary reads none of its tests.
    out, rec = summary3(previous3(prev_units3, rows=dict(prev_rows3, rust_test="FAIL")))
    check("first seen: a Rust row that failed at both cuts is named as not compared, with each of its steps",
          ([e for e in seen3(rec) if e[0] == "row"] if isinstance(seen3(rec), list) else seen3(rec),
           sorted({b.split(":")[0] for b in rec.get("first_seen_not_compared", [])}),
           [b for b in rec.get("first_seen_not_compared", []) if "FAIL at this cut and at the previous one" in b][:1],
           "Not compared with the previous cut:" in out),
          ([], sorted({RUST_JOBS[0][0], RUST_JOBS[1][0]}),
           [f"{RUST_JOBS[0][0]}: FAIL at this cut and at the previous one, and no unit of it could be read, so a finding "
            "first made here is not seen (that job's annotations and log name them)"], True))
    # A row whose checks finished at the previous cut and did not all finish here is first seen
    # (stopped_first_seen), with no pointer to a log of a job that did not run, as rust_test_macos
    # should have read at Cut15; UNKNOWN at both cuts, it is standing.
    out, rec = summary3(previous3(prev_units3, rows=dict(prev_rows3, rust_test_macos="FAIL")),
                        rust_env="rust_test=failure rust_test_macos=")
    check("first seen: a row that read a verdict at the previous cut and reads UNKNOWN here",
          ([e for e in seen3(rec) if e[1] == "rust_test_macos"] if isinstance(seen3(rec), list) else seen3(rec),
           f"- **{RUST_JOBS[1][0]}**: the row reads UNKNOWN: its checks did not all finish at this cut; it read FAIL at the "
           "previous cut" in out,
           "it read FAIL at the previous cut (its failing tests" in out),
          ([("row", "rust_test_macos", None, "the row reads UNKNOWN: its checks did not all finish at this cut", None,
             "it read FAIL at the previous cut")], True, False))
    out, rec = summary3(previous3(prev_units3, rows=dict(prev_rows3, rust_test_macos="UNKNOWN")),
                        rust_env="rust_test=failure rust_test_macos=")
    check("first seen: a row UNKNOWN at both cuts is standing",
          [e for e in seen3(rec) if e[1] == "rust_test_macos"] if isinstance(seen3(rec), list) else seen3(rec), [])
    # Every kind of row, in the order of the summary's table; a row the previous cut did not give,
    # or that failed here, is none; with no row verdicts there, each UNKNOWN row is not compared.
    title_by_key = {k: t for t, k in ROWS + RUST_JOBS}
    now_rows = {"docs": "UNKNOWN", "set-runner": "UNKNOWN", "lib4": "FAIL", "changelog": "UNKNOWN", "rust_test_macos": "UNKNOWN"}
    check("first seen: stopped_first_seen reads every kind of row",
          stopped_first_seen(now_rows, {"docs": "PASS", "set-runner": "KNOWN", "lib4": "PASS", "rust_test_macos": "UNKNOWN"}),
          ([{"kind": "row", "row": k, "who": None, "unit": None, "finding": "the row reads UNKNOWN: its checks did not all finish at this cut",
             "reading": None, "previous": f"it read {b} at the previous cut"} for k, b in (("set-runner", "KNOWN"), ("docs", "PASS"))],
           []))
    check("first seen: stopped_first_seen with no row verdicts at the previous cut",
          stopped_first_seen(now_rows, None),
          ([], [f"{title_by_key[k]}: UNKNOWN, and the previous cut's verdict.json gives no row verdicts, so whether the row "
                "looked there is not known" for k in ("set-runner", "docs", "changelog", "rust_test_macos")]))
    # previous-report: which run it reads, and why it reads none, with gh api's answers stood in for.
    def fake_api(routes):
        def api(path):
            if path not in routes:
                raise RuntimeError(f"gh api {path} exited 1: gh: Not Found (HTTP 404)")
            v = routes[path]
            return v if isinstance(v, bytes) else json.dumps(v).encode()
        return api

    def zipped(files):
        import zipfile
        b = io.BytesIO()
        with zipfile.ZipFile(b, "w") as z:
            for n, t in files.items():
                z.writestr(n, t)
        return b.getvalue()

    def gh_run(i, sha):
        return {"id": i, "head_sha": sha * 40, "html_url": f"https://github.com/o/r/actions/runs/{i}"}

    def gh_arts(i, expired=False):
        return {"artifacts": [{"id": 50 + i, "name": "sc-report", "expired": expired, "expires_at": "2026-12-01T00:00:00Z"}]}

    runs_at = f"repos/o/r/actions/workflows/sami-checks.yml/runs?branch=release-candidate&event=push&status=completed&per_page={PREVIOUS_RUNS}"
    arts_at = "repos/o/r/actions/runs/{}/artifacts?name=sc-report&per_page=10"
    good = {runs_at: {"workflow_runs": [gh_run(100, "c"), gh_run(99, "c"), gh_run(98, "b"), gh_run(97, "a")]},
            arts_at.format(98): gh_arts(98), arts_at.format(97): gh_arts(97),
            "repos/o/r/actions/artifacts/148/zip": zipped({"results.json": json.dumps(prev_units3),
                                                            "verdict.json": json.dumps({"rows": prev_rows3})}),
            "repos/o/r/actions/artifacts/147/zip": zipped({"results.json": "[]"})}
    fetched = os.path.join(d, "fetched")

    def fetch(routes, named=""):
        shutil.rmtree(fetched, ignore_errors=True)
        env = dict(GITHUB_REPOSITORY="o/r", GITHUB_RUN_ID="100", SC_COMMIT="c" * 40, SC_INPUT_PREVIOUS=named)
        kept_env = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                about = previous_report(fetched, fake_api(routes))
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        return about["run"], about["why"], sorted(os.listdir(fetched))

    check("previous-report: the newest completed push before this run, of another commit",
          fetch(good), (98, None, ["about.json", "results.json", "verdict.json"]))
    out, rec = summary3(fetched)
    check("previous-report: the summary reads what it fetched", (seen3(rec), rec.get("first_seen_against")),
          (want3, "run 98 (the newest completed push of release-candidate before this run), of bbbbbbbbbbbb"))
    expired = dict(good, **{arts_at.format(98): gh_arts(98, expired=True)})
    check("previous-report: an sc-report that expired, and no older run tried", fetch(expired),
          (98, "run 98's sc-report expired at 2026-12-01T00:00:00Z (an sc-report is kept 30 days)", ["about.json"]))
    out, rec = summary3(fetched)
    check("previous-report: the summary reads an expired report UNKNOWN, naming why",
          (rec.get("first_seen"), rec.get("first_seen_why")), ("UNKNOWN", "run 98's sc-report expired at 2026-12-01T00:00:00Z (an sc-report is kept 30 days)"))
    check("previous-report: a run with no sc-report", fetch(dict(good, **{arts_at.format(98): {"artifacts": []}}))[:2],
          (98, "run 98 has no sc-report artifact (its summary job uploaded none)"))
    check("previous-report: an sc-report with no results.json",
          fetch(dict(good, **{"repos/o/r/actions/artifacts/148/zip": zipped({"summary.md": "x"})}))[:2],
          (98, "run 98's sc-report holds no results.json (it holds summary.md)"))
    check("previous-report: no run before this one, of another commit",
          fetch(dict(good, **{runs_at: {"workflow_runs": [gh_run(100, "c"), gh_run(99, "c")]}}))[:2],
          (None, "none of the newest 2 completed sami-checks runs on a push of release-candidate is a run before this one, of another commit"))
    check("previous-report: the list of runs could not be read", fetch({})[:2],
          (None, f"the previous run could not be found: gh api {runs_at} exited 1: gh: Not Found (HTTP 404)"))
    # base-report, the step that fetches it: the newest completed run that tested the merge base,
    # which the compare API names without a fetch. A merge base that is the tested commit itself
    # (a member already composed into E9) reads nothing, so that no commit judges its own failures.
    base_runs_at = f"repos/o/r/actions/workflows/sami-checks.yml/runs?status=completed&per_page={BASE_RUNS}"
    base_arts_at = "repos/o/r/actions/runs/{}/artifacts?name=sc-report&per_page=10"

    def base_arts(i, expired=False):
        return {"artifacts": [{"id": 50 + i, "name": "sc-report", "expired": expired, "expires_at": "2026-12-01T00:00:00Z"}]}

    def base_run(i, sha):
        return {"id": i, "head_sha": "d" * 40, "display_title": f"sami checks {sha * 40}",
                "html_url": f"https://github.com/o/r/actions/runs/{i}"}

    base_good = {"repos/o/r/compare/e9...{}".format("c" * 40): {"merge_base_commit": {"sha": "b" * 40}},
                 base_runs_at: {"workflow_runs": [base_run(200, "c"), base_run(199, "b"), base_run(198, "b")]},
                 base_arts_at.format(199): base_arts(199),
                 "repos/o/r/actions/artifacts/249/zip": zipped({"results.json": json.dumps([unit3(ca3[0], ["moved::t"])])})}
    fetched_base = os.path.join(d, "fetched-base")

    def fetch_base(routes, commit="c" * 40, ref="e9"):
        shutil.rmtree(fetched_base, ignore_errors=True)
        env = dict(GITHUB_REPOSITORY="o/r", SC_COMMIT=commit, SC_E9_REF=ref)
        kept_env = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                about = base_report(fetched_base, fake_api(routes))
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        return about["run"], about["why"], sorted(os.listdir(fetched_base))

    own_base = dict(base_good, **{"repos/o/r/compare/e9...{}".format("c" * 40): {"merge_base_commit": {"sha": "c" * 40}}})
    check("base-report: the newest completed run of the merge base, and no run of a commit that is its own merge base",
          {"a merge base with a run": fetch_base(base_good),
           "the tested commit is the merge base": fetch_base(own_base),
           "no run of the merge base": fetch_base(dict(base_good, **{base_runs_at: {"workflow_runs": [base_run(200, "c")]}})),
           "the merge base's sc-report expired": fetch_base(dict(base_good, **{base_arts_at.format(199): base_arts(199, expired=True)})),
           "the compare could not be read": fetch_base({k: v for k, v in base_good.items() if not k.startswith("repos/o/r/compare")})},
          {"a merge base with a run": (199, None, ["about.json", "results.json"]),
           "the tested commit is the merge base":
               (None, "the tested commit is itself the merge base with e9, so a failure of its own would read as the base's",
                ["about.json"]),
           "no run of the merge base": (None, "none of the newest 1 completed sami-checks runs tested the merge base bbbbbbbbbbbb",
                                        ["about.json"]),
           "the merge base's sc-report expired":
               (199, "run 199's sc-report expired at 2026-12-01T00:00:00Z (an sc-report is kept 30 days)", ["about.json"]),
           "the compare could not be read":
               (None, "the merge base of cccccccccccc and e9 could not be read: gh api repos/o/r/compare/e9..."
                + "c" * 40 + " exited 1: gh: Not Found (HTTP 404)", ["about.json"])})
    check("previous-report: the run the dispatch input names", fetch(dict(good, **{"repos/o/r/actions/runs/97": gh_run(97, "a")}), "97"),
          (97, None, ["about.json", "results.json"]))
    check("previous-report: a named run that is not there", fetch(good, "7")[:2],
          (None, "the previous run could not be found: gh api repos/o/r/actions/runs/7 exited 1: gh: Not Found (HTTP 404)"))
    check("previous-report: a named run that is no run id", fetch(good, "latest")[:2], (None, "the dispatch input previous ('latest') is no run id"))

    # The Rust rows, finding by finding (.github/sami/findings.sh, RUST_FINDING_STEPS). The measured
    # case: crates/pi-shell/BUILD.bazel named a test file upstream had deleted, so from Cut15 the row
    # read `a target failed to build` and `zle_vi_pty_test is a test target, but bazel test has no
    # result for it`; the row read FAIL at Cut14 for other findings, so the row's verdict did not
    # change and three cuts were published over it. Here each finding of the row is compared.
    rt_dir = os.path.join(d, "rust-findings")

    def findings_text(*records, end=True):
        """A findings file: ("finding"|"stop", title, message) records, with the end line unless END."""
        lines = ["\t".join(r) for r in records]
        if end:
            lines.append("end\t%d" % sum(1 for r in records if r[0] == "finding"))
        return "".join(line + "\n" for line in lines)

    def findings_at(files):
        """FILES is {(job, step): its text}; a (job, step) it does not name has no file."""
        shutil.rmtree(rt_dir, ignore_errors=True)
        for (job, step), text in files.items():
            os.makedirs(os.path.join(rt_dir, f"sc-findings-{job}"), exist_ok=True)
            open(os.path.join(rt_dir, f"sc-findings-{job}", f"{step}.tsv"), "w", encoding="utf-8").write(text)
        return rt_dir

    build_fail = ("finding", "Rust tests", "a target failed to build (Bazel's FAILED TO BUILD lines above name it); no list "
                  "line can account for that")
    no_result = ("finding", "Rust tests", "//crates/pi-shell:pi-shell_integration_tests_tests/zle_vi_pty_test is a test target, "
                 "but bazel test has no result for it: skipped as incompatible with the runner, left out by a test filter, or "
                 "not built")
    standing = ("finding", "Rust tests", "//crates/pi-shell:pi-shell_test bash::vm::ended_subshell_output::"
                "a_cancel_runs_no_trap_in_an_ended_subshell failed and is not in .github/sami/rust-test-known-failures.txt")
    listed = ("finding", "Rust test skips", "//crates/pi-shell:pi-shell_test (main) reported 4310 tests and filtered out 2, "
              "but its binary lists 4313")
    listed_moved = ("finding", "Rust test skips", "//crates/pi-shell:pi-shell_test (main) reported 4330 tests and filtered out "
                    "3, but its binary lists 4334")
    printed = ("finding", "Rust test printed", "crates/pi-shell/src/sys/fs.rs:12: a doctest rustdoc runs prints (println!)")
    printed_moved = ("finding", "Rust test printed", "crates/pi-shell/src/sys/fs.rs:40: a doctest rustdoc runs prints (println!)")
    check("rust findings: a whole file reads its records",
          read_findings(findings_at({("rust-test", "rust-test"): findings_text(build_fail, standing)})
                        + "/sc-findings-rust-test/rust-test.tsv"),
          ([build_fail, standing], None))
    for label, text, why in (
            ("a file with no end line", findings_text(build_fail, end=False),
             "it has no end line, so the step was cut short before it had looked at everything"),
            ("an empty file", "", "it is empty, so the step wrote no record at all"),
            ("a file whose end line counts another number", "finding\tRust tests\tx\nend\t2\n",
             "its end line counts 2 finding(s), and it holds 1"),
            ("a file with a line after its end line", "end\t0\nfinding\tRust tests\tx\n",
             "its end line is line 1 of 2, and it must be its last"),
            ("a file whose step stopped", findings_text(("stop", "Rust tests", "bazel test exited 8"), end=False),
             "the step stopped at its last finding (Rust tests), so what it would have found after it is not known"),
            ("a file with a line that is no record", "what\n", "its line 1 is no record of a findings file: 'what'")):
        got = read_findings(findings_at({("rust-test", "rust-test"): text}) + "/sc-findings-rust-test/rust-test.tsv")
        check(f"rust findings: {label} reads UNKNOWN, naming why", got[1], why)
    check("rust findings: a file that is not there reads UNKNOWN",
          read_findings(os.path.join(rt_dir, "nothing.tsv"))[1].startswith("it could not be read (FileNotFoundError"), True)
    # The jobs RUST_FINDING_STEPS names are the jobs row_work gives the row: a job of a Rust row that
    # writes no findings file would otherwise be a gap nothing names.
    check("rust findings: its jobs are the row's jobs",
          {row: sorted(j for j, _ in jobs) for row, jobs in RUST_FINDING_STEPS.items()},
          {row: sorted(j for j, _ in row_work()[row]) for row in RUST_FINDING_STEPS})
    # A job that did not run reads NOT RUN, and one that ran and wrote no file reads UNKNOWN: the two
    # are told apart, and only the second is a gap.
    ran = {("rust-test", "rust-test"): findings_text(build_fail, no_result, standing),
           ("rust-test", "parity"): findings_text(),
           ("rust-test-drift", "drift"): findings_text(("finding", "Listing drift", "//crates/a:a_test has an early listing "
                                                        "(3 tests) and no listing of rust_test's: the macOS inventory read a "
                                                        "target Bazel did not list here"))}
    jobs_ran = {"rust-test": "failure", "rust-test-drift": "failure", "rust-test-cold": "skipped",
                "rust-test-compare": "skipped", "rust-test-macos": "skipped"}
    got = {r["unit"]: (r["status"], len(r["failures"])) for r in rust_findings_results(findings_at(ran), jobs_ran)}
    check("rust findings: a step that found things, one that found none, one whose job did not run, and one whose job ran "
          "and wrote no file",
          (got["rust-test/rust-test"], got["rust-test/parity"], got["rust-test-cold/rust-test"], got["rust-test-macos/rust-test"],
           got["rust-test-compare/verdict"]),
          (("FAIL", 3), ("PASS", 0), ("NOT RUN", 0), ("NOT RUN", 0), ("NOT RUN", 0)))
    got = {r["unit"]: (r["status"], r["note"]) for r in rust_findings_results(
        findings_at(ran), dict(jobs_ran, **{"rust-test-compare": "failure"}))}
    check("rust findings: a job that ran and wrote no findings file reads UNKNOWN, naming the job's result",
          (got["rust-test-compare/verdict"][0], "the rust-test-compare job ended [failure] and this step wrote no findings file"
           in got["rust-test-compare/verdict"][1], got["rust-test-cold/parity"][0],
           "did not run (its result is [skipped])" in got["rust-test-cold/parity"][1]),
          ("UNKNOWN", True, "NOT RUN", True))
    # The summary over those results: a run whose Rust rows are its only rows (SC_ROWS), against a
    # previous cut that had the row's standing finding and read FAIL too.
    res4, prev4, vfile4 = os.path.join(d, "res4"), os.path.join(d, "prev4"), os.path.join(d, "verdict4.json")

    def summary4(here, there, jobs=None, rust="rust_test=failure rust_test_macos=skipped", rows="rust_test", convert=True,
                 jobs_there=None):
        """cmd_summary on the Rust rows alone: HERE and THERE are {(job, step): findings text} for this
        cut and the previous one (None: no previous report). JOBS is each job's result at this cut, and
        JOBS_THERE at the previous one (by default the same). With CONVERT false, the results already in
        res4 are read as they are (a conversion that wrote only some of them). Returns (the summary,
        its verdict record)."""
        if convert:
            shutil.rmtree(res4, ignore_errors=True)
            os.makedirs(os.path.join(res4, "sc-res-rust-findings"))
        cmd_rust_findings_env = dict(SC_RUST_JOBS=" ".join(f"{j}={v}" for j, v in (jobs or jobs_ran).items()))
        kept_env = {k: os.environ.get(k) for k in cmd_rust_findings_env}
        os.environ.update(cmd_rust_findings_env)
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                if convert:
                    cmd_rust_findings(findings_at(here), os.path.join(res4, "sc-res-rust-findings"))
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        shutil.rmtree(prev4, ignore_errors=True)
        os.makedirs(prev4)
        if there is not None:
            with contextlib.redirect_stdout(io.StringIO()):
                there_dir = os.path.join(d, "prev4-findings")
                shutil.rmtree(there_dir, ignore_errors=True)
                os.makedirs(there_dir)
                kept_env = {"SC_RUST_JOBS": os.environ.get("SC_RUST_JOBS")}
                os.environ["SC_RUST_JOBS"] = " ".join(f"{j}={v}" for j, v in (jobs_there or jobs or jobs_ran).items())
                try:
                    cmd_rust_findings(findings_at(there), there_dir)
                finally:
                    if kept_env["SC_RUST_JOBS"] is None:
                        os.environ.pop("SC_RUST_JOBS", None)
                    else:
                        os.environ["SC_RUST_JOBS"] = kept_env["SC_RUST_JOBS"]
            json.dump(load_results(there_dir), open(os.path.join(prev4, "results.json"), "w"))
            json.dump({"rows": {"rust_test": "FAIL", "rust_test_macos": "UNKNOWN"}},
                      open(os.path.join(prev4, "verdict.json"), "w"))
        env = dict(SC_PLANT="", SC_VERDICT=vfile4, SC_ROWS=rows, SC_RUST_TESTS=rust,
                   SC_PREVIOUS=prev4 if there is not None else None)
        kept_env = {k: os.environ.get(k) for k in env}
        for k, v in env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        if os.path.exists(vfile4):
            os.remove(vfile4)
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                cmd_summary(res4, build2, known3)
        finally:
            for k, v in kept_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        return buf.getvalue(), json.load(open(vfile4, encoding="utf-8"))

    def seen4(rec):
        s = rec.get("first_seen")
        return [(e["kind"], e["row"], e["unit"], e["finding"]) for e in s] if isinstance(s, list) else s

    there4 = {("rust-test", "rust-test"): findings_text(standing, listed, printed), ("rust-test", "parity"): findings_text(),
              ("rust-test-drift", "drift"): findings_text()}
    here4 = {("rust-test", "rust-test"): findings_text(build_fail, no_result, standing, listed_moved, printed_moved),
             ("rust-test", "parity"): findings_text(), ("rust-test-drift", "drift"): findings_text()}
    out, rec = summary4(here4, there4)
    check("rust findings: a finding first made at this cut is named, though the row read FAIL at both cuts",
          (seen4(rec), rec.get("first_seen_not_compared"),
           f"- **{RUST_JOBS[0][0]}** `rust-test/rust-test`: FOUND `{build_fail[1]}: {build_fail[2]}`: **first seen at this cut**"
           in out),
          ([("failure", "rust_test", "rust-test/rust-test", f"{build_fail[1]}: {build_fail[2]}"),
            ("failure", "rust_test", "rust-test/rust-test", f"{no_result[1]}: {no_result[2]}")], [], True))
    # The identity key: a finding whose counts or whose place moved is the same finding, and one
    # whose test is another test is not. Without this the list would name every cut's counts.
    check("rust findings: a finding whose counts and place moved is not first seen, and another test is",
          (sorted(e[3] for e in seen4(summary4({**here4, ("rust-test", "rust-test"): findings_text(
              standing, listed_moved, printed_moved)}, there4)[1])),
           sorted(e[3] for e in seen4(summary4({**here4, ("rust-test", "rust-test"): findings_text(
               standing, listed, printed,
               ("finding", "Rust tests", "//crates/pi-shell:pi-shell_test bash::vm::another::test failed and is not in "
                ".github/sami/rust-test-known-failures.txt"))}, there4)[1]))),
          ([], ["Rust tests: //crates/pi-shell:pi-shell_test bash::vm::another::test failed and is not in "
                ".github/sami/rust-test-known-failures.txt"]))
    # A finding of a job the previous cut did not run is read against the row's other units, which
    # did look: the cold control runs every fifth cut, and its findings are the seeded job's too.
    out, rec = summary4({**here4, ("rust-test-cold", "rust-test"): findings_text(standing, listed),
                         ("rust-test-cold", "parity"): findings_text(),
                         ("rust-test-compare", "verdict"): findings_text(),
                         ("rust-test-compare", "compare"): findings_text()},
                        there4, jobs=dict(jobs_ran, **{"rust-test-cold": "failure", "rust-test-compare": "success"}))
    check("rust findings: the cold control's own copy of a standing finding is not first seen",
          sorted(e[3] for e in seen4(rec)),
          sorted([f"{build_fail[1]}: {build_fail[2]}", f"{no_result[1]}: {no_result[2]}"]))
    # A step whose file was cut short is named under "Not compared", with the row still read finding
    # by finding; a row no step of which could be read falls back to its verdict, as before.
    out, rec = summary4({**here4, ("rust-test-drift", "drift"): findings_text(
        ("finding", "Listing drift", "//crates/a:a_test x"), end=False)}, there4)
    check("rust findings: a step whose findings file was cut short is named as not compared",
          ([b for b in rec.get("first_seen_not_compared", []) if "rust-test-drift/drift" in b][:1],
           "Not compared with the previous cut:" in out),
          ([f"{RUST_JOBS[0][0]}: `rust-test-drift/drift` could not be read, so its findings are in no list: its findings file "
            "could not be read whole: it has no end line, so the step was cut short before it had looked at everything; it "
            "holds 1 finding(s)"], True))
    out, rec = summary4({}, there4, jobs=dict(jobs_ran, **{"rust-test": "failure", "rust-test-drift": "failure"}))
    check("rust findings: a row no step of which could be read is compared by its verdict, and says so",
          (seen4(rec), [b for b in rec.get("first_seen_not_compared", []) if "FAIL at this cut and at the previous one" in b][:1]),
          ([], [f"{RUST_JOBS[0][0]}: FAIL at this cut and at the previous one, and no unit of it could be read, so a finding "
                "first made here is not seen (that job's annotations and log name them)"]))
    # A unit the previous cut did not run is no evidence: a finding here that the row's other units
    # also did not have at that cut reads first seen, and the row's report says UNKNOWN nowhere.
    out, rec = summary4(here4, {("rust-test", "parity"): findings_text()},
                        jobs=dict(jobs_ran, **{"rust-test-drift": "skipped"}))
    check("rust findings: a unit that did not run at the previous cut lets no finding read standing",
          sorted(e[3] for e in seen4(rec)),
          sorted([f"{build_fail[1]}: {build_fail[2]}", f"{no_result[1]}: {no_result[2]}",
                  f"{standing[1]}: {standing[2]}", f"{listed_moved[1]}: {listed_moved[2]}",
                  f"{printed_moved[1]}: {printed_moved[2]}"]))
    # A row no unit of which ran at the previous cut (the macOS job, skipped while its listing step
    # failed) has no result there: a finding of it here is named as having none, never as one the
    # previous cut looked for and did not have.
    mac_unknown = ("finding", "macOS inventory", "UNKNOWN: //crates/a:a_test has no Linux listing: the target did not "
                   "build on Linux, so which of its 3 macOS tests only macOS compiles cannot be told; none of them runs here")
    out, rec = summary4({**here4, ("rust-test-macos", "inventory"): findings_text(mac_unknown),
                         ("rust-test-macos", "rust-test"): findings_text()}, there4,
                        jobs=dict(jobs_ran, **{"rust-test-macos": "failure"}), jobs_there=jobs_ran,
                        rust="rust_test=failure rust_test_macos=failure", rows="rust_test_macos")
    check("rust findings: a row whose job did not run at the previous cut has no result there",
          [(e["kind"], e["row"], e["unit"], e["finding"], e["previous"]) for e in rec.get("first_seen", [])],
          [("unit", "rust_test_macos", "rust-test-macos/inventory", "1 failure(s)",
            "the previous cut's report has no result for its row (any unit)")])
    # The sol review of 8b299ece, reproduced as cases. (1) The identity key must keep an
    # invocation's name: rust-test.sh gives each own-process test an invocation of its own
    # (`own-0`, `own-1`), and a stop message names the invocation and not the test, so a digit rule
    # that took the index out made two tests' findings one.
    stop_own = "Rust tests: bazel test exited {} ({}), which is neither a test nor a build failure"
    check("rust findings: an invocation's own number and a command's exit code tell two findings apart",
          (set(finding_keys("rust_test", stop_own.format(8, "own-0"))) == set(finding_keys("rust_test", stop_own.format(8, "own-1"))),
           set(finding_keys("rust_test", stop_own.format(8, "own-0"))) == set(finding_keys("rust_test", stop_own.format(36, "own-0"))),
           set(finding_keys("rust_test", "Rust tests: //a:a_test b reported 3 tests")) ==
           set(finding_keys("rust_test", "Rust tests: //a:a_test b reported 4 tests"))),
          (False, False, True))
    out, rec = summary4({**here4, ("rust-test", "parity"): findings_text(
        ("finding", "Rust test parity", "//crates/a:a_test has no Bazel rust_test"))}, there4)
    first_seen_whole = sorted(e[3] for e in seen4(rec))
    os.remove(os.path.join(res4, "sc-res-rust-findings", "rust-test_parity.json"))
    out, rec = summary4(None, there4, convert=False)
    check("rust findings: a step sc.py rust-findings wrote no result for reads UNKNOWN, named, and the finding it "
          "would hold is not read as nothing new",
          ("Rust test parity: //crates/a:a_test has no Bazel rust_test" in first_seen_whole,
           "Rust test parity: //crates/a:a_test has no Bazel rust_test" in [e[3] for e in seen4(rec)],
           [b for b in rec.get("first_seen_not_compared", []) if "rust-test/parity" in b][:1],
           f"- **{RUST_JOBS[0][0]}** `rust-test/parity`: UNKNOWN: no result: sc.py rust-findings wrote none for this step"
           in out),
          (True, False,
           [f"{RUST_JOBS[0][0]}: `rust-test/parity` could not be read, so its findings are in no list: no result: sc.py "
            "rust-findings wrote none for this step, so what it found is not known (that step failed, or the summary job "
            "could not read its artifact)"], True))
    check("rust findings: an end line whose count is no ASCII number reads UNKNOWN, not a fault of the reader",
          read_findings(findings_at({("rust-test", "rust-test"): "finding\tt\tm\nend\t\u00b2\n"})
                        + "/sc-findings-rust-test/rust-test.tsv")[1],
          "its line 2 is no record of a findings file: 'end\\t\u00b2'")

    # The selftest removes the directory it makes however it ends. The count is of what appears
    # under a TMPDIR of this row's own, so it reads the entry point a real run goes through
    # (selftest_in_temp), not a copy of its rule; the three bodies are the three ways a run ends.
    left = {}
    for case, body in (("a body that returns", lambda w: "done"),
                       ("a body that fails", lambda w: sys.exit("the body failed")),
                       ("a body that raises", lambda w: 1 / 0)):
        private = tempfile.mkdtemp(prefix="selftest-tmpdir-", dir=d)
        kept_tmpdir, kept_tempdir = os.environ.get("TMPDIR"), tempfile.tempdir
        os.environ["TMPDIR"], tempfile.tempdir = private, private
        before = len(os.listdir(private))
        try:
            selftest_in_temp(body)
        except (SystemExit, ZeroDivisionError):
            pass
        finally:
            tempfile.tempdir = kept_tempdir
            if kept_tmpdir is None:
                os.environ.pop("TMPDIR", None)
            else:
                os.environ["TMPDIR"] = kept_tmpdir
        left[case] = (before, len(os.listdir(private)))
    check("the selftest removes the directory it makes, on a pass and on a failure", left,
          {"a body that returns": (0, 0), "a body that fails": (0, 0), "a body that raises": (0, 0)})
    # SIGTERM (a cancelled CI job, `timeout`) and SIGHUP end a run through the same removal: a child
    # running selftest_in_temp, sent each signal in the middle of its body, leaves nothing in a
    # TMPDIR of its own and exits 128 + the signal. The body sleeps in short steps: Python runs a
    # handler at its next check between bytecodes, so a signal that lands after the last check
    # before one long sleep waits for that whole sleep (6 of 40 children waited out 60 s so, under
    # load); a loop checks again every step.
    import signal
    killed = {}
    child_code = ("import importlib.util, sys, time\n"
                  "spec = importlib.util.spec_from_file_location('sc', sys.argv[1])\n"
                  "sc = importlib.util.module_from_spec(spec)\n"
                  "spec.loader.exec_module(sc)\n"
                  "def body(w):\n"
                  "    open(w + '/fixture', 'w').write('x')\n"
                  "    print('ready', flush=True)\n"
                  "    while True:\n"
                  "        time.sleep(0.1)\n"
                  "sc.selftest_in_temp(body)\n")
    for sig in (signal.SIGTERM, signal.SIGHUP):
        private = tempfile.mkdtemp(prefix="selftest-signal-", dir=d)
        child = subprocess.Popen([sys.executable, "-I", "-c", child_code, os.path.abspath(__file__)],
                                 env=dict(os.environ, TMPDIR=private), stdout=subprocess.PIPE, text=True)
        ready = child.stdout.readline().strip()
        child.send_signal(sig)
        try:
            code = child.wait(timeout=60)
        except subprocess.TimeoutExpired:
            child.kill()
            code = child.wait()
        child.stdout.close()
        killed[sig.name] = (ready, code, len(os.listdir(private)))
    check("the selftest removes the directory it makes when SIGTERM or SIGHUP ends it", killed,
          {"SIGTERM": ("ready", 128 + signal.SIGTERM, 0), "SIGHUP": ("ready", 128 + signal.SIGHUP, 0)})

    if fails:
        for f in fails:
            print(f"SELFTEST FAIL {f}")
        sys.exit(1)
    print("SELFTEST OK: libtest (60 s warning, hang, kill, self-skip), nextest, bun and clippy counters, the "
          "platform report reader, the tree's real skip lines and partial passes, the shard assignment and "
          "per-user weights, the summary's UNKNOWN for a unit no job or two jobs reported, its exit (0 PASS, 1 FAIL, "
          "2 UNKNOWN, a fault outranking a row that could not be read, 2 for a summary that stopped), the known and flaky "
          "entries, skip-forms and skip-lines with their controls, the gVisor rows and their known skips, the "
          "docs and changelog rows with their planted controls, the builtins-lint row's lift, readers, sorting "
          "and plant, the bazel-lock row's reading of Bazel and its plant, the subagent memory row's reading of "
          "the test's result record, its growth recomputed from the processes it lists (an other process counted, "
          "a record that disagrees with its lists or whose lists are not two samples of one run rejected), bun's "
          "summary and the script's sweep (the rss control's metric, a record without smaps_rollup, a teardown "
          "error beside a FAIL record and a failed sweep rejected; a skip for want of smaps_rollup named apart from "
          "the unset gate) and its four controls, "
          "the Rust tests' rows from their jobs' "
          "conclusions, the row selection (its jobs from the workflow's needs, the cut's every row, a control "
          "on a row that does not run), the summary's NOT RUN rows and verdict line, its first-seen comparison "
          "with the previous cut's report (a new finding listed, one at both cuts not, UNKNOWN for a report that "
          "is missing or does not parse, the plant's control, and the run previous-report fetches), and that "
          "comparison over the Rust rows' own findings (a findings file read whole, or UNKNOWN with the reason; a "
          "step that did not run told from one that wrote no file; a finding first made at a cut named though the "
          "row read FAIL at the cut before; one whose counts or place moved not named; and a row no step of which "
          "could be read compared by its verdict and named as not compared)")


# The docs row (docs.sh): `cargo doc --no-deps -p pi-shell` with -D rustdoc::broken_intra_doc_links,
# once as published (public) and once with --document-private-items (private), each a unit. cargo's
# JSON names each diagnostic's lint, so every form of that lint's error is read, not only
# `unresolved link to`.
DOCS_LINT = "rustdoc::broken_intra_doc_links"
DOCS_UNITS = ("public", "private")
# The changelog row (changelog.sh): scripts/fix-changelogs.ts --check prints the first line, or the
# second and then each file it would rewrite, one a line; anything else is the tool's own error.
CHANGELOG_CLEAN = re.compile(r"^Changelogs already clean since (.*)\.$", re.M)
CHANGELOG_FIXED = re.compile(r"^Fixed (\d+) changelog\(s\) since (.*) \(check, not written\):$", re.M)
CHANGELOG_FILE = re.compile(r"^  (\S+): (\d+ promoted item\(s\), .*)$", re.M)
# Each row's control, the dispatch input `plant`: row key -> (the file, the line the job adds to it
# before it runs, the words a failure of the row must then hold). pi-shell's first public module
# gets a doc comment that links to no item; a small CHANGELOG gets an empty category heading after
# its first `## [` heading ([Unreleased] in this tree), which fix-changelogs removes; each cargo
# workspace the rustfmt row checks gets a function rustfmt would space out at the end of its first
# target root (rustfmt_plant_target), so each unit of the row must name it; the memory bench's shell
# gets a 1 MiB reserve in a list its kernel keeps (Shell::create, just after the kernel is made),
# which the shell's drop frees, so the bench's shell line must read MISS; pi-builtins' library root
# gets two consts (BUILTINS_LINT_PLANT_LINES), one for each unit of the builtins-lint row.
# The builtins-lint row (builtins-lint.sh): the crate the clippy row lints only under its own
# opt-outs and the rustfmt row never reads (rustfmt.toml ignores it), under both tools with those
# opt-outs lifted for the check (builtins_lint_lift). Two units, clippy and rustfmt.
BUILTINS_LINT_CRATE = "pi-builtins"
BUILTINS_LINT_UNITS = ("clippy", "rustfmt")
# Its control, appended to the crate's library root after a blank line: a const whose `'static`
# clippy::redundant_static_lifetimes names (a style lint: the clippy::all group, which the crate's own
# [lints] allows), then one rustfmt would space out. Each names BUILTINS_LINT_PLANT in its line.
BUILTINS_LINT_PLANT = "SC_BUILTINS_LINT_PLANT"
BUILTINS_LINT_PLANT_LINES = (f"pub const {BUILTINS_LINT_PLANT}_CLIPPY: &'static str = \"planted\";",
                             f"pub const {BUILTINS_LINT_PLANT}_FMT:u8=0;")
PLANTS = {
    "docs": ("crates/pi-shell/src/lib.rs", "/// See [`NoSuchItemPlanted`].", "NoSuchItemPlanted"),
    "changelog": ("packages/browser-relay/CHANGELOG.md", "### Planted empty heading", "Planted empty heading"),
    "rustfmt": ("the first target root of each cargo workspace the row checks", "fn sc_rustfmt_plant(){}", "sc_rustfmt_plant"),
    "membench": ("crates/pi-shell/src/bash/vm/mod.rs", "k.callout_labels.reserve_exact(1 << 17);", "memory shell:"),
    "builtins-lint": ("crates/pi-builtins/src/lib.rs", " and ".join(BUILTINS_LINT_PLANT_LINES), BUILTINS_LINT_PLANT),
    # One comment line at the end of the root Cargo.toml, a file the lock records by its sha256: Bazel
    # must then name it, and the row's failure for it starts `@@//Cargo.toml:`.
    "bazel-lock": ("Cargo.toml", "# sami-checks plant: bazel-lock", "@@//Cargo.toml:"),
}
# The line of Shell::create the membench plant goes after: the kernel the shell owns is made there.
MEMBENCH_PLANT_AT = "let mut k = Kernel::new("
# The memory bench row (membench.sh): pi-shell's benches/memory.rs, built by `cargo bench --no-run`
# (cargo's bench profile, which inherits release) and run once, as `cargo bench` runs it. A target
# line holds `(target …) PASS` or `(target …) MISS` (benches/common's verdict after the target's
# bound); the bench's other lines hold numbers too, and the summary lists every line it printed,
# its stderr too (a panic, an assertion's values).
MEMBENCH_UNIT = "crates/pi-shell/benches/memory.rs"
MEMBENCH_TARGET = re.compile(r"\(target\b[^()]*\) (PASS|MISS)\b")


def stopped(exit_code):
    """Whether the time bound, a signal or a missing command ended a run (parse_plain's rule)."""
    return exit_code in ("124", "125", "126", "127", "137") or (exit_code.isdigit() and int(exit_code) > 128)


def first_line(text):
    return next((line.strip() for line in text.splitlines() if line.strip()), "")


def bench_executable(stream, name="memory"):
    """The executable of the bench target NAME in `cargo bench --no-run --message-format=json` output
    (STREAM), or None."""
    for line in read_lines(stream) or ():
        try:
            m = json.loads(line)
        except ValueError:
            continue
        t = m.get("target") if isinstance(m, dict) and m.get("reason") == "compiler-artifact" else None
        if isinstance(t, dict) and t.get("name") == name and "bench" in t.get("kind", []) and m.get("executable"):
            return m["executable"]
    return None


def parse_membench(unit, out, err, exit_code, secs, build_exit, build_log, row="membench"):
    """One run of pi-shell's memory bench: OUT its stdout, ERR its stderr, EXIT and SECS the run's;
    BUILD_EXIT and BUILD_LOG `cargo bench --no-run`'s (EXIT `-` when the build named no executable, so
    nothing ran). Every line the bench printed is kept, its stdout (bench_lines) and its stderr
    (bench_stderr), backticks as '. A target is a `(target …) PASS` or
    `(target …) MISS` (MEMBENCH_TARGET); a PASS or MISS anywhere else is no target. FAIL names each
    target that reads MISS (its line cut after the word) and, when no target missed, an exit other
    than 0 with the bench's panic line: so it reads the same whether the bench exits 0 on a MISS or
    not. PASS needs exit 0 and every target PASS. UNKNOWN: the bench did not build, nothing ran, no
    log, the time bound or a signal ended it, or it printed no target (its exit and panic line named)."""
    shown, errs = [], []

    def r(status, passed=0, failures=(), note=""):
        res = result(row, unit, "runner", status, exit_code, secs, passed, len(failures), failures=failures, note=note)
        res["bench_lines"] = list(shown)
        res["bench_stderr"] = list(errs)
        return res

    if build_exit != "0":
        said = [line.strip() for line in read_lines(build_log) or () if line.strip()]
        why = ("the time bound or a signal ended it" if stopped(build_exit)
               else next((line for line in said if line.startswith("error")), said[-1] if said else "no log"))
        spec = NO_SUCH_PACKAGE.search(why)
        if spec:
            return r("UNKNOWN", note=f"the tree has no package {spec.group(1)}, so the bench did not build "
                                    f"(cargo bench --no-run, exit {build_exit}): {why[:300]}")
        return r("UNKNOWN", note=f"the bench did not build (cargo bench --no-run, exit {build_exit}): {why[:300]}")
    if exit_code == "-":
        return r("UNKNOWN", note="cargo named no executable of the memory bench, so nothing ran")
    printed = read_lines(out)
    if printed is None:
        return r("UNKNOWN", note="no log of the bench's run")
    shown = [line.replace("`", "'") for line in printed if line.strip()]
    said = [line.replace("`", "'") for line in read_lines(err) or () if line.strip()]
    errs = said
    # A panic prints `thread '…' panicked at <place>:` and then its message on the next line.
    at = next((i for i, line in enumerate(said) if " panicked at " in line), None)
    why = (" ".join(s.strip() for s in said[at:at + 2]) if at is not None else said[-1].strip() if said else "")[:300]
    if stopped(exit_code):
        return r("UNKNOWN", note=f"exit {exit_code}: the time bound or a signal ended the bench")
    targets = [(line[:m.end()], m.group(1)) for line in shown for m in MEMBENCH_TARGET.finditer(line)]
    if not targets:
        return r("UNKNOWN", note=f"exit {exit_code}, and the bench printed no target ('(target …) PASS' or MISS)"
                 + (f": {why}" if why else ""))
    passes = [n for n, v in targets if v == "PASS"]
    misses = [n for n, v in targets if v == "MISS"]
    counted = f"{len(passes)} of {len(targets)} target(s) PASS, {len(misses)} MISS; exit {exit_code}"
    if misses or exit_code != "0":
        failures = misses or [f"exit {exit_code}: {why or 'no error line'}"]
        return r("FAIL", len(passes), failures, note=counted + (f" ({why})" if exit_code != "0" and why else ""))
    return r("PASS", len(passes), note=counted)


# The subagent memory row (subagent-memory.sh): Oh My Pi's memory test of 100 task subagents on the
# main thread, each holding the Python kernel its first eval started, run once by `bun test` with
# SUBAGENT_MEMORY_GATE=100. The test prints its figures on lines that start
# SUBAGENT_MEMORY_PREFIX: one for each sample while the helpers run (`t=`), one for each sample once
# every helper waits at the barrier, then the run's own (its workload, its baseline, its deciding
# sample). Only once its teardown has seen every process of the run exit does it print its result
# record (SUBAGENT_MEMORY_RESULT and one JSON object holding every figure of the verdict and each
# process it counted at the deciding sample and at the baseline), and then its own PASS or FAIL line,
# which the reader does not trust.
SUBAGENT_MEMORY_UNIT = "packages/coding-agent/test/subagent-memory.integration.test.ts"
# The test's gate: without it the test skips itself. A PI_TEST_ name, which the repository's test
# preload (scripts/test-env.ts) keeps while it clears the other PI_ names.
SUBAGENT_MEMORY_GATE = "PI_TEST_SUBAGENT_MEMORY_HELPERS"
SUBAGENT_MEMORY_PREFIX = "subagent memory: "
SUBAGENT_MEMORY_RESULT = SUBAGENT_MEMORY_PREFIX + "result "
# What the test prints, then its reason, when it skips itself on a host that cannot give a verdict
# (100 helpers without /proc/self/smaps_rollup), rather than for want of the gate.
SUBAGENT_MEMORY_SKIPPED = SUBAGENT_MEMORY_PREFIX + "skipped: "
# The row's measurement: what a result record must hold to be judged.
SUBAGENT_MEMORY_HELPERS = 100
SUBAGENT_MEMORY_BASH_CALLS = 20
SUBAGENT_MEMORY_PAYLOAD_BYTES = 40 * 1024
SUBAGENT_MEMORY_BARRIER_SAMPLES = 3
SUBAGENT_MEMORY_BOUND = 4 * 1024 ** 3
SUBAGENT_MEMORY_FIELDS = ("helpers", "bash_calls", "payload_bytes", "baseline", "parent", "kernels", "others", "growth",
                          "bound", "barrier_samples", "kernel_count")
# The one error a FAIL may carry: the test's assertion of the bound, after its result record.
SUBAGENT_MEMORY_BOUND_ERROR = "error: expect(received).toBeLessThanOrEqual(expected)"
# The test's controls (subagent-memory-plant): (file, anchor, text). The text goes in after the first
# line that holds the anchor, at that line's indent, or, for rss, takes the anchor's place in it. other
# starts, once the baseline is taken, a process with the run's marker that is no kernel and holds 4.5 GiB.
SUBAGENT_MEMORY_PLANTS = {
    "parent": ("packages/coding-agent/src/task/executor.ts", "sessionCreatedAt = performance.now();",
               "((globalThis as { subagentMemoryPlant?: Buffer[] }).subagentMemoryPlant ??= [])"
               ".push(Buffer.alloc(45 * 1024 * 1024, 1));"),
    "kernel": ("packages/coding-agent/src/eval/py/runner.py", "from __future__ import annotations",
               '_subagent_memory_plant = b"\\x01" * (45 * 1024 * 1024)'),
    "rss": (SUBAGENT_MEMORY_UNIT, 'const MEASURE = "Pss";', 'const MEASURE = "Rss";'),
    "other": (SUBAGENT_MEMORY_UNIT, "const growthOf = ",
              'Bun.spawn([python, "-c", "import time\\ndata = b\'x\' * (4608 << 20)\\ntime.sleep(3600)"], '
              '{ env: { ...process.env, TMPDIR: tmp }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });'),
}
SUBAGENT_MEMORY_ROLES = ("parent", "kernel", "other")


def bun_summary(printed):
    """bun test's summary in PRINTED: (tests, files, {word: count}) from its one `Ran N tests across M
    files.` line and the count lines just above it (`1 pass`, `0 fail`, `1 skip`, ...), or None when
    there is not exactly one such line, as when bun did not finish."""
    ran = [i for i, line in enumerate(printed) if re.match(r"^Ran \d+ tests? across \d+ files?\.", line)]
    if len(ran) != 1:
        return None
    tests, files = (int(n) for n in re.findall(r"\d+", printed[ran[0]])[:2])
    start = ran[0]
    while start > 0 and re.match(r"^\s*\d+ \S", printed[start - 1]):
        start -= 1
    counts = {m.group(2): int(m.group(1))
              for m in (re.match(r"^\s*(\d+) (\S.*?)\s*$", line) for line in printed[start:ran[0]])}
    return tests, files, counts


def parse_subagent_memory(unit, log, exit_code, secs, sweep_exit, sweep_log, row="subagent-memory"):
    """One `bun test` of the subagent memory test (LOG, its stdout and stderr), then the script's sweep
    of the run's processes (SWEEP_EXIT, and SWEEP_LOG, what it printed). The lines the test printed
    after its run (each SUBAGENT_MEMORY_PREFIX line but the samples while the helpers run) are kept as
    bench_lines, which the summary lists. The verdict is the reader's own, from the test's one result
    record: metric Pss, the row's workload (100 helpers, at least 20 bash calls of 40 KiB each), 100
    kernels, at least 3 barrier samples, the bound 4 GiB, smaps_rollup true, a verdict of PASS or FAIL,
    and the processes it counted at the deciding sample and at the baseline, each with its pid, start
    time, role (parent, kernel or other: any other process with the run's marker) and memory. The
    growth is the reader's sum over the deciding sample's processes less the sum over the baseline's;
    the record's growth, baseline, parent, kernels, others, kernel count and Pss and resident-sum growths
    must each equal what those lists give, the lists two samples of one run (one parent in each, the same
    pid and start time in both, no pid twice in either, each figure its Pss, no kernel at the baseline).
    At most the bound passes, and the record's verdict must agree. PASS also needs bun's exit 0 and its
    finished summary of one test in one file with `1 pass`, `0 fail` and no skip or todo; FAIL needs exit
    1, `0 pass`, `1 fail` and the bound's assertion as the test's only error. Both need the sweep's exit
    0: a process of the run that the sweep could not end, or any other error of it, leaves no verdict.
    Anything else is UNKNOWN, why named: no log; the time bound or a signal; a test that skipped itself
    (no record, and bun's summary with a skip or no test: for the reason its SUBAGENT_MEMORY_SKIPPED line
    names, a host without smaps_rollup, or else SUBAGENT_MEMORY_GATE did not reach it); no
    record or two (the test stopped before a complete measurement at the barrier or a verified teardown,
    or did not run); a record of another metric (the rss control) or that breaks another of those rules
    (another count of helpers, or a host without smaps_rollup, gives no verdict); a record that disagrees
    with its lists or whose lists are not two samples of one run; an exit or summary that disagrees;
    another error beside a FAIL record; or a failed sweep."""
    shown = []

    def r(status, failures=(), note=""):
        res = result(row, unit, "runner", status, exit_code, secs, int(status == "PASS"), len(failures),
                     failures=failures, note=note)
        res["bench_lines"] = list(shown)
        return res

    printed = read_lines(log)
    if printed is None:
        return r("UNKNOWN", note="no log of the test's run")
    shown = [line.replace("`", "'") for line in printed
             if line.startswith(SUBAGENT_MEMORY_PREFIX) and not line.startswith(SUBAGENT_MEMORY_PREFIX + "t=")]
    if sweep_exit != "0":
        said = [line.strip() for line in read_lines(sweep_log) or () if line.strip()]
        why = next((line for line in said if "error:" in line), said[-1] if said else "no log of the sweep")
        return r("UNKNOWN", note=f"the sweep of the run's processes failed (exit {sweep_exit}): {why[:300]}")
    error = next((line.strip() for line in printed if line.lstrip().startswith("error:")), "")[:300]
    if stopped(exit_code):
        return r("UNKNOWN", note=f"exit {exit_code}: the time bound or a signal ended the test")
    records = [line[len(SUBAGENT_MEMORY_RESULT):] for line in printed if line.startswith(SUBAGENT_MEMORY_RESULT)]
    summary = bun_summary(printed)
    if not records and summary is not None and (summary[0] == 0 or summary[2].get("skip", 0) > 0):
        tests, _, counts = summary
        counted = ", ".join(f"{n} {k}" for k, n in counts.items())
        why = next((line[len(SUBAGENT_MEMORY_SKIPPED):] for line in printed if line.startswith(SUBAGENT_MEMORY_SKIPPED)),
                   f"{SUBAGENT_MEMORY_GATE} did not reach it")
        return r("UNKNOWN", note=f"the test was skipped: {why} (bun: " + ("0 tests; " if tests == 0 else "") + f"{counted})")
    if len(records) != 1:
        return r("UNKNOWN", note=f"exit {exit_code}, and the test printed {len(records)} result records, not one"
                 + (f": {error}" if error else ""))
    try:
        rec = json.loads(records[0])
    except ValueError:
        rec = None
    if not isinstance(rec, dict):
        return r("UNKNOWN", note="the test's result record is no JSON object")
    if rec.get("metric") != "Pss":
        figures = ", ".join(f"{k} {rec[k]}" for k in ("growth", "pss_growth", "rss_growth", "bound") if k in rec)
        return r("UNKNOWN", note=f"the result's metric is {rec.get('metric')!r}, not 'Pss'"
                 + (f" ({figures})" if figures else ""))
    lacking = [k for k in SUBAGENT_MEMORY_FIELDS if not (isinstance(rec.get(k), int) and not isinstance(rec.get(k), bool))]
    if lacking:
        return r("UNKNOWN", note="the result record has no whole number for " + ", ".join(lacking))
    broken = [f"{k} {rec.get(k)}, {why}" for k, ok, why in (
        ("helpers", rec["helpers"] == SUBAGENT_MEMORY_HELPERS, f"not {SUBAGENT_MEMORY_HELPERS}"),
        ("bash_calls", rec["bash_calls"] >= SUBAGENT_MEMORY_BASH_CALLS, f"under {SUBAGENT_MEMORY_BASH_CALLS}"),
        ("payload_bytes", rec["payload_bytes"] == SUBAGENT_MEMORY_PAYLOAD_BYTES, f"not {SUBAGENT_MEMORY_PAYLOAD_BYTES}"),
        ("kernel_count", rec["kernel_count"] == SUBAGENT_MEMORY_HELPERS, f"not {SUBAGENT_MEMORY_HELPERS}"),
        ("barrier_samples", rec["barrier_samples"] >= SUBAGENT_MEMORY_BARRIER_SAMPLES,
         f"under {SUBAGENT_MEMORY_BARRIER_SAMPLES}"),
        ("bound", rec["bound"] == SUBAGENT_MEMORY_BOUND, f"not {SUBAGENT_MEMORY_BOUND}"),
        ("smaps_rollup", rec.get("smaps_rollup") is True, "not true"),
        ("verdict", rec.get("verdict") in ("PASS", "FAIL"), "not PASS or FAIL")) if not ok]
    if broken:
        return r("UNKNOWN", note="the result record is not the row's measurement: " + "; ".join(broken))
    lists = {}
    for key in ("processes", "baseline_processes"):
        entries = rec.get(key)
        if not isinstance(entries, list) or not all(
                isinstance(e, dict) and e.get("role") in SUBAGENT_MEMORY_ROLES
                and all(isinstance(e.get(k), int) and not isinstance(e.get(k), bool)
                        for k in ("pid", "start", "measured", "pss", "rss")) for e in entries):
            return r("UNKNOWN", note=f"the result record's {key} is no list of counted processes, each with a whole "
                     "pid, start, measured, pss and rss and a role of parent, kernel or other")
        lists[key] = entries
    procs, base = lists["processes"], lists["baseline_processes"]
    unlike = []
    for key, entries in lists.items():
        parents = sum(e["role"] == "parent" for e in entries)
        if parents != 1:
            unlike.append(f"{key} has {parents} parents, not one")
        if len({e["pid"] for e in entries}) != len(entries):
            unlike.append(f"{key} counts a pid twice")
        if any(e["measured"] != e["pss"] for e in entries):
            unlike.append(f"{key} has a figure that is not its Pss")
    if any(e["role"] == "kernel" for e in base):
        unlike.append("baseline_processes counts a kernel")
    parent_of = {key: [(e["pid"], e["start"]) for e in entries if e["role"] == "parent"] for key, entries in lists.items()}
    if not unlike and parent_of["processes"] != parent_of["baseline_processes"]:
        unlike.append(f"the baseline's parent (pid, start) {parent_of['baseline_processes'][0]} is not the deciding "
                      f"sample's {parent_of['processes'][0]}")
    if unlike:
        return r("UNKNOWN", note="the result record's processes are not two samples of one run: " + "; ".join(unlike))

    def total(entries, field="measured", role=None):
        return sum(e[field] for e in entries if role is None or e["role"] == role)

    growth = total(procs) - total(base)
    listed = {"growth": growth, "baseline": total(base), "parent": total(procs, role="parent"),
              "kernels": total(procs, role="kernel"), "others": total(procs, role="other"),
              "kernel_count": sum(e["role"] == "kernel" for e in procs),
              "pss_growth": total(procs, "pss") - total(base, "pss"),
              "rss_growth": total(procs, "rss") - total(base, "rss")}
    disagree = [f"{k} {rec.get(k)}, not {v}" for k, v in listed.items() if rec.get(k) != v]
    if disagree:
        return r("UNKNOWN", note="the result record disagrees with the processes it lists (the deciding sample's "
                 "less the baseline's): " + "; ".join(disagree))
    over = growth > SUBAGENT_MEMORY_BOUND
    cmp = ">" if over else "<="
    said = (f"growth {growth / 1024 ** 3:.2f} GiB {cmp} 4.00 GiB ({growth} {cmp} {SUBAGENT_MEMORY_BOUND} bytes), "
            f"the Pss of the parent, its {listed['kernel_count']} kernels and "
            f"{sum(e['role'] == 'other' for e in procs)} other process(es) with the run's marker at the largest of "
            f"{rec['barrier_samples']} barrier samples less that of the {len(base)} at the baseline; the sum of "
            f"resident sizes grew {listed['rss_growth']} bytes")
    verdict = "FAIL" if over else "PASS"
    if rec.get("verdict") != verdict:
        return r("UNKNOWN", note=f"the result record's verdict is {rec.get('verdict')!r} with {said}")
    if summary is None:
        return r("UNKNOWN", note=f"{verdict} by the record, with exit {exit_code}, but bun printed no finished "
                 "summary (one `Ran N tests across M files.` line)" + (f": {error}" if error else ""))
    tests, files, counts = summary
    want = ("1", 0, 1) if over else ("0", 1, 0)
    if (exit_code, tests, files, counts.get("pass"), counts.get("fail"), counts.get("skip", 0),
            counts.get("todo", 0)) != (want[0], 1, 1, want[1], want[2], 0, 0):
        counted = ", ".join(f"{n} {k}" for k, n in counts.items())
        return r("UNKNOWN", note=f"{verdict} by the record, but bun's exit {exit_code} and summary ({tests} test(s) "
                 f"across {files} file(s); {counted}) are not exit {want[0]} with one test in one file, "
                 f"{want[1]} pass, {want[2]} fail and no skip or todo")
    if over:
        errors = [line.strip() for line in printed if line.lstrip().startswith("error:")]
        if errors != [SUBAGENT_MEMORY_BOUND_ERROR]:
            return r("UNKNOWN", note="FAIL by the record, but the test's errors are not the bound's assertion alone: "
                     + ("; ".join(errors)[:300] or "no error line"))
        return r("FAIL", [said], note=f"exit {exit_code}")
    return r("PASS", note=said)


def cmd_subagent_memory_plant(what, tree):
    """Puts one of the subagent memory test's controls (SUBAGENT_MEMORY_PLANTS) in TREE and prints where."""
    if what not in SUBAGENT_MEMORY_PLANTS:
        sys.exit(f"::error::no subagent memory control '{what}' (one of {', '.join(SUBAGENT_MEMORY_PLANTS)})")
    path, anchor, text = SUBAGENT_MEMORY_PLANTS[what]
    p = os.path.join(tree, path)
    try:
        lines = open(p, encoding="utf-8").read().split("\n")
    except OSError as e:
        sys.exit(f"::error::{path} for the subagent memory control '{what}': {e.strerror}")
    at = next((i for i, line in enumerate(lines) if anchor in line), None)
    if at is None:
        sys.exit(f"::error::{path} has no line holding `{anchor}` for the subagent memory control '{what}'")
    if what == "rss":
        lines[at] = lines[at].replace(anchor, text)
    else:
        at += 1
        lines.insert(at, lines[at - 1][:len(lines[at - 1]) - len(lines[at - 1].lstrip())] + text)
    open(p, "w", encoding="utf-8").write("\n".join(lines))
    print(f"PLANT subagent-memory {what}: {path}:{at + 1}: {text}")


def parse_docs(unit, stream, log, exit_code, secs, row="docs"):
    """`cargo doc --message-format=json` (STREAM, its stdout) and its stderr (LOG). FAIL names each
    error of rustdoc's broken_intra_doc_links lint as `path:line:col: message (label)`. PASS needs
    exit 0, cargo's build-finished with success and no error. Any other end is UNKNOWN with its first
    error line. Backticks become ' so that a name reads as one code span in the summary."""
    try:
        text = open(stream, encoding="utf-8", errors="replace").read()
    except OSError:
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note="no cargo output")
    try:
        err = open(log, encoding="utf-8", errors="replace").read()
    except OSError:
        err = ""
    links, targets, others, finished = [], set(), [], None
    for line in text.splitlines():
        try:
            m = json.loads(line)
        except ValueError:
            continue
        if not isinstance(m, dict):
            continue
        if m.get("reason") == "build-finished":
            finished = m.get("success")
        d = m.get("message") if m.get("reason") == "compiler-message" else None
        # rustc gives an internal compiler error the level `error: internal compiler error`.
        if not isinstance(d, dict) or not str(d.get("level", "")).startswith("error"):
            continue
        if (d.get("code") or {}).get("code") == DOCS_LINT:
            spans = d.get("spans") or [{}]
            sp = next((s for s in spans if s.get("is_primary")), spans[0])
            name = f"{sp.get('file_name', '?')}:{sp.get('line_start', '?')}:{sp.get('column_start', '?')}: {d.get('message', '')}"
            if sp.get("label"):
                name += f" ({sp['label']})"
            name = name.replace("`", "'")
            if name not in links:
                links.append(name)
                targets.add(d.get("message", ""))
        elif not d.get("message", "").startswith("aborting due to"):
            others.append(first_line(d.get("rendered") or d.get("message", "")))
    if stopped(exit_code):
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note=f"exit {exit_code}: the time bound or a signal ended it")
    if links:
        note = f"{len(links)} broken intra-doc link(s), to {len(targets)} distinct target(s)"
        if others:
            note += f"; and {len(others)} other error(s), the first: {others[0]}"
        return result(row, unit, "runner", "FAIL", exit_code, secs, 0, len(links), failures=links, note=note)
    if exit_code == "0" and finished is True and not others:
        return result(row, unit, "runner", "PASS", exit_code, secs, 1, note="no broken intra-doc link")
    why = others[0] if others else next((line.strip() for line in err.splitlines() if line.startswith("error")), "")
    if not why and exit_code == "0":
        why = "cargo reported no successful build-finished"
    # `cargo doc -p <crate>` of a crate the tested commit does not have (docs.sh names the fork's own):
    # nothing was documented, so the row read nothing. Name the crate, as the clippy row's units do.
    spec = NO_SUCH_PACKAGE.search(why)
    if spec:
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs,
                      note=f"the tree has no package {spec.group(1)}, so nothing was documented: exit {exit_code}: {why}")
    return result(row, unit, "runner", "UNKNOWN", exit_code, secs,
                  note=f"exit {exit_code}, and no broken-link error: {why or 'no error line'}")


def changed_lines(diff_path):
    """{path: (the old file's line of the first change, the first 4 changed lines)} of each file's
    first hunk in `diff -u` output whose new-file label is b/<path>. Hunk lengths are counted, so a
    removed line that starts `-- ` is not read as a file header."""
    out, cur = {}, None
    try:
        lines = open(diff_path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        return out
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("--- ") and i + 1 < len(lines) and lines[i + 1].startswith("+++ b/"):
            cur = lines[i + 1][len("+++ b/"):]
            i += 2
            continue
        m = re.match(r"@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@", line)
        i += 1
        if not m or cur is None:
            continue
        old, n_old, n_new = int(m.group(1)), int(m.group(2) or 1), int(m.group(3) or 1)
        first, changed = None, []
        while (n_old > 0 or n_new > 0) and i < len(lines):
            tag = lines[i][:1] or " "
            if tag in "-+" and first is None:
                first = old
            if tag in "-+" and len(changed) < 4:
                changed.append(lines[i])
            if tag in " -":
                old += 1
                n_old -= 1
            if tag in " +":
                n_new -= 1
            i += 1
        if cur not in out and first is not None:
            out[cur] = (first, changed)
    return out


def parse_changelog(log, exit_code, secs, files, diff, write_exit="0", row="changelog", unit="changelogs"):
    """fix-changelogs.ts --check (LOG, its stdout and stderr) over FILES CHANGELOGs. PASS on exit 0
    with its clean line; FAIL on exit 1 with its list of the files it would rewrite, each named with
    its counts and the first lines the rewrite changes (DIFF: changelog.sh's `diff -u` of each file
    before and after the tool's write mode, which exited WRITE_EXIT); any other end (the tool's own
    error) is UNKNOWN with its message."""
    try:
        text = open(log, encoding="utf-8", errors="replace").read()
    except OSError:
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note="no log")
    n = int(files)
    if stopped(exit_code):
        return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note=f"exit {exit_code}: the time bound or a signal ended it")
    clean, fixed = CHANGELOG_CLEAN.search(text), CHANGELOG_FIXED.search(text)
    if exit_code == "0" and clean and not fixed:
        return result(row, unit, "runner", "PASS", exit_code, secs, n, note=f"{n} CHANGELOGs, clean since {clean.group(1)}")
    listed = CHANGELOG_FILE.findall(text[fixed.end():]) if fixed else []
    if exit_code == "1" and listed and len(listed) == int(fixed.group(1)):
        heads = changed_lines(diff)
        fails = []
        for path, counts in listed:
            h = heads.get(path)
            gone = "the write run left it unchanged" if write_exit == "0" else f"the write run failed (exit {write_exit})"
            where = f"from line {h[0]}: " + " | ".join(h[1]) if h else gone
            fails.append(f"{path}: {counts}; {where}"[:400].replace("`", "'"))
        note = f"{len(listed)} of {n} CHANGELOGs would be rewritten (since {fixed.group(2)})"
        extra = sorted(set(heads) - {p for p, _ in listed})
        if extra:
            note += "; the write run also changed " + ", ".join(extra)
        return result(row, unit, "runner", "FAIL", exit_code, secs, n - len(listed), len(listed), failures=fails, note=note)
    said = " / ".join(line.strip() for line in text.splitlines() if line.strip())
    return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note=f"exit {exit_code}: {said[:400] or 'no output'}")


# The rustfmt row (rustfmt.sh): `cargo fmt --all --check -v` in each cargo workspace the gate builds,
# the root one and each one .github/sami/rust-test-cargo-workspaces.txt lists (rust-test-parity.sh
# fails while a tracked Cargo.toml outside the root workspace is missing there; the Rust tests run
# each one listed). rustfmt reads the rustfmt.toml nearest each file, so a workspace with none of its
# own takes the root's, as a developer's `cargo fmt` there does.
RUSTFMT_WORKSPACES_LIST = ".github/sami/rust-test-cargo-workspaces.txt"
# `cargo fmt -v` lists each target root it gives rustfmt (`[lib (2024)] "<path>"`); `--check` prints
# `Diff in <path>:<line>:` before each block of changes, then its lines (` `, `-`, `+`), and
# `Incorrect newline style in <path>` for a file whose line endings rustfmt.toml's newline_style
# forbids. rustfmt's own errors start `error` or `Error` (`Error writing files: failed to resolve
# mod ...` skips a whole crate root). An `error[internal]: ...` whose next line places it
# (`--> <path>:<line>:<line>:<column>`) is one line of a file rustfmt read and formatted, but could
# not format cleanly (`left behind trailing whitespace`; `line formatted, but exceeded maximum
# width` when the config asks): a place of that line, not a file it could not read.
RUSTFMT_TARGET = re.compile(r'^\[[^\]]+\] "(.+)"$')
RUSTFMT_DIFF = re.compile(r"^Diff in (.+):(\d+):$")
RUSTFMT_NEWLINE = re.compile(r"^Incorrect newline style in (.+)$")
RUSTFMT_INTERNAL = re.compile(r"^error\[internal\]: (.+)$")
RUSTFMT_AT = re.compile(r"^\s*--> (.+):(\d+):\d+:\d+$")
# rustfmt's own -v (`cargo fmt ... -- -v`) names each file it formats or checks: a file its
# rustfmt.toml ignores, or a module under #[rustfmt::skip], is never named.
RUSTFMT_FORMATTING = re.compile(r"^Formatting (.+)$")
# rustfmt's -v names the config it takes for each target root before it checks that root and its
# modules, which take the root's config, whatever config files lie nearer them.
RUSTFMT_CONFIG = re.compile(r"^Using rustfmt config file (.+) for (.+)$")
DIFF_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def rustfmt_workspaces(path=None):
    """The manifests of the cargo workspaces the rustfmt row checks, relative to the tree: Cargo.toml,
    then the first word of each entry line of the list (by default the tested commit's, tree_list), as
    rust-test-lists.sh's list_entries reads it, in its order. A list that is not there, or one
    reached through a link, stops sc.py by name (tested_list_lines): the row would otherwise check
    the root workspace alone and say nothing of the list it could not read."""
    out = ["Cargo.toml"]
    for line in tested_list_lines(tree_list(RUSTFMT_WORKSPACES_LIST) if path is None else path, "list of cargo workspaces"):
        if line.strip() and not line.startswith("#") and line.split()[0] not in out:
            out.append(line.split()[0])
    return out


def read_rustfmt(log, tree):
    """What one `cargo fmt --all --check -v -- -v` log, run under TREE, says: (target roots, places,
    error lines, the files rustfmt checked, the log's lines), or None when there is no log. A place is
    a dict: `name`, `path:line: the first line it rewrites` (each run of changed lines in a block is a
    place, at its line in the file as it is) or `path: newline style`, with the path from TREE's root
    and backticks as ' so that it reads as one code span; `path`; and, for a run, `line` (its first
    line in the file as it is), `removed` (how many of the file's lines it rewrites) and `run` (its
    `-` and `+` lines). An `error[internal]` with a `-->` line is a place too. Its line is a line of
    rustfmt's output, not of the file (one source line rustfmt writes as four moves the errors after
    it by four), so it is mapped back through the file's runs: a line between runs is the source
    line as far from them; a line inside a run is that run's (its first removed line, its count of
    removed lines). Its `run` is the error's words and its line in that run, so two errors in one run
    stay two: `path:line: <the error> (rustfmt's error[internal], output line N)`."""
    try:
        # rustfmt's -v marks the end of each line of a diff with ⏎; a line is read without it.
        lines = [x[:-1] if x.endswith("⏎") else x for x in open(log, encoding="utf-8", errors="replace").read().splitlines()]
    except OSError:
        return None
    prefix = tree.rstrip("/") + "/"

    def rel(p):
        return p[len(prefix):] if p.startswith(prefix) else p

    def what(run):
        """The words for one run of changed lines: its first removed line, else what it adds."""
        gone = next((b[1:].strip() for b in run if b.startswith("-") and b[1:].strip()), None)
        if gone:
            return gone
        if any(b.startswith("-") for b in run):
            return "removes a blank line"
        new = next((b[1:].strip() for b in run if b.startswith("+") and b[1:].strip()), None)
        return f"adds {new}" if new else "adds a blank line"

    # checked: {each file rustfmt checked: the config file it took for that file's target root, or
    # None when it named none (rustfmt's defaults)}. A new rustfmt invocation starts with none.
    targets, places, errors, checked, config = [], [], [], {}, None
    # runs: {path: [(the run's first original line, lines it removes, lines it adds)]}, in order;
    # internal: [(path, output line, the error's words)], placed once every run is read.
    runs, internal = {}, []

    def add(place):
        place["name"] = place["name"].replace("`", "'")
        if all(place["name"] != p["name"] for p in places):
            places.append(place)

    for i, line in enumerate(lines):
        t, d, nl, f = RUSTFMT_TARGET.match(line), RUSTFMT_DIFF.match(line), RUSTFMT_NEWLINE.match(line), RUSTFMT_FORMATTING.match(line)
        c = RUSTFMT_CONFIG.match(line)
        if line.startswith("rustfmt "):
            config = None
        if c:
            config = c.group(1)
        elif t:
            targets.append(rel(t.group(1)))
        elif f:
            checked[rel(f.group(1))] = config
        elif d:
            # A block holds every change with fewer than three unchanged lines between them, and its
            # number is the original file's line of its first line: each run of changed lines is a
            # place, at the original line its first removed line had (an added run: the line it
            # goes before). Unchanged and removed lines move the original line on; added ones do not.
            at, run, start, path = int(d.group(2)), [], None, rel(d.group(1))
            for b in lines[i + 1:] + [""]:
                if b[:1] in ("-", "+") and not RUSTFMT_DIFF.match(b):
                    start = at if start is None else start
                    run.append(b)
                    at += b[:1] == "-"
                    continue
                if run:
                    add({"name": f"{path}:{start}: {what(run)[:160]}", "path": path, "line": start,
                         "removed": sum(b[:1] == "-" for b in run), "run": tuple(run)})
                    runs.setdefault(path, []).append((start, sum(b[:1] == "-" for b in run), sum(b[:1] == "+" for b in run)))
                    run, start = [], None
                if b[:1] != " " or RUSTFMT_DIFF.match(b):
                    break
                at += 1
        elif nl:
            add({"name": f"{rel(nl.group(1))}: newline style (rustfmt.toml's newline_style)", "path": rel(nl.group(1))})
        elif line.startswith(("error", "Error")):
            e, at = RUSTFMT_INTERNAL.match(line), RUSTFMT_AT.match(lines[i + 1]) if i + 1 < len(lines) else None
            if e and at:
                internal.append((rel(at.group(1)), int(at.group(2)), e.group(1)))
            else:
                errors.append(line.strip())
    for path, n, words in internal:
        # Output line n back to the file's line, through the file's runs in order: before a run it
        # is as far from the run's start as in the output; inside one it is that run's.
        shift, src, removed, offset = 0, None, 1, 0
        for start, minus, plus in sorted(runs.get(path, [])):
            if n < start + shift:
                break
            if n < start + shift + plus:
                src, removed, offset = start, minus, n - (start + shift)
                break
            shift += plus - minus
        if src is None:
            src = n - shift
        add({"name": f"{path}:{src}: {words[:160]} (rustfmt's error[internal], output line {n})", "path": path, "line": src,
             "removed": removed, "run": ("error[internal]", words, offset)})
    return targets, places, errors, checked, lines


def read_fork_diff(path):
    """rustfmt.sh's record of the fork's changes from the upstream base: for each file with places, a
    `### <path>` line (the path as rustfmt printed it, relative to the tree) and then the hunk headers
    of `git diff -U0 <base> -- <that file>`. {file: [(base start, base count, tree start, tree
    count), ...]}, or None when it cannot be read. A file with no hunk is the base's, unchanged; a
    file it does not name was not read."""
    lines = read_lines(path)
    if lines is None:
        return None
    out, cur = {}, None
    for line in lines:
        h = DIFF_HUNK.match(line)
        if line.startswith("### "):
            cur = line[4:]
            out.setdefault(cur, [])
        elif h and cur is not None:
            a, b, c, d = (int(x) if x is not None else 1 for x in h.groups())
            out[cur].append((a, b, c, d))
    return out


def base_line(hunks, n):
    """The base's line for line N of the file in the tree, through the fork's hunks of that file;
    None when the fork changed or added line N."""
    shift = 0
    for a, b, c, d in hunks:
        if d and c <= n < c + d:
            return None
        # A hunk ends before line N: one that adds lines ends at its last; one that only removes
        # lines (count 0) sits after line c, so it is before N when c < N.
        if (d and c + d <= n) or (not d and c < n):
            shift += b - d
    return n + shift


# What rustfmt skips in a file its check still names: an item under #[rustfmt::skip] (a path, so
# `rustfmt :: skip` is the same), or the older cfg_attr spelling, whose lines the check never read.
RUSTFMT_SKIP = re.compile(rb"rustfmt\s*::\s*skip|rustfmt_skip")


def newline_violations(root, path, config):
    """The lines of ROOT/PATH whose ending its newline_style forbids, with the style. The style is the
    one in CONFIG, the config file rustfmt reported for the file's target root, read as TOML; Auto
    when CONFIG is None or does not set it. Unix and Native (this runner is Linux) forbid CR LF,
    Windows forbids a bare LF, and Auto forbids an ending other than the file's first. (None, why)
    when the file or its config cannot be read."""
    try:
        lines = open(os.path.join(root, path), "rb").read().split(b"\n")[:-1]
    except OSError:
        return None, f"{path} could not be read"
    style = "Auto"
    if config is not None:
        try:
            style = tomllib.loads(open(config, encoding="utf-8").read()).get("newline_style", "Auto")
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as e:
            return None, f"{config} could not be read as TOML: {e}"
    crlf = [line.endswith(b"\r") for line in lines]
    if style in ("Unix", "Native"):
        bad = [i for i, c in enumerate(crlf, 1) if c]
    elif style == "Windows":
        bad = [i for i, c in enumerate(crlf, 1) if not c]
    elif style == "Auto":
        bad = [i for i, c in enumerate(crlf, 1) if crlf and c != crlf[0]]
    else:
        return None, f"newline_style {style!r} is no style the row reads"
    return set(bad), style


def sort_rustfmt_places(places, base_places, checked, fork, tree, base_tree, tree_checked):
    """Each place of the tree as upstream's own, the fork's, or unsorted, with the reason for an
    unsorted one: ([upstream's], [the fork's], [(place, why)]). A place in a file the base lacks is
    the fork's. Elsewhere its file must be one the base's run checked (CHECKED) and one the fork's
    diff names (FORK), or it is unsorted. A run is upstream's own when every line it rewrites is a
    line of the base the fork left as it is, and the base has the same run at the line they map to;
    a run on a line the fork changed or added is the fork's, and so is one on unchanged lines the
    base does not fail (a fork change elsewhere, as in rustfmt.toml, brought it), unless the base's
    file has items rustfmt skips, which its check did not read: that run is unsorted. Forbidden line
    endings are upstream's own when the base fails them in that file and each line of the tree whose
    ending the tree's newline_style forbids maps to a line of the base whose ending the base's
    forbids, each side's style from the config its run reported for the file (CHECKED and
    TREE_CHECKED); a report with no such line in the tree is unsorted."""
    # Keyed by line and run together: a diff run and a placed error[internal] can share a line.
    at_base = {(p["path"], p["line"], p["run"]) for p in base_places if "run" in p}
    newline_at_base = {p["path"] for p in base_places if "run" not in p}
    upstream, mine, unsorted = [], [], []
    for p in places:
        path = p["path"]
        if not os.path.exists(os.path.join(base_tree, path)):
            mine.append(p["name"])
            continue
        if path not in checked:
            unsorted.append((p["name"], f"the upstream base's run did not check {path}"))
            continue
        if path not in fork:
            unsorted.append((p["name"], f"no diff of {path} from the upstream base"))
            continue
        hunks = fork[path]
        if "run" not in p:
            if path not in tree_checked:
                unsorted.append((p["name"], f"the tree's run named no config for {path}"))
                continue
            (here, style), (there, base_why) = newline_violations(tree, path, tree_checked[path]), newline_violations(base_tree, path, checked[path])
            if here is None or there is None:
                unsorted.append((p["name"], style if here is None else f"at the upstream base: {base_why}"))
            elif not here:
                unsorted.append((p["name"], f"no line of {path} has an ending its newline_style ({style}) forbids"))
            elif path in newline_at_base and all(base_line(hunks, n) in there for n in here):
                upstream.append(p["name"])
            else:
                mine.append(p["name"])
            continue
        rewritten = [p["line"] + k for k in range(max(p["removed"], 1))]
        mapped = [base_line(hunks, n) for n in rewritten]
        if None in mapped or mapped != list(range(mapped[0], mapped[0] + len(mapped))):
            mine.append(p["name"])
        elif (path, mapped[0], p["run"]) in at_base:
            upstream.append(p["name"])
        elif RUSTFMT_SKIP.search(open(os.path.join(base_tree, path), "rb").read()):
            unsorted.append((p["name"], f"the upstream base's {path} has items rustfmt skips, which its check did not read"))
        else:
            mine.append(p["name"])
    return upstream, mine, unsorted


def parse_rustfmt(unit, log, exit_code, secs, tree, base_log="-", base_exit="-", base_tree="-", base_sha="-", fork_diff="-",
                  row="rustfmt"):
    """One workspace's `cargo fmt --all --check -v -- -v` (LOG: its stdout and stderr), run in the
    directory of the manifest UNIT under TREE, against the same run at the tree's upstream base
    (BASE_LOG and BASE_EXIT, run under BASE_TREE, the merge base BASE_SHA of the tree and upstream's
    main; BASE_EXIT `absent` when the base has no UNIT, `-` when the base could not be set up,
    BASE_LOG then the setup's log) and the fork's changes from the base (FORK_DIFF, `git diff -U0`
    of the files with places). Each place rustfmt would change (read_rustfmt) is upstream's own,
    the fork's or unsorted (sort_rustfmt_places). FAIL names each place of the fork's, and lists the
    others; KNOWN is a unit whose every place is upstream's own, each listed (upstream_places). PASS
    needs exit 0, a target root listed and no place; it reads no base. Anything else is UNKNOWN: a
    manifest the tree lacks, no log, the time bound or a signal, no target root listed (nothing was
    checked), an error line (a file or crate rustfmt could not read, so its places are unread; those
    it read are still named), an exit that disagrees with the places (0 with some, 1 with none),
    places with no clean read of the base or of the fork's diff to sort them by, or a place the base
    did not check."""
    def r(status, passed=0, failures=(), note="", upstream=(), unsorted=()):
        res = result(row, unit, "runner", status, exit_code, secs, passed, len(failures), failures=failures, note=note)
        res["upstream_places"] = list(upstream)
        res["unsorted_places"] = [f"{n} ({why})".replace("`", "'") for n, why in unsorted]
        res["upstream_base"] = "" if base_sha == "-" else base_sha
        return res

    if not os.path.isfile(os.path.join(tree, unit)):
        return r("UNKNOWN", note=f"the tree has no {unit}")
    got = read_rustfmt(log, tree)
    if got is None:
        return r("UNKNOWN", note="no log")
    if stopped(exit_code):
        return r("UNKNOWN", note=f"exit {exit_code}: the time bound or a signal ended it")
    targets, places, errors, tree_checked, lines = got
    names = [p["name"] for p in places]
    found = f"{len(places)} place(s) in {len({p['path'] for p in places})} file(s) rustfmt would change"
    if errors:
        return r("UNKNOWN", failures=names, note=f"rustfmt could not read every file: {errors[0][:300]}" + (f"; {found}" if places else ""))
    if not targets:
        said = next((line.strip() for line in lines if line.strip()), "no output")
        return r("UNKNOWN", note=f"exit {exit_code}, and cargo fmt listed no target root, so it checked nothing: {said[:300]}")
    if exit_code == "0" and not places:
        return r("PASS", len(targets), note=f"{len(targets)} target root(s), formatted")
    if exit_code != "1" or not places:
        return r("UNKNOWN", failures=names, note=f"exit {exit_code} with {found}")
    # Each place is upstream's own or a fork change's, by the same run at the upstream base.
    at = "the upstream base" + ("" if base_sha == "-" else f" `{base_sha[:12]}`")
    found += f", from {len(targets)} target root(s)"
    if base_exit == "absent":
        return r("FAIL", failures=names, note=f"{found}, each a fork change's: {at} has no {unit}")
    why, bgot, fork = None, None, None
    if base_exit == "-":
        said = [line.strip() for line in read_lines(base_log) or () if line.strip()]
        why = "it was not set up: " + (said[-1][:200] if said else "no log")
    else:
        bgot = read_rustfmt(base_log, base_tree)
        fork = read_fork_diff(fork_diff)
        if bgot is None:
            why = "no log"
        elif stopped(base_exit):
            why = f"exit {base_exit}: the time bound or a signal ended it"
        elif bgot[2]:
            why = f"rustfmt could not read every file there: {bgot[2][0][:200]}"
        elif not bgot[0]:
            why = "cargo fmt listed no target root there"
        elif not bgot[3]:
            why = "its run named no file it checked (rustfmt's own -v)"
        elif (base_exit, bool(bgot[1])) not in (("0", False), ("1", True)):
            why = f"exit {base_exit} with {len(bgot[1])} place(s) there"
        elif fork is None:
            why = "no diff of the fork's changes from it"
    if why:
        return r("UNKNOWN", unsorted=[(n, f"{at} could not be read: {why}") for n in names],
                 note=f"{found}, none sorted into upstream's own or the fork's: {at} could not be read ({why})")
    upstream, mine, unsorted = sort_rustfmt_places(places, bgot[1], bgot[3], fork, tree, base_tree, tree_checked)
    told = f"{len(mine)} a fork change's, {len(upstream)} upstream's own (the same run fails at {at} on the lines the fork left as they are)"
    if unsorted:
        told += f", {len(unsorted)} unsorted"
    if mine:
        return r("FAIL", failures=mine, upstream=upstream, unsorted=unsorted, note=f"{found}: {told}")
    if unsorted:
        return r("UNKNOWN", upstream=upstream, unsorted=unsorted, note=f"{found}: {told}")
    return r("KNOWN", upstream=upstream, note=f"{found}, each upstream's own: the same run fails at {at} on the lines the fork left as they are")


def rustfmt_plant_target(meta, tree):
    """Where the rustfmt plant goes in one workspace (META: its `cargo metadata --no-deps`): the root
    source file of its first library or binary target, by manifest path, a library first (in this
    tree, pi-ast's lib.rs for the root workspace, outside rustfmt.toml's ignore), relative to TREE.
    None when it has neither."""
    prefix = tree.rstrip("/") + "/"
    best = None
    for p in meta.get("packages", []):
        for t in p.get("targets", []):
            kinds = set(t.get("kind", []))
            rank = 0 if kinds & {"lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"} else 1 if "bin" in kinds else None
            if rank is not None:
                key = (p.get("manifest_path", ""), rank, t.get("src_path", ""))
                best = key if best is None or key < best else best
    if best is None:
        return None
    return best[2][len(prefix):] if best[2].startswith(prefix) else best[2]


def plant_rustfmt(tree):
    """The rustfmt row's plant: PLANTS' function line appended to each listed workspace's first
    target root."""
    _, text, _ = PLANTS["rustfmt"]
    for m in rustfmt_workspaces():
        try:
            meta = json.loads(subprocess.run(["cargo", "metadata", "--no-deps", "--format-version", "1", "--manifest-path",
                                              os.path.join(tree, m)], capture_output=True, text=True, check=True).stdout)
        except (OSError, subprocess.CalledProcessError, ValueError) as e:
            sys.exit(f"::error::cargo metadata of {m} failed, so the rustfmt plant has no place there: {e}")
        path = rustfmt_plant_target(meta, tree)
        if path is None:
            sys.exit(f"::error::{m} has no library or binary target for the rustfmt plant")
        p = os.path.join(tree, path)
        body = open(p, encoding="utf-8").read()
        # A blank line first, so that a last line rustfmt would change too stays a place of its own.
        body += ("" if body.endswith("\n") else "\n") + "\n" + text + "\n"
        open(p, "w", encoding="utf-8").write(body)
        print(f"PLANT rustfmt: {m}: {path}:{body.count(chr(10))}: {text}")


# A TOML table header (`[a.b]` or `[[a]]`), its name stripped.
TOML_HEADER = re.compile(r"^\s*\[{1,2}\s*([^\[\]]+?)\s*\]{1,2}\s*(?:#.*)?$")


def builtins_lint_lift_manifest(text):
    """A crate manifest's TEXT with its own lint levels replaced by the workspace's, the levels every
    other crate of the workspace takes: each [lints] table (`[lints]`, `[lints.<tool>]`) left out, and
    `[lints] workspace = true` added. None unless the result reads as TOML, sets lints to
    {workspace = true} and keeps every other key of TEXT as it was."""
    out, skip = [], False
    for line in text.splitlines():
        h = TOML_HEADER.match(line)
        if h:
            name = h.group(1).replace(" ", "")
            skip = name == "lints" or name.startswith("lints.")
        if not skip:
            out.append(line)
    new = "\n".join(out).rstrip("\n") + "\n\n[lints]\nworkspace = true\n"
    try:
        before, after = tomllib.loads(text), tomllib.loads(new)
    except tomllib.TOMLDecodeError:
        return None
    before.pop("lints", None)
    lints = after.pop("lints", None)
    return new if lints == {"workspace": True} and after == before else None


def builtins_lint_lift_rustfmt(text, files):
    """rustfmt.toml's TEXT with each `ignore` pattern that holds one of FILES (paths relative to the
    file's directory) left out, the key too when none is left: (the new text, the patterns left out),
    or (TEXT, []) when no pattern holds one. A pattern holds a file when it matches it as a glob, or
    as a directory the file is under. None unless the result reads as TOML and keeps every other key
    and pattern of TEXT as it was."""
    try:
        before = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return None
    pats = before.get("ignore", [])
    if not isinstance(pats, list) or not all(isinstance(p, str) for p in pats):
        return None

    def holds(p):
        return any(fnmatch.fnmatchcase(f, p) or fnmatch.fnmatchcase(f, p.rstrip("/") + "/*") for f in files)

    gone = [p for p in pats if holds(p)]
    if not gone:
        return text, []
    kept = [p for p in pats if p not in gone]
    lines = text.split("\n")
    start = next((i for i, line in enumerate(lines) if re.match(r"^\s*ignore\s*=", line)), None)
    end, depth = None, 0
    for i in range(start if start is not None else len(lines), len(lines)):
        depth += lines[i].count("[") - lines[i].count("]")
        if depth <= 0:
            end = i
            break
    if end is None:
        return None
    new = "\n".join(lines[:start] + ([f"ignore = {json.dumps(kept)}"] if kept else []) + lines[end + 1:])
    try:
        after = tomllib.loads(new)
    except tomllib.TOMLDecodeError:
        return None
    want = {k: v for k, v in before.items() if k != "ignore"}
    if kept:
        want["ignore"] = kept
    return (new, gone) if after == want else None


def cmd_builtins_lint_lift(tree, crate_dir):
    """Lifts the crate at TREE/CRATE_DIR out of its own opt-outs for the builtins-lint row: its
    Cargo.toml's [lints] (builtins_lint_lift_manifest), and each `ignore` pattern that holds one of
    its .rs files in every rustfmt config rustfmt could take for them (builtins_lint_lift_rustfmt):
    `.rustfmt.toml` and `rustfmt.toml` (rustfmt reads the first of the two) in each directory that
    holds a .rs file of the crate or lies above one, up to TREE, each pattern read relative to its
    file's directory. Prints what it changed; stops the job when it cannot, so that the row reads
    UNKNOWN rather than a check of the crate as it opts out. Whether rustfmt then read the crate is
    the rustfmt unit's own check (parse_builtins_rustfmt: each target root named as checked)."""
    if crate_dir == "-":
        sys.exit(f"::error::the tree has no package {BUILTINS_LINT_CRATE} to lift")
    manifest = os.path.join(tree, crate_dir, "Cargo.toml")
    new = builtins_lint_lift_manifest(open(manifest, encoding="utf-8").read())
    if new is None:
        sys.exit(f"::error::{crate_dir}/Cargo.toml: its [lints] could not be replaced by `[lints] workspace = true`")
    open(manifest, "w", encoding="utf-8").write(new)
    print(f"LIFT {crate_dir}/Cargo.toml: [lints] workspace = true, the workspace's lint levels")
    files = sorted(os.path.relpath(os.path.join(dp, f), tree) for dp, _, fs in os.walk(os.path.join(tree, crate_dir))
                   for f in fs if f.endswith(".rs"))
    dirs = set()
    for f in files:
        d = os.path.dirname(f)
        while d not in dirs:
            dirs.add(d)
            if not d:
                break
            d = os.path.dirname(d)
    configs = [os.path.join(d, n) for d in sorted(dirs) for n in (".rustfmt.toml", "rustfmt.toml") if os.path.isfile(os.path.join(tree, d, n))]
    if not configs:
        print(f"LIFT rustfmt: no rustfmt config at or above {crate_dir}")
    for config in configs:
        here = os.path.dirname(config)
        got = builtins_lint_lift_rustfmt(open(os.path.join(tree, config), encoding="utf-8").read(),
                                         [os.path.relpath(f, here or ".") for f in files])
        if got is None:
            sys.exit(f"::error::{config}: the ignore patterns that hold {crate_dir} could not be left out")
        new, gone = got
        if gone:
            open(os.path.join(tree, config), "w", encoding="utf-8").write(new)
            print(f"LIFT {config}: ignore no longer holds {', '.join(gone)}")
        else:
            print(f"LIFT {config}: no ignore pattern holds {crate_dir}")


def read_dep_info(path, target):
    """The files a rustc dep-info file (PATH) names as TARGET's prerequisites, from its rule for a
    file of TARGET's name; None when it cannot be read or has no such rule."""
    lines = read_lines(path)
    if lines is None:
        return None
    name = os.path.basename(target)
    for line in lines:
        head, sep, rest = line.partition(": ")
        if sep and os.path.basename(head) == name:
            return [p.replace("\\ ", " ") for p in re.split(r"(?<!\\) ", rest.strip()) if p]
    return None


def lint_read(log, tree, crate_dir):
    """What one `cargo clippy --message-format=json` of the crate in CRATE_DIR says, run under TREE
    with every lint capped at warn: (findings, errors, the files rustc read, unread line numbers), or
    None when there is no log. A finding is a warning with a code and a primary span in a file under
    CRATE_DIR, a dict: path, line and end (its first primary span's first and last lines), col, code,
    message, and spans (each primary span as [path, first line, last line, column]: a lint can mark
    more than one place); the same finding in two of the crate's targets (the library and its tests)
    is one. An error is any message at an error level: with every lint a warning, the compiler's own.
    The files
    rustc read are those under CRATE_DIR that the dep-info of each compiled target of the crate names
    (cargo's compiler-artifact names its .rmeta; rustc writes the .d beside it), relative to TREE: the
    files it linted. None when no target of the crate was compiled, or one's dep-info cannot be read."""
    got = cargo_messages(log)
    if got is None:
        return None
    events, unread = got
    prefix = os.path.realpath(tree).rstrip("/") + "/"
    crate = crate_dir.rstrip("/") + "/"
    manifest = os.path.realpath(os.path.join(tree, crate_dir, "Cargo.toml"))

    def rel(p):
        if os.path.isabs(p):
            p = os.path.realpath(p)
            return p[len(prefix):] if p.startswith(prefix) else p
        return os.path.normpath(p)

    findings, seen, errors, read, targets, unreadable = [], set(), [], set(), 0, False
    for ev in events:
        if ev.get("reason") == "compiler-artifact" and os.path.realpath(ev.get("manifest_path") or "/") == manifest:
            targets += 1
            rmeta = next((f for f in ev.get("filenames") or () if os.path.basename(f).startswith("lib") and f.endswith(".rmeta")), None)
            dep = None if rmeta is None else read_dep_info(os.path.join(os.path.dirname(rmeta), os.path.basename(rmeta)[3:-6] + ".d"), rmeta)
            if dep is None:
                unreadable = True
            else:
                read.update(rel(p) for p in dep)
        if ev.get("reason") != "compiler-message":
            continue
        m = ev.get("message") or {}
        level = m.get("level") or ""
        if level.startswith("error"):
            said = (m.get("rendered") or m.get("message") or level).strip()
            errors.append(said.splitlines()[0] if said else level)
            continue
        code = (m.get("code") or {}).get("code")
        primary = [s for s in m.get("spans") or () if s.get("is_primary")]
        if level != "warning" or not code or not primary:
            continue
        spans = tuple((rel(s["file_name"]), s["line_start"], s["line_end"], s["column_start"]) for s in primary)
        key = (spans, code, m.get("message", ""))
        if spans[0][0].startswith(crate) and key not in seen:
            seen.add(key)
            findings.append(dict(zip(("path", "line", "end", "col"), spans[0]), code=code, message=key[2], spans=[list(s) for s in spans]))
    linted = None if unreadable or not targets else {p for p in read if p.startswith(crate) and p.endswith(".rs")}
    return findings, errors, linted, unread


def sort_lint_findings(findings, base_findings, base_linted, fork, base_tree):
    """Each clippy finding of the tree as upstream's own, the fork's, or unsorted with the reason, as
    sort_rustfmt_places sorts rustfmt's places: ([upstream's], [the fork's], [(finding, why)]). A
    finding in a file the base lacks is the fork's. Elsewhere its file must be one the base's run
    linted (BASE_LINTED, from its dep-info) and one the fork's diff names (FORK), or it is unsorted.
    It is upstream's own when every line of each of its primary spans is a line of the base the fork
    left as it is, and the base has the same finding (lint, message, each span's column) at the lines
    they map to; one on a line the fork changed or added is the fork's, and so is one on unchanged
    lines the base lacks (a fork change elsewhere, as in a type or a lint level, brought it). A
    primary span outside the crate is unsorted: the base's run is not read there."""
    at_base = {(tuple((p, line, col) for p, line, _, col in f["spans"]), f["code"], f["message"]) for f in base_findings}
    upstream, mine, unsorted = [], [], []
    for f in findings:
        mapped, fork_own, why = [], False, None
        for path, first, last, col in f["spans"]:
            if not os.path.exists(os.path.join(base_tree, path)):
                fork_own = True
            elif path not in base_linted:
                why = why or f"the upstream base's run did not lint {path}"
            elif path not in fork:
                why = why or f"no diff of {path} from the upstream base"
            else:
                # A span can end before it starts (clippy::too_long_first_doc_paragraph): its first line.
                lines = [base_line(fork[path], n) for n in range(first, max(first, last) + 1)]
                if None in lines or lines != list(range(lines[0], lines[0] + len(lines))):
                    fork_own = True
                else:
                    mapped.append((path, lines[0], col))
        if fork_own:
            mine.append(f)
        elif why:
            unsorted.append((f, why))
        elif (tuple(mapped), f["code"], f["message"]) in at_base:
            upstream.append(f)
        else:
            mine.append(f)
    return upstream, mine, unsorted


def lint_breakdown(mine, upstream, unsorted):
    """The count of findings by lint and by file, each [the fork's, upstream's own, unsorted]:
    {"by_lint": {lint: counts}, "by_file": {path: counts}}. Each argument is a list of (path, lint);
    a lint of None is counted by its file only."""
    out = {"by_lint": {}, "by_file": {}}
    for i, group in enumerate((mine, upstream, unsorted)):
        for path, lint in group:
            out["by_file"].setdefault(path, [0, 0, 0])[i] += 1
            if lint is not None:
                out["by_lint"].setdefault(lint, [0, 0, 0])[i] += 1
    return out


def parse_builtins_clippy(log, exit_code, secs, tree, crate_dir, base_log="-", base_exit="-", base_tree="-", base_sha="-",
                          fork_diff="-", row="builtins-lint"):
    """The builtins-lint row's clippy unit: `cargo clippy --all-targets --no-deps --keep-going
    --message-format=json -- --cap-lints warn` of the crate in CRATE_DIR (LOG, its stdout and stderr),
    run under TREE with the crate's [lints] lifted to the workspace's, against the same run at the
    tree's upstream base (BASE_LOG and BASE_EXIT, run under BASE_TREE, the merge base BASE_SHA;
    BASE_EXIT `absent` when the base has no CRATE_DIR, `-` when the base could not be set up and
    BASE_LOG is then the setup's log) and the fork's changes from the base (FORK_DIFF), as
    parse_rustfmt reads its places. Each finding (lint_read) is upstream's own, the fork's or unsorted
    (sort_lint_findings), each named `path:line:col: lint: message (the line's text)`. FAIL names
    each of the fork's and lists the others; KNOWN is a crate whose every finding is upstream's own;
    PASS needs exit 0, a compiled target and no finding, and reads no base. Anything else is UNKNOWN:
    no package, no log, the time bound or a signal, a log line that does not parse, a compile error or
    an exit other than 0 (its targets were not all linted), no dep-info of a compiled target, or
    findings with no clean read of the base or of the fork's diff to sort them by, or in a file the
    base did not lint. The result also counts the findings by lint and by file (breakdown)."""
    lines_of = {}

    def name(f):
        if f["path"] not in lines_of:
            lines_of[f["path"]] = (read_lines(os.path.join(tree, f["path"])) or [])
        src = lines_of[f["path"]]
        text = src[f["line"] - 1].strip() if 0 < f["line"] <= len(src) else ""
        return (f"{f['path']}:{f['line']}:{f['col']}: {f['code']}: {f['message'][:200]}" + (f" ({text[:120]})" if text else "")).replace("`", "'")

    def r(status, mine=(), upstream=(), unsorted=(), note=""):
        res = result(row, "clippy", "runner", status, exit_code, secs, failed=len(mine), failures=[name(f) for f in mine], note=note)
        res["upstream_places"] = [name(f) for f in upstream]
        res["unsorted_places"] = [f"{name(f)} ({why})".replace("`", "'") for f, why in unsorted]
        res["upstream_base"] = "" if base_sha == "-" else base_sha
        if mine or upstream or unsorted:
            res["breakdown"] = lint_breakdown(*[[(f["path"], f["code"]) for f in g] for g in (mine, upstream, [f for f, _ in unsorted])])
        return res

    if crate_dir == "-":
        return r("UNKNOWN", note=f"the tree has no package {BUILTINS_LINT_CRATE}")
    got = lint_read(log, tree, crate_dir)
    if got is None:
        return r("UNKNOWN", note="no log")
    if stopped(exit_code):
        return r("UNKNOWN", note=f"exit {exit_code}: the time bound or a signal ended it")
    findings, errors, linted, unread = got
    found = f"{len(findings)} finding(s) in {len({f['path'] for f in findings})} file(s)"
    if unread:
        return r("UNKNOWN", unsorted=[(f, "its log is unread in part") for f in findings],
                 note=f"log line(s) {', '.join(map(str, unread[:12]))} look like cargo messages and do not parse, so their findings are unread; {found}")
    if errors or exit_code != "0":
        return r("UNKNOWN", unsorted=[(f, "the crate's targets did not all compile") for f in findings],
                 note=f"exit {exit_code} with {len(errors)} error(s), so the crate's targets were not all linted (every lint is "
                      f"capped at warn, so an error is the compiler's own): {(errors or ['no error message'])[0][:300]}; {found}")
    if not linted:
        return r("UNKNOWN", unsorted=[(f, "what clippy read is unknown") for f in findings],
                 note=f"exit 0, but no compiled target of {crate_dir} has a dep-info file that can be read, or one that names a "
                      f"file of the crate, so what clippy read is unknown; {found}")
    if not findings:
        return r("PASS", note=f"{len(linted)} file(s) linted at the workspace's lint levels, no finding")
    at = "the upstream base" + ("" if base_sha == "-" else f" `{base_sha[:12]}`")
    found += f", {len(linted)} file(s) linted"
    if base_exit == "absent":
        return r("FAIL", mine=findings, note=f"{found}, each a fork change's: {at} has no {crate_dir}")
    why, bgot, fork = None, None, None
    if base_exit == "-":
        said = [line.strip() for line in read_lines(base_log) or () if line.strip()]
        why = "it was not set up: " + (said[-1][:200] if said else "no log")
    else:
        bgot = lint_read(base_log, base_tree, crate_dir)
        fork = read_fork_diff(fork_diff)
        if bgot is None:
            why = "no log"
        elif stopped(base_exit):
            why = f"exit {base_exit}: the time bound or a signal ended it"
        elif bgot[3]:
            why = f"log line(s) {', '.join(map(str, bgot[3][:12]))} there do not parse"
        elif bgot[1] or base_exit != "0":
            why = f"exit {base_exit} with {len(bgot[1])} error(s) there: {(bgot[1] or ['no error message'])[0][:200]}"
        elif bgot[2] is None:
            why = "no compiled target of the crate there has a dep-info file that can be read"
        elif fork is None:
            why = "no diff of the fork's changes from it"
    if why:
        return r("UNKNOWN", unsorted=[(f, f"{at} could not be read") for f in findings],
                 note=f"{found}, none sorted into upstream's own or the fork's: {at} could not be read ({why})")
    upstream, mine, unsorted = sort_lint_findings(findings, bgot[0], bgot[2], fork, base_tree)
    told = f"{len(mine)} a fork change's, {len(upstream)} upstream's own (the same finding at {at} on the lines the fork left as they are)"
    if unsorted:
        told += f", {len(unsorted)} unsorted"
    return r("FAIL" if mine else "UNKNOWN" if unsorted else "KNOWN", mine, upstream, unsorted, f"{found}: {told}")


def parse_builtins_rustfmt(log, exit_code, secs, tree, crate_dir, base_log="-", base_exit="-", base_tree="-", base_sha="-",
                           fork_diff="-", row="builtins-lint"):
    """The builtins-lint row's rustfmt unit: `cargo fmt --manifest-path CRATE_DIR/Cargo.toml --check -v
    -- -v` (LOG), run under TREE with rustfmt.toml's ignore of the crate lifted, read and sorted by the
    rustfmt row's own reading (parse_rustfmt, the same arguments), and counted by file (breakdown).
    It is UNKNOWN too when rustfmt's -v does not name each target root cargo listed as a file it
    checked: an ignore of a config the lift did not reach still holds the crate, and rustfmt then
    passes a file it never read. The places of an UNKNOWN unit are listed unsorted, never failed."""
    if crate_dir == "-":
        res = result(row, "rustfmt", "runner", "UNKNOWN", exit_code, secs, note=f"the tree has no package {BUILTINS_LINT_CRATE}")
        res.update(upstream_places=[], unsorted_places=[], upstream_base="")
        return res
    res = parse_rustfmt(f"{crate_dir}/Cargo.toml", log, exit_code, secs, tree, base_log, base_exit, base_tree, base_sha, fork_diff, row=row)
    res["unit"] = "rustfmt"
    got = read_rustfmt(log, tree)
    unread = [t for t in got[0] if t not in got[3]] if got else []
    if res["status"] != "UNKNOWN" and unread:
        res.update(status="UNKNOWN", note=f"rustfmt did not check the target root(s) {', '.join(unread)} (an ignore the lift did not "
                                          f"reach still holds them), so the crate was not checked: {res['note']}")
    if res["status"] == "UNKNOWN" and res["failures"]:
        res["unsorted_places"] = res["unsorted_places"] + [f"{n} (the unit is UNKNOWN)" for n in res["failures"]]
        res.update(failures=[], failed=0)
    if res["failures"] or res["upstream_places"] or res["unsorted_places"]:
        res["breakdown"] = lint_breakdown(*[[(n.split(":", 1)[0], None) for n in res[k]] for k in ("failures", "upstream_places", "unsorted_places")])
    return res


def cmd_builtins_lint_files(tree, crate_dir, clippy_log, fmt_log):
    """`clippy<TAB>file` for each file under CRATE_DIR with a clippy finding, then `rustfmt<TAB>file`
    for each with a place rustfmt would change: the files whose diff from the upstream base the row
    records (builtins-lint.sh)."""
    got = lint_read(clippy_log, tree, crate_dir) if crate_dir != "-" else None
    # Each file a primary span of a finding names, in the crate (a lint can mark places in two files).
    for f in sorted({s[0] for x in got[0] for s in x["spans"] if s[0].startswith(crate_dir.rstrip("/") + "/")} if got else ()):
        print(f"clippy\t{f}")
    fgot = read_rustfmt(fmt_log, tree) if crate_dir != "-" else None
    for f in sorted({p["path"] for p in fgot[1]} if fgot else ()):
        print(f"rustfmt\t{f}")


def plant_builtins_lint(tree):
    """The builtins-lint row's plant: BUILTINS_LINT_PLANT_LINES appended to pi-builtins' library root,
    after a blank line and a blank line apart, so that each is a place of its own."""
    path = PLANTS["builtins-lint"][0]
    p = os.path.join(tree, path)
    body = open(p, encoding="utf-8").read()
    body += ("" if body.endswith("\n") else "\n") + "\n" + "\n\n".join(BUILTINS_LINT_PLANT_LINES) + "\n"
    open(p, "w", encoding="utf-8").write(body)
    n = body.count("\n")
    print(f"PLANT builtins-lint: {path}:{n - 2}: {BUILTINS_LINT_PLANT_LINES[0]}")
    print(f"PLANT builtins-lint: {path}:{n}: {BUILTINS_LINT_PLANT_LINES[1]}")


# The bazel-lock row (bazel-lock.sh): the tree's own `bun scripts/gen-bazel-lock.ts --check`, which
# runs `bazelisk fetch --repo=@crates --lockfile_mode=error`, in the fixed environment of
# .github/sami/bazel-lock.sh (the one sami-build.yml's bazel_lock regenerates the lock in). The lock
# stores the result of rules_rust's crate extension with each input it read: every Cargo file by its
# sha256 (`FILE:@@//<path> <sha256>`), the environment variables it read (`ENV:`) and repository
# mappings. In error mode Bazel names why the lock is stale: the extension's own .bzl files, its
# usages in MODULE.bazel, and the first recorded input that differs, joined by commas. The row fails
# only when Bazel names a file of the tree (`file info or contents of @@//<path> changed`): a lock
# the cut did not regenerate. Any other reason (an environment variable above all: the lock records
# eight, CARGO_BAZEL_* and REPIN, and .bazelrc imports an optional .bazelrc.user) is no fault the row
# can call, so it reads UNKNOWN with Bazel's words. A failure names every file whose sha256 differs
# from the lock's record of it, read from the tree, not only the first one Bazel names.
BAZEL_LOCK_UNIT = "MODULE.bazel.lock"
BAZEL_LOCK_STALE = re.compile(r"^ERROR: MODULE\.bazel\.lock is no longer up-to-date because (.*)\. Please run "
                              r"`bazel mod deps --lockfile_mode=update` to update your lockfile\.$", re.M)
BAZEL_LOCK_FILE = re.compile(r"file info or contents of @@//(\S+) changed")
BAZEL_LOCK_CURRENT = re.compile(r"^MODULE\.bazel\.lock is up to date\.$", re.M)
ANSI_SGR = re.compile(r"\x1b\[[0-9;]*m")


def bazel_lock_inputs(tree):
    """[(path, the sha256 the lock records, the file's sha256 or None when it is missing)] for each file
    of the tree an extension's entry in TREE/MODULE.bazel.lock records, in the lock's order; None when
    the lock does not read as JSON."""
    try:
        lock = json.load(open(os.path.join(tree, "MODULE.bazel.lock"), encoding="utf-8"))
    except (OSError, ValueError):
        return None
    out = []
    for ext in (lock.get("moduleExtensions") or {}).values() if isinstance(lock, dict) else ():
        for entry in (ext or {}).values():
            for item in (entry or {}).get("recordedInputs") or []:
                if not (isinstance(item, str) and item.startswith("FILE:@@//")):
                    continue
                path, _, recorded = item[len("FILE:@@//"):].partition(" ")
                try:
                    with open(os.path.join(tree, path), "rb") as f:
                        actual = hashlib.sha256(f.read()).hexdigest()
                except OSError:
                    actual = None
                out.append((path, recorded, actual))
    return out


def parse_bazel_lock(log, exit_code, secs, tree, row="bazel-lock", unit=BAZEL_LOCK_UNIT):
    """`bun scripts/gen-bazel-lock.ts --check` in TREE (LOG, its stdout and stderr, exit EXIT_CODE).
    PASS when Bazel reads the lock current and each file the lock records is as recorded (at least one).
    FAIL when Bazel reads it stale and names a file of the tree: each file whose sha256 differs from the
    lock's record of it, the one Bazel names marked. UNKNOWN for anything else, Bazel's words named:
    stale for no file (an environment variable, the extension's definition or usages), current while
    a recorded file differs, no file recorded, no log, the time bound, or an end with neither answer."""
    def r(status, note, passed=0, failures=()):
        return result(row, unit, "runner", status, exit_code, secs, passed, len(failures), failures=failures, note=note)

    try:
        text = ANSI_SGR.sub("", open(log, encoding="utf-8", errors="replace").read())
    except OSError:
        return r("UNKNOWN", "no log of the check")
    if stopped(exit_code):
        return r("UNKNOWN", f"exit {exit_code}: the time bound or a signal ended the check")
    inputs = bazel_lock_inputs(tree)
    if inputs is None:
        return r("UNKNOWN", "the tree's MODULE.bazel.lock does not read as JSON, so its record could not be compared")
    differ = [(p, rec, act) for p, rec, act in inputs if act != rec]
    stale = BAZEL_LOCK_STALE.search(text)
    if exit_code == "0" and not stale and BAZEL_LOCK_CURRENT.search(text):
        if not inputs:
            return r("UNKNOWN", "Bazel reads the lock current, and it records no file of the tree, so no file was compared")
        if differ:
            return r("UNKNOWN", "Bazel reads the lock current, and its record of " + ", ".join(p for p, _, _ in differ)
                     + " differs from the file: the two readings disagree")
        return r("PASS", f"current: Bazel reads each recorded input as it is, and each of the {len(inputs)} files the lock "
                 "records is as recorded", passed=len(inputs))
    if stale:
        reason = stale.group(1)
        named = BAZEL_LOCK_FILE.findall(reason)
        if named:
            fails = [f"@@//{p}: the lock records sha256 {rec[:12]}, the file " + (f"is {act[:12]}" if act else "is missing")
                     + ("; Bazel names it" if p in named else "") for p, rec, act in differ]
            fails += [f"@@//{p}: Bazel names it, and the lock's record of it is as the file is" for p in named
                      if p not in {q for q, _, _ in differ}]
            return r("FAIL", f"stale: Bazel says {reason}; the lock's record differs from the file for {len(differ)} of the "
                     f"{len(inputs)} files it records", passed=len(inputs) - len(differ), failures=fails)
        also = ("; the lock's record also differs from the file for " + ", ".join(p for p, _, _ in differ)) if differ else ""
        return r("UNKNOWN", f"Bazel reads the lock stale and names no file of the tree: {reason}. That is an environment "
                 f"variable, a repository mapping, or the extension's definition or usages, none of which this row calls a fault{also}")
    said = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.startswith("gen-bazel-lock:")]
    err = next((ln for ln in said if ln.startswith(("ERROR:", "FATAL:"))), said[-1] if said else "no output")
    return r("UNKNOWN", f"exit {exit_code}, and Bazel neither read the lock current nor said why it is stale: {err[:300]}")


def plant_bazel_lock(tree):
    """The bazel-lock row's plant: its line appended to the root Cargo.toml, which the lock records."""
    path, text, _ = PLANTS["bazel-lock"]
    p = os.path.join(tree, path)
    body = open(p, encoding="utf-8").read()
    body += ("" if body.endswith("\n") else "\n") + text + "\n"
    open(p, "w", encoding="utf-8").write(body)
    print(f"PLANT bazel-lock: {path}:{body.count(chr(10))}: {text}")


def cmd_plant(what, tree):
    """Puts a row's planted fault (PLANTS) in TREE and prints where."""
    if what == "rustfmt":
        return plant_rustfmt(tree)
    if what == "builtins-lint":
        return plant_builtins_lint(tree)
    if what == "bazel-lock":
        return plant_bazel_lock(tree)
    path, text, _ = PLANTS[what]
    p = os.path.join(tree, path)
    lines = open(p, encoding="utf-8").read().split("\n")
    if what == "docs":
        at, new = next((i for i, line in enumerate(lines) if line.startswith("pub mod ")), None), [text]
    elif what == "membench":
        # After the line that makes the shell's kernel, at that line's indent.
        at = next((i + 1 for i, line in enumerate(lines) if MEMBENCH_PLANT_AT in line), None)
        new = [] if at is None else [lines[at - 1][:len(lines[at - 1]) - len(lines[at - 1].lstrip())] + text]
    else:
        at, new = next((i + 1 for i, line in enumerate(lines) if line.startswith("## [")), None), ["", text]
    if at is None:
        sys.exit(f"::error::{path} has no place for the {what} plant")
    lines[at:at] = new
    open(p, "w", encoding="utf-8").write("\n".join(lines))
    print(f"PLANT {what}: {path}:{at + len(new)}: {text}")


def take_absent(args):
    """ARGS without its `--absent DIR`, and DIR: the directory of absence records of the run the
    command reads (gvisor-run.sh names one for every run of a unit on a gVisor row). None where the
    command was given none, which is a host row's run."""
    if "--absent" not in args:
        return args, None
    i = args.index("--absent")
    if i + 1 >= len(args):
        sys.exit("--absent takes the directory of the run's absence records")
    return args[:i] + args[i + 2:], args[i + 1]


def main(argv):
    if not argv:
        sys.exit(__doc__)
    c, a = argv[0], argv[1:]
    if c == "plan":
        cmd_plan()
    elif c == "shard":
        cmd_shard(*a)
    elif c == "ts-small":
        cmd_ts_small()
    elif c == "windows-ts":
        cmd_windows_ts()
    elif c == "libtest":
        a, absent_dir = take_absent(a)
        print(json.dumps(parse_libtest(*a, absent_dir=absent_dir)))
    elif c == "nextest":
        a, absent_dir = take_absent(a)
        junit, ex, secs, row, unit, who = a
        print(json.dumps(parse_junit(junit, ex, secs, row, unit, who, (0,), (100,), absent_dir=absent_dir)))
    elif c == "gv-control":
        a, absent_dir = take_absent(a)
        print(json.dumps(gv_control(*a, absent_dir=absent_dir)))
    elif c == "bun":
        print(json.dumps(parse_bun(*a)))
    elif c == "bun-only-here":
        print(json.dumps(parse_bun_only_here(*a)))
    elif c == "plain":
        print(json.dumps(parse_plain(*a)))
    elif c == "clippy-crates":
        clippy_crates(a[0], a[1:])
    elif c == "clippy":
        print(json.dumps(parse_clippy(*a)))
    elif c == "clippy-baseline":
        clippy_baseline_lines(*a)
    elif c == "platforms":
        cmd_platforms(*a)
    elif c == "summary":
        sys.exit(summary_main(a))
    elif c == "unreadable-pass":
        cmd_unreadable_pass(*a)
    elif c == "skip-forms":
        print(json.dumps(cmd_skip_forms(*a)))
    elif c == "skip-lines":
        print(json.dumps(cmd_skip_lines(*a)))
    elif c == "skip-lines-list":
        print(f"{len(read_not_markers(*a))} entries in {a[0]}")
    elif c == "flaky-failed":
        for f in flaky_failed(*a):
            print(f)
    elif c == "retried":
        a, absent_dir = take_absent(a)
        print(record_retry(*a, absent_dir=absent_dir))
    elif c == "junit-merge":
        print(f"{junit_merge(a[0], a[1:])} test cases in {a[0]}")
    elif c == "ran-nothing":
        print(cmd_ran_nothing(*a))
    elif c == "docs":
        print(json.dumps(parse_docs(*a)))
    elif c == "changelog":
        print(json.dumps(parse_changelog(*a)))
    elif c == "rustfmt-workspaces":
        print("\n".join(rustfmt_workspaces()))
    elif c == "rustfmt":
        print(json.dumps(parse_rustfmt(*a)))
    elif c == "membench-bin":
        exe = bench_executable(a[0])
        if exe is None:
            sys.exit(f"cargo named no executable of the memory bench in {a[0]}")
        print(exe)
    elif c == "membench":
        print(json.dumps(parse_membench(*a)))
    elif c == "builtins-lint-lift":
        cmd_builtins_lint_lift(*a)
    elif c == "builtins-lint-files":
        cmd_builtins_lint_files(*a)
    elif c == "builtins-clippy":
        print(json.dumps(parse_builtins_clippy(*a)))
    elif c == "builtins-rustfmt":
        print(json.dumps(parse_builtins_rustfmt(*a)))
    elif c == "plant":
        cmd_plant(*a)
    elif c == "bazel-lock":
        print(json.dumps(parse_bazel_lock(*a)))
    elif c == "subagent-memory":
        print(json.dumps(parse_subagent_memory(*a)))
    elif c == "subagent-memory-plant":
        cmd_subagent_memory_plant(*a)
    elif c == "base-report":
        base_report(*a)
    elif c == "previous-report":
        previous_report(*a)
    elif c == "rust-findings":
        cmd_rust_findings(*a)
    elif c == "selftest":
        selftest()
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
