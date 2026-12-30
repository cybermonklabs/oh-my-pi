#!/usr/bin/env python3
"""sami-checks: the plan, the counters and the summary of .github/workflows/sami-checks.yml.

  sc.py plan                       GITHUB_OUTPUT lines: the commit, the rows and jobs that run, the job matrices, the controls
  sc.py shard WHO N K META WEIGHTS the omp-shell test binaries of shard N of K, one "id<TAB>path" a line
  sc.py ts-small                   the small TypeScript suites, one "unit<TAB>dir<TAB>bound<TAB>args" a line
  sc.py ts-native                  the native and integration TypeScript suites, in the same form
  sc.py ts-drift TREE              the ts-native row's unit TS_DRIFT_UNIT (JSON): each suite a pinned mode of TREE's
                                           scripts/ci-test-ts.ts runs (its own --dry-run) that no row runs, and each file
                                           of TREE's CI surface that differs from ts-drift-pin.json
  sc.py ts-drift-pin TREE [MODE...] writes ts-drift-pin.json from TREE's CI surface, with MODEs or the pin's own
  sc.py libtest LOG EXIT SECS ROW UNIT WHO [--absent DIR]   one libtest binary's result (JSON on stdout); DIR
                                           holds the run's absence records (a gVisor row names one: absent_records)
  sc.py nextest JUNIT EXIT SECS ROW UNIT WHO [--absent DIR] one nextest run's result
  sc.py gv-control LOG EXIT SECS ROW UNIT WHO [--absent DIR] the map-limit control: gv-libtest, UNKNOWN unless each ORPHAN_CONTROL_TESTS test ran
  sc.py bun JUNIT LOG EXIT SECS ROW UNIT     one `bun test` run's result
  sc.py bun-parts ROW UNIT PART...          one unit's result from its parts' (bun results, one process each)
  sc.py plain EXIT SECS ROW UNIT LOG         a command whose exit is its verdict (check:ts)
  sc.py clippy-crates METADATA CRATE...     "crate<TAB>dir<TAB>library root" a line, from `cargo metadata`
  sc.py clippy LOG EXIT SECS CRATE DIR CONTROL_LOG CONTROL_FILE METADATA
                                           one crate's clippy result against clippy-baseline.txt, each unit of the crate
                                           (METADATA: `cargo metadata --no-deps`) that it did not lint named UNKNOWN
  sc.py clippy-baseline LOG CRATE DIR METADATA   one crate's findings as clippy-baseline.txt lines (to regenerate it);
                                           a crate not linted whole keeps its baseline lines
  sc.py platforms PC OUT                   one result per platform from platform-checks' pc-report under PC
  sc.py summary RESULTS BUILD [KNOWN]      the step summary (markdown) on stdout, its verdict line also to $SC_VERDICT;
                                           a row SC_ROWS does not name reads NOT RUN; exit 0 when every row that ran
                                           passed, 1 when it found a fault, else 2 when a row (or the summary) could not be read
  sc.py publish CODE SC                    the Summary step's reports of a summary that exited CODE (SC/report): the
                                           verdict it stands by, staged under SC/stage (step summary, job output,
                                           notice), read back and checked, or the reason alone; exit and SC/stage/published 10 + the step's exit
  sc.py verdict-of CODE SC                 FAIL when that summary found a fault (sc.py publish's rule), else nothing
  sc.py withhold REPORT WITHHELD           moves REPORT's verdict.json and summary.md to WITHHELD when either reads PASS
                                           or no verdict; exit 1 when one cannot be read or moved
  sc.py skip-forms TREE NOT_MARKERS        each print of TREE/crates that says skip is read or named (JSON)
  sc.py skip-lines RESULTS NOT_MARKERS     each skip line a passing test printed, or a bun log's console output holds, is read or
                                           named (JSON)
  sc.py flaky-failed RESULT KNOWN          the failed tests of one result with a `flaky: ` entry, one a line
  sc.py retried RESULT TEST REPORT SHAPE [SCOPE] --exit N [--absent DIR]   adds one retry (pass, partial, skip or
                                           fail) to RESULT; SCOPE whole-unit (the default) or own-process (nextest); N
                                           the exit of the command that wrote REPORT; DIR the retry's own absence records
  sc.py junit-merge OUT JUNIT...           one JUnit report of several (nextest.sh's two passes)
  sc.py selftest                           the counters and the summary against hand-made inputs
  sc.py docs UNIT STREAM LOG EXIT SECS     `cargo doc --message-format=json -p omp-shell`: each broken intra-doc link (docs.sh)
  sc.py changelog LOG EXIT SECS FILES DIFF WRITE_EXIT BEFORE COPIES CEILING
                                           `fix-changelogs.ts --check`: each CHANGELOG it would rewrite, and each of the FILES
                                           CHANGELOGs the tool listed, copied into BEFORE (COPIES lists the copies), over
                                           CEILING, the tool's MAX_CHANGELOG_BYTES as bun reads it (changelog.sh)
  sc.py plant WHAT TREE                    the docs, changelog, rustfmt, membench, bazel-lock, ts-small or ts-native row's
                                           control: puts its planted fault in TREE
  sc.py rustfmt-workspaces                 the manifests of the cargo workspaces the rustfmt row checks, one a line
  sc.py rustfmt UNIT LOG EXIT SECS TREE [BASE_LOG BASE_EXIT BASE_TREE BASE_SHA FORK_DIFF]
                                           one workspace's `cargo fmt --all --check -v -- -v`, each place sorted by the same
                                           run at the tree's upstream base, through the fork's diff from it, into
                                           upstream's own and the fork's (rustfmt.sh)
  sc.py membench-bin STREAM                the memory bench's executable, from `cargo bench --no-run --message-format=json` (membench.sh)
  sc.py membench UNIT OUT ERR EXIT SECS BUILD_EXIT BUILD_LOG
                                           one run of omp-shell's memory bench: each PASS/MISS target line, its exit, and every
                                           line it printed (membench.sh)
  sc.py bazel-lock LOG EXIT SECS TREE      `bun scripts/gen-bazel-lock.ts --check` in TREE: whether MODULE.bazel.lock is current,
                                           and when Bazel names a file of the tree that changed, each file the lock's record
                                           of differs from (bazel-lock.sh)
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
target line, and a unit the plan expects that no job reported, or that two jobs reported,
are UNKNOWN, and so is every row they belong to unless another unit of it failed (a fault outranks
a unit that could not be read). A test that passed after printing a skip marker
compared nothing: it is counted apart, named, and its unit is UNKNOWN, unless each of its skip
lines is a sub-case that partial-skips.txt lets that test skip and the entry's witness line is in
its output (then it passes and is listed as partial), it passed as the other user, or
known-failures.txt names each of its skip lines for that row and user (`skips: `; then it reads
KNOWN). A platform row has one user, and reads each passing attempt's output from the platform
checks' passes.json: a passing attempt whose output is empty or not there makes its unit UNKNOWN,
as a marker in it could not be seen. A test that started and never ended is named. A failure with
a `flaky: ` entry reads KNOWN only when the last run of the test in the same job passed it: a retry
of its whole unit (the unit's command again, at most twice; on the platform rows, nextest's own
retry of the test's own process). A JUnit report whose only fault is bytes that are not UTF-8 is
read with each one as U+FFFD, and its unit's note names each one: the unit reads FAIL only when the
report holds a failure the known-failure list does not name, and otherwise UNKNOWN, never PASS or
KNOWN.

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
"""

import glob
import hashlib
import json
import math
import os
import re
import shlex
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from collections import Counter

# The plan. One place: the workflow's matrices come from here, and the summary expects exactly
# these units, so a job that never reports reads UNKNOWN.
SET_SHARDS = 4
SET_WHO = ("runner", "root")
WORKSPACE_PARTS = 2
CODING_AGENT_SHARDS = 10
# The small TypeScript suites, run one after another in one job (ts.sh small reads this):
# (unit, directory in the tree, bound in seconds, `bun test` arguments). A bound stops a hung unit:
# a multiple of 300 s, about 10 times the unit's measured run or more. From omptype on they are
# the rest of upstream's ci.yml test_workspace, each run as that job runs it: a package as its
# scripts/ci-test-ts.ts runs one, `bun test` in its directory at the width it asks for (TS_NATIVE
# says why), and the one file the job's own step runs from the root.
TS_SMALL = (
    ("natives", "packages/natives", 900, ["test"]),
    ("utils", "packages/utils", 900, ["test"]),
    ("fix-changelogs", ".", 600, ["./scripts/fix-changelogs.test.ts"]),
    ("ci-release-publish", ".", 300, ["./scripts/ci-release-publish.test.ts"]),
    ("mnemopi", "packages/mnemopi", 1200, ["--isolate", "test"]),
    ("catalog", "packages/catalog", 300, ["--isolate", "test"]),
    ("ai", "packages/ai", 1800, ["--isolate", "test"]),
    ("agent", "packages/agent", 600, ["--isolate", "test"]),
    # From here, and in TS_NATIVE: ten times the first measured run (CI run 51751894150), 300 s or more, in minutes.
    ("omptype", "packages/omptype", 300, ["--parallel=8"]),
    ("snapcompact", "packages/snapcompact", 300, ["--parallel=8"]),
    ("stats", "packages/stats", 300, ["--parallel=8"]),
    ("metaharness", "packages/metaharness", 300, ["--parallel=8"]),
    ("test-preload", ".", 300, ["scripts/test-preload.test.ts"]),
)
# The native and integration TypeScript suites, upstream's ci.yml test_ts_native, in the same form
# and run as its scripts/ci-test-ts.ts runs them (ts.sh native reads this); the project tool's test
# runs from the root with .omp/tools' own install (the job's step). Each width is the one upstream's
# runner asks for, since sami runs one suite at a time and that runner's budget (budgetedParallel,
# applyChunkBudget) grants a lone process the width it asks for; its CI's pool of 4 at a time is not
# what these rows run.
TS_NATIVE = (
    ("tui", "packages/tui", 300, ["--parallel=4"]),
    ("collab-web", "packages/collab-web", 300, ["--parallel=4"]),
    ("typescript-edit-benchmark", "packages/typescript-edit-benchmark", 300, ["--parallel=4"]),
    (".omp/tests", ".", 300, ["--parallel=1", "./.omp/tests/tui.test.ts"]),
)
# The ts-native row's other unit (sc.py ts-drift): each suite upstream's runner (TS_RUNNER) runs must
# be one a row runs, so that a suite a rebase brings is not left unrun. What a mode of the runner runs
# is read from its own --dry-run in the tree, with the pool width upstream's jobs give it
# (TS_RUNNER_ENV), and never from its source; the modes, and the rest of CI that decides which tests
# run, are what TS_DRIFT_PIN records (sc.py ts-drift-pin), read from the tool's checkout: the tree's
# own copy, at TS_DRIFT_PIN_PATH, is no part of the surface it records.
TS_DRIFT_UNIT = "upstream's TS lists"
TS_RUNNER = "scripts/ci-test-ts.ts"
TS_RUNNER_ENV = {"OMP_TEST_CONCURRENCY": "4"}
TS_DRIFT_PIN_PATH = ".github/sami-checks/ts-drift-pin.json"
TS_DRIFT_PIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), os.path.basename(TS_DRIFT_PIN_PATH))
# The files `bun test` finds by name (https://bun.com/docs/test/discovery): `*.test.*`, `*_test.*`,
# `*.spec.*` and `*_spec.*`, each in js, jsx, ts, tsx, mjs, cjs, mts or cts.
BUN_TEST_FILE = re.compile(r"(\.test|_test|\.spec|_spec)\.(js|jsx|ts|tsx|mjs|cjs|mts|cts)$")
PI_SHELL = "omp-shell"
# The gVisor rows (sami-checks-gvisor.yml): the omp-shell set, one libtest process per binary, over
# GV_SET_SHARDS shards (its run of the lib binary is also the one-process lib row), and omp-builtins
# under nextest, each in a runsc container, as uid 1000 and as root.
GV_SET_SHARDS = 4
GV_WHO = ("uid1000", "root")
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
# Seconds an omp-shell binary is assumed to take when the weights file does not name it.
DEFAULT_WEIGHT = 5.0
# The platform rows: platform-checks.yml, called on the candidate, tests these crates on these
# platforms (the fork's hand-run platform row: omp-shell on macOS).
PLATFORMS = ("macos",)
PLATFORM_CRATES = "omp-shell"
# Each platform's tests run in this many parallel legs, one nextest partition each (count:k/N).
PLATFORM_PARTITIONS = 3
# A failed platform test runs once more (nextest retries): one that then passes reads FLAKY, which
# is a pass a flaky known-failure entry needs; with a single repeat a failure alone shows none.
PLATFORM_RETRIES = 1
# The clippy row: the crates the fork's hand-run clippy gate linted, one unit each.
CLIPPY_CRATES = ("omp-shell", "omp-vcs", "omp-vfs", "omp-xfs", "omp-builtins", "omp-natives")
# The name of the unused import clippy.sh plants as the clippy row's control.
CLIPPY_CONTROL = "ScClippyControl"
# What a test prints when it returns early having checked nothing: a passing test that prints one
# did not pass. The forms are the tree's own (sc.py skip-forms lists every print of the tree that
# says skip, not run or nothing checked, and fails on one this rule does not read): `skipped: ...`,
# `skipped, ...`, `skipped mode 0200: ...`, `skipping ...`, `SKIP: ...`, `NOT-RUN ...`,
# `UNKNOWN: ...`, `ABSENT: ...` (a run-time probe's line where nothing records it: absent_records),
# `not checked`, each at the start of a line, after one capitalised word
# (`CHILD skipped: ...`) or a subject and `is`/`are` (omp-builtins file_backup/tests.rs prints
# `cp: the host half is skipped: ...`, omp-shell zsh_mod_zftp/io.rs `...: the mark is not checked`),
# and after up to 8 `<prefix>: ` segments, since a case name can itself hold ": " (omp-iso cow.rs
# prints `/dev/shm: 3 bytes onto 5, ... failing: skipped, ...`), and after them the one clause
# omp-builtins diff.rs and find.rs print before a skip (`year x: SystemTime cannot represent it on
# this platform; skipping`): no other `; ` clause, so `parser completed; skipped 0 records` is no
# marker; and `UNCOMPARED`, `nothing was checked`, `the test saw nothing` and `nothing to test`
# anywhere in a line. A skip of part of a test is a skip too: partial-skips.txt is where a test may
# skip a part and still pass. Each segment ends at its first colon and takes all the blanks after
# it, and a subject is at most 200
# characters, so a line is tried in a bounded number of ways.
# The forms themselves, which a bun log's console output reads anywhere in a line (BUN_SKIP_MARKER).
SKIP_FORM = r"(?:skipped\b|skipping\b|SKIP\b|not run\b|NOT-RUN\b|UNKNOWN:|ABSENT:|not checked\b)"
SKIP_MARKER = re.compile(
    r"^[ \t]*(?![ \t])(?:[^\n:]{0,200}:[ \t]+(?![ \t])){0,8}"
    r"(?:SystemTime cannot represent it on this platform; )?"
    r"(?:[A-Z][A-Z0-9_-]*[ \t]+|[^\n:]{0,200}?\b(?:is|are)[ \t]+)?"
    + SKIP_FORM +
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
# What starts a run-time probe's line where a capability its test needs is missing (absent_records).
ABSENT_MARK = "ABSENT:"

ROWS = (
    ("omp-shell set (runner)", "set-runner"),
    ("omp-shell set (root)", "set-root"),
    ("omp-shell lib, one process, 4 threads (runner)", "lib4"),
    ("omp-builtins, nextest default profile", "builtins"),
    ("workspace, nextest (not omp-shell, omp-builtins)", "workspace"),
    ("TypeScript suites", "ts-small"),
    ("TypeScript native and integration suites (upstream test_ts_native), and upstream's TypeScript lists", "ts-native"),
    ("coding-agent --isolate", "ts-ca"),
    ("coding-agent --isolate, files that need a MySQL-family server (ts.sh sql), on a MariaDB service", "ts-sql"),
    ("check:ts", "checkts"),
    ("macOS: omp-shell, platform checks", "macos"),
    ("clippy --tests, every lint a warning, per crate (failed: findings beyond clippy-baseline.txt)", "clippy"),
    ("skip prints the summary reads", "skipforms"),
    ("omp-shell set, gVisor (uid 1000)", "gv-set-uid1000"),
    ("omp-shell set, gVisor (root)", "gv-set-root"),
    ("omp-shell lib, one process, 4 threads, gVisor (uid 1000)", "gv-lib4-uid1000"),
    ("omp-shell lib, one process, 4 threads, gVisor (root)", "gv-lib4-root"),
    ("omp-builtins, nextest default profile, gVisor (uid 1000)", "gv-builtins-uid1000"),
    ("omp-builtins, nextest default profile, gVisor (root)", "gv-builtins-root"),
    ("omp-shell orphan_jobs at 4 threads, gVisor: the map-limit control (uid 1000)", "gv-orphan-uid1000"),
    ("omp-shell orphan_jobs at 4 threads, gVisor: the map-limit control (root)", "gv-orphan-root"),
    ("rustdoc intra-doc links (omp-shell)", "docs"),
    ("CHANGELOG format (fix-changelogs --check)", "changelog"),
    ("rustfmt: cargo fmt --check, per cargo workspace", "rustfmt"),
    ("omp-shell memory bench, release (benches/memory.rs: its PASS/MISS targets)", "membench"),
    ("MODULE.bazel.lock current for the tree (gen-bazel-lock --check; failed: Bazel names a file of the tree that changed)",
     "bazel-lock"),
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
# The TypeScript test rows. Naming one of them in the dispatch input also selects the separate
# `checkts` row, which runs the repository's `check:ts` command. Before, a dispatch of these rows
# alone left check:ts unrun: on the sami line, run 52559935078 (rows=ts-ca, commit
# e10022618e1b8c2698f941e0a6476b1d06faf7cc) has ten green coding-agent shards and check:ts SKIPPED,
# while a coding-agent test file at that commit fails `oxfmt --check` (oxfmt 0.65.0, the version
# bun.lock pins). This line plans the same way.
TS_ROWS = ("ts-small", "ts-native", "ts-ca", "ts-sql")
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
TEST_OUTPUT_ROWS = ("set-runner", "set-root", "builtins", "workspace", "ts-small", "ts-native", "ts-ca", "ts-sql",
                    "gv-set-uid1000", "gv-set-root", "gv-builtins-uid1000", "gv-builtins-root")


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
    names += ["ts-small", "ts-native", "ts-sql", "checkts", "skip-forms", "platforms", "clippy", "macos-bash"]
    names += [m["name"] for m in gvisor_matrix()]
    names += ["docs", "changelog", "rustfmt", "membench", "bazel-lock"]
    return names


def row_work():
    """{row: the (job, matrix entry) pairs whose results its reading uses}. An entry of a job with no
    matrix is named as its job. A row runs when each of its pairs is planned, so that it reads the same
    alone as in a run of every row; rows that share entries run together:
      - a test that skipped itself as one user is covered by the same test's pass as the other user, on
        the same runtime (cmd_summary's passed_as), so the omp-shell set of both users and the one-process
        lib row are one group, and so are both users' gVisor set shards (with the gVisor lib and
        map-limit rows), and both users' gVisor omp-builtins;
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
        "ts-native": one("ts-native"),
        "ts-ca": entries("ts-ca", ts_matrix()),
        "ts-sql": one("ts-sql"),
        "checkts": one("checkts"),
        "clippy": one("clippy"),
        "docs": one("docs"),
        "changelog": one("changelog"),
        "rustfmt": one("rustfmt"),
        "membench": one("membench"),
        "bazel-lock": one("bazel-lock"),
        # rust-test-drift's result is part of this row, and so is the seed's control: the cold run
        # of the same commit (rust-test-cold) and the comparison of the two (rust-test-compare).
        "rust_test": one("rust-test") | one("rust-test-drift") | one("rust-test-cold") | one("rust-test-compare"),
        "rust_test_macos": one("rust-test-macos"),
    }
    for r in ("set-runner", "set-root", "lib4"):
        work[r] = entries("set", set_matrix())
    for p in PLATFORMS:
        work[p] = frozenset({("platforms", p)})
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
    """The rows the dispatch input `rows` selects: `all`, or a comma list of ROW_KEYS. Naming a
    TypeScript test row (TS_ROWS) also selects the separate checkts row; each TypeScript test row still
    reports its own test results."""
    names = [n.strip() for n in text.split(",")]
    if names == ["all"]:
        return list(ROW_KEYS)
    bad = [n for n in names if n not in ROW_KEYS]
    if bad:
        sys.exit(f"::error::the rows input names no row: {', '.join(repr(n) for n in bad)}. Give all (alone), or a comma "
                 f"list of row names: {', '.join(ROW_KEYS)}")
    if any(n in TS_ROWS for n in names) and "checkts" not in names:
        names.append("checkts")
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


def cmd_ts_units(units):
    for unit, d, bound, args in units:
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


def omp_shell_binaries(meta_path):
    """The omp-shell test binaries the archive holds: [(binary-id, path)], sorted by id."""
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
    bins = omp_shell_binaries(meta)
    if not bins:
        sys.exit("the archive holds no omp-shell test binary")
    where = assign([b[0] for b in bins], read_weights(weights_path, who), int(k))
    for ident, path in bins:
        if where[ident] == int(n):
            print(f"{ident}\t{path}")


def result(row, unit, who, status, exit_code, secs, passed=0, failed=0, ignored=0, failures=(), tests=(),
           note="", self_skipped=(), partial=(), skip_lines=None, retries=None, absent_lines=None, partial_lines=None):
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
        "tests": [[n, round(t, 3)] for n, t in tests],
        "note": note,
    }


PARTIAL_SKIPS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "partial-skips.txt")
SKIP_FORMS_NOT_MARKERS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "skip-forms-not-markers.txt")


def literal_pattern(lit):
    """A format literal as a pattern of the whole line it prints, each `{...}` argument any text."""
    parts = re.split(r"(\{\{|\}\}|\{[^{}]*\})", lit)
    return re.compile("".join(
        re.escape(p[0]) if p in ("{{", "}}") else ".*" if p.startswith("{") else re.escape(p) for p in parts))


def read_partial_skips(path=None):
    """partial-skips.txt (PATH, or PARTIAL_SKIPS as it is when called): [test, format literal, witness
    regex, reason] per entry. An entry that holds ABSENT_MARK is refused: only an `absent: ` entry of
    known-failures.txt reads an absence."""
    if path is None:
        path = PARTIAL_SKIPS
    out = []
    if path and os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            if line.strip() and not line.startswith("#"):
                f = line.rstrip("\n").split("\t")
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
    """A unit whose passing tests printed a skip marker: those tests are not passes, and the unit
    is UNKNOWN unless it already failed or is UNKNOWN for another reason. A partial pass (the
    partial-skip list) stays a pass and is only listed. A test that failed, or passed only on a
    retry, is already not counted as a pass, so it is not taken off again."""
    s = res["self_skipped"]
    if s:
        failing = {f.split(" (", 1)[0] for f in res.get("failures") or ()}
        res["passed"] -= len([n for n in s if n not in failing])
        if res["status"] == "PASS":
            res["status"] = "UNKNOWN"
            res["skip_only"] = True
            res["note"] = f"{len(s)} passing test(s) printed a skip marker and checked nothing: " + ", ".join(s[:12])
    return res


def runtime(row):
    """The runtime a row's tests run on: gVisor's rows are `gv-*`, every other row is the host's."""
    return "gvisor" if row.startswith("gv-") else "host"


# A test's record of a capability its run-time probe found missing (omp_shell::testkit::absent): a file in
# SC_ABSENT_DIR named for the test (its function's name) that holds the probe's whole line. gvisor-run.sh makes
# that directory empty for each run of a unit, retries included, and names it here (`--absent DIR`); a host row
# names none, and its tests print the line instead, which reads as a skip (SKIP_MARKER).
RECORD_NAME = re.compile(r"[A-Za-z0-9_]+")


def absent_records(absent_dir, row, names):
    """The absence records of a unit's run on ROW: ({test: [its line]}, None), each record tied to the one test of
    NAMES (the unit's tests that ended) whose name is the record's or ends in `::` and it; or (None, why they cannot be
    read): a gVisor row's run names no directory, the directory cannot be listed, a record cannot be read, or its name
    ties to no one test. A host row's run that names no directory has none."""
    if absent_dir is None:
        return ({}, None) if runtime(row) == "host" else (None, "the absence records were not named (no --absent DIR)")
    try:
        files = sorted(os.listdir(absent_dir))
    except OSError as e:
        return None, f"the absence records {absent_dir} cannot be listed ({e.strerror})"
    lines = {}
    for f in files:
        hit = [t for t in names if t == f or t.endswith("::" + f)] if RECORD_NAME.fullmatch(f) else []
        if len(hit) != 1:
            return None, f"the absence record {f!r} names {len(hit)} test(s) of the unit, not one"
        try:
            with open(os.path.join(absent_dir, f), "rb") as fh:
                lines[hit[0]] = [fh.read().decode("utf-8", errors="replace")]
        except OSError as e:
            return None, f"the absence record {f!r} cannot be read ({e.strerror})"
    return lines, None



EVENT_START = re.compile(r'\{\s*"type"\s*:')


def libtest_event(line):
    """The libtest JSON event on a line, or None. A child process that writes to the binary's stdout
    can leave a line unfinished, so an event can start after its text (`test x ... { "type": ...`,
    run 45287678343) or have text after it."""
    m = EVENT_START.search(line)
    if not m:
        return None
    try:
        ev, _ = json.JSONDecoder().raw_decode(line, m.start())
    except ValueError:
        return None
    return ev if isinstance(ev, dict) else None


def libtest_gap(suite_start, suite_end, passed, failed, ignored, unfinished, unmatched, code):
    """(why a libtest log is not a whole run's, hard), or ("", False): no suite result, or one whose counts are not its
    events' (hard: the log cannot be read as a run); then a suite result that left tests not run (libtest-bound.py,
    which closes the events of a binary it stopped and counts the tests it never started as `not_run`), fewer ended
    tests than the suite said it would run (its started event's `test_count`), a test that started and never ended, a
    NOT-RUN line no one test owns, or an exit (CODE; None for one that is no number) other than the runner's own for
    what the log records: 0 where no test failed, 101 (libtest's exit for a failure) where one did; a stop or a crash
    after the footer (101 or 143 from libtest-bound.py, 134 from an abort) is explained by no test failure.
    parse_libtest's status and cover read the same reasons."""
    if suite_end is None:
        return "no suite result read (was it run with --format json?)", True
    if (suite_end.get("passed"), suite_end.get("failed")) != (passed, failed):
        return (f"the suite says passed={suite_end.get('passed')} failed={suite_end.get('failed')}, "
                f"the events {passed} and {failed}"), True
    if suite_end.get("not_run"):
        return f"the suite left {suite_end['not_run']} test(s) not run (the runner stopped the binary)", False
    want = (suite_start or {}).get("test_count")
    if want is not None and passed + failed + ignored != want:
        return f"the suite said it would run {want} test(s), and {passed + failed + ignored} ended", False
    if unfinished:
        return "started and never ended: " + ", ".join(unfinished[:10]), False
    if unmatched:
        return "NOT-RUN line(s) that name no one passing test: " + ", ".join(unmatched[:10]), False
    if code != (101 if failed else 0):
        return (f"exit {code}, which {failed} recorded failure(s) do not explain (a failure exits 101)" if failed
                else f"exit {code} with no failure recorded"), False
    return "", False


def parse_libtest(log, exit_code, secs, row, unit, who, partial_path=None, absent_dir=None):
    """libtest's JSON events (-Z unstable-options --format json --report-time, --show-output).
    Text that is not an event (a child's or a thread's own writes) is ignored. libtest's
    `timeout` event is its 60 s warning, not a verdict: the test's own ok or failed comes later.
    The absence records of ABSENT_DIR (absent_records) are read beside them. The result's `incomplete` says why the
    log is not a whole run's (cover), and `printed_absent` names each test whose output held an absence line."""
    started, ended, slow, times, failures, skipped, partial, skip_lines, oks = set(), set(), set(), {}, [], [], [], {}, set()
    partial_lines, printed = {}, set()
    passed = failed = ignored = 0
    suite_start = suite_end = None
    rules = partial_rules(partial_path)
    try:
        lines = open(log, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        res = result(row, unit, who, "UNKNOWN", exit_code, secs, note="no log")
        res["incomplete"] = "its log cannot be read"
        if absent_dir is not None or runtime(row) == "gvisor":
            res["absent_unread"] = "its log cannot be read, so no absence record ties to a test"
        return res
    for line in lines:
        ev = libtest_event(line)
        if ev is None:
            continue
        if ev.get("type") == "suite" and ev.get("event") in ("ok", "failed"):
            suite_end = ev
        elif ev.get("type") == "suite" and ev.get("event") == "started":
            suite_start = ev
        elif ev.get("type") == "test":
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
    # capture (omp-shell's spawn tests do), skipped itself: the line names the test, so it is matched
    # to the one passing test whose name ends in that name. A line that names no passing test, or
    # more than one, makes the unit UNKNOWN.
    unmatched = []
    for m in NOT_RUN.finditer("\n".join(lines)):
        nr = m.group(1)
        hit = [t for t in oks if t == nr or t.endswith("::" + nr)]
        if len(hit) == 1:
            if hit[0] not in skipped:
                skipped.append(hit[0])
            # The known-skip entries match a test's skip lines (known_skip).
            if m.group(0).strip() not in skip_lines.setdefault(hit[0], []):
                skip_lines[hit[0]].append(m.group(0).strip())
            if ABSENT_MARK in m.group(0):
                printed.add(hit[0])
        elif nr not in unmatched:
            unmatched.append(nr)
    # A test that recorded an absence (absent_records) did not pass: it left out what needs the capability.
    absent_lines, absent_why = absent_records(absent_dir, row, ended)
    for t in absent_lines or ():
        if t in oks and t not in skipped:
            skipped.append(t)

    # What keeps this log from being a whole run's (libtest_gap): cover reads it for every attempt, and the status below
    # reads the same reasons. record_retry reads a retry's log with the exit its script passes (`--exit`).
    incomplete, hard = libtest_gap(suite_start, suite_end, passed, failed, ignored, unfinished, unmatched, code)

    def r(status, note=""):
        res = result(row, unit, who, status, exit_code, secs, passed, failed, ignored, failures, tests, note, skipped,
                     partial, skip_lines, absent_lines=absent_lines, partial_lines=partial_lines)
        res.update(absent_unread=absent_why or "", incomplete=incomplete, printed_absent=sorted(printed))
        return res

    if code not in (0, 101):
        note = f"exit {exit_code}: the binary did not finish"
        if code == 124:
            note = "exit 124: the hang bound ended it"
        if unfinished:
            note += "; started and never ended: " + ", ".join(unfinished[:10])
        return r("UNKNOWN", note)
    if incomplete and hard:
        return r("UNKNOWN", incomplete)
    if (code == 0) != (failed == 0):
        return r("UNKNOWN", f"exit {exit_code} with {failed} failed")
    # A run that failed reads FAIL even where it is not whole: the runner that stopped a binary failed it. It never reads
    # KNOWN (cmd_summary reads `incomplete`), so the tests it did not run are never taken as checked.
    if incomplete and not failed:
        return r("UNKNOWN", incomplete)
    if absent_why and not failed:
        return r("UNKNOWN", absent_why)
    res = r("FAIL" if failed else "PASS", f"not read whole: {incomplete}" if incomplete else "")
    if slow:
        res["note"] = "; ".join(x for x in (res["note"], "past 60 s: " + ", ".join(sorted(slow)[:10])) if x)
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


def passed_attempt(out):
    """How an attempt that passed reads: `skip` when its output holds a skip marker (it checked
    nothing), else `pass`. The one rule for every retry: record_retry's and nextest's own."""
    return "skip" if SKIP_MARKER.search(out or "") else "pass"


def nextest_attempts(flaky, rerun, out):
    """The outcomes of nextest's own retries after a test's first attempt: for a flaky case (its
    <flakyFailure>/<flakyError> attempts, then a last attempt whose output is the case's own), each
    flaky attempt after the first failed and the last attempt passed or skipped; for a failed case's
    <rerunFailure>/<rerunError> retries, each failed."""
    if flaky:
        return ["fail"] * (flaky - 1) + [passed_attempt(out)]
    return ["fail"] * rerun


# A byte that is not UTF-8, as bytes.decode("utf-8", "surrogateescape") keeps it: one of U+DC80 to
# U+DCFF for each such byte.
NOT_UTF8_BYTE = re.compile("[\udc80-\udcff]")


def junit_root(path, damage=None):
    """The root element of the JUnit report at PATH, parsed strictly. With DAMAGE a list, a report
    whose only fault is bytes that are not UTF-8 is parsed again with each such byte read as U+FFFD,
    and each is added to DAMAGE as (line, column, byte), counted as expat counts the place of its
    error (line from 1, column from 0, in characters). Bun 1.4.5 wrote a lone 0xC3, the first byte
    of the `×` of `$w×$h`, into two passing tests' names (sami-checks runs 47799972297 and 47878850828,
    ts-ca shard 9, at line 3552, column 49 and line 3553, column 48), and the strict parse rejected
    the whole report, so the shard's five failures were not read. Those bytes are the report's only
    fault when the strict parse stopped at the first of them and the report parses with each one
    replaced. Any other fault raises the strict parse's ET.ParseError, as every fault does with
    DAMAGE None."""
    try:
        return ET.parse(path).getroot()
    except ET.ParseError as e:
        if damage is None:
            raise
        strict = e
    text = open(path, "rb").read().decode("utf-8", "surrogateescape")
    found = [(n, m.start(), ord(m.group()) - 0xDC00)
             for n, line in enumerate(text.split("\n"), 1) for m in NOT_UTF8_BYTE.finditer(line)]
    if not found or found[0][:2] != strict.position:
        raise strict
    try:
        root = ET.fromstring(NOT_UTF8_BYTE.sub("\ufffd", text).encode("utf-8"))
    except ET.ParseError:
        raise strict from None
    damage += found
    return root


def case_seconds(text):
    """A JUnit `time` as seconds, or 0.0 when it gives none: absent, not a number, not finite or
    below 0. A time is a timing only, so one no one can read never stops a row."""
    try:
        t = float(text or 0)
    except ValueError:
        return 0.0
    return t if math.isfinite(t) and t >= 0 else 0.0


def junit_cases(path, damage=None, ids=None):
    """(full name, kind, seconds, output, (retries, first failure, nextest's retry elements, their output)) of
    each <testcase> once, from a JUnit report's path or its parsed root. bun nests a <testsuite> per describe block,
    so walking every suite's cases would count a nested case once per enclosing suite. kind is ok, failed, skipped or
    flaky. nextest's own retries (its Jenkins JUnit: <flakyFailure>/<flakyError> for each failed attempt of
    a test that passed in the end, <rerunFailure>/<rerunError> for each failed retry of a test that
    failed every attempt) give `flaky` (failed, then passed: not a pass) and the retries' outcomes
    after the first attempt (nextest_attempts), with the first failure's message. Each retry element's own
    <system-out>/<system-err>, where nextest puts that attempt's output, is the last item. A case with
    <failure> as well as flaky attempts (nextest's flaky-fail) is `failed`: the runner counted it
    failed. DAMAGE: junit_root's, for a path. IDS, a dict, gets each name's case identities in report order: `file:line`
    of each case that ran, None for a skipped one (JUnit gives a case no identity of its own beyond its name,
    class, file and line; bun 1.4.5 writes those, with `time` and `assertions`, which change from
    run to run, and no index: two cases of one name at one `file:line` cannot be told apart)."""
    root = path if isinstance(path, ET.Element) else junit_root(path, damage)
    parent = {c: p for p in root.iter() for c in p}
    for case in root.iter("testcase"):
        name = case.get("name", "?")
        cls = case.get("classname", "")
        if not cls:
            p = parent.get(case)
            cls = p.get("name", "") if p is not None and p.tag == "testsuite" else ""
        full = f"{cls}::{name}" if cls and not name.startswith(cls) else name
        t = case_seconds(case.get("time"))
        failed = [e for e in case if e.tag in ("failure", "error")]
        flaky = [e for e in case if e.tag in ("flakyFailure", "flakyError")]
        rerun = [e for e in case if e.tag in ("rerunFailure", "rerunError")] if failed else []
        if case.find("skipped") is not None:
            kind = "skipped"
        elif failed:
            kind = "failed"
        else:
            kind = "flaky" if flaky else "ok"
        # stdout, then stderr, each its own lines: a skip line that starts stderr stays at a line's
        # start after stdout that has no last newline.
        out = "".join(s if not s or s.endswith("\n") else s + "\n"
                      for s in ((e.text or "") for e in case if e.tag in ("system-out", "system-err")))
        if ids is not None:
            ids.setdefault(full, []).append(None if kind == "skipped" else f"{case.get('file', '')}:{case.get('line', '')}")
        first = flaky[0] if flaky else failed[0] if rerun else None
        message = ""
        if first is not None:
            lines = [l.strip() for l in (first.text or "").split("\n") if l.strip()]
            message = (first.get("message") or " ".join(lines[:2]))[:200]
        elements = len(flaky) or len(rerun)
        retries = nextest_attempts(len(flaky), len(rerun), out) if elements else []
        attempts = "".join((x.text or "") for e in case if e.tag in ("flakyFailure", "flakyError", "rerunFailure", "rerunError")
                           for x in e if x.tag in ("system-out", "system-err"))
        yield full, kind, t, out, (retries, message, elements, attempts)


def junit_declared_gap(root):
    """Why a parsed JUnit report holds fewer or more cases than it declares, or "": the `tests` attribute of the
    report's root and of each <testsuite>, where it has one, is the number of <testcase> elements under it."""
    for el in [root] + list(root.iter("testsuite")):
        declared = el.get("tests")
        if declared is not None and declared.isdigit() and int(declared) != sum(1 for _ in el.iter("testcase")):
            return (f"the JUnit report's <{el.tag}{' ' + repr(el.get('name')) if el.get('name') else ''}> declares "
                    f"{declared} test(s) and holds {sum(1 for _ in el.iter('testcase'))}")
    return ""


def junit_merge(out, paths):
    """One JUnit report of several (nextest.sh's two passes): every <testsuite> of each under one
    <testsuites>. Each input must exist, parse and hold as many cases as it declares (junit_declared_gap: the merged
    report keeps no input's root, so its count is read here); else nothing is written, and the unit has no
    report (UNKNOWN). Returns the number of test cases written."""
    if os.path.exists(out):
        os.remove(out)
    merged = ET.Element("testsuites")
    for p in paths:
        root = ET.parse(p).getroot()
        gap = junit_declared_gap(root)
        if gap:
            raise ValueError(f"{p}: {gap}")
        merged.extend(root.findall("testsuite") if root.tag == "testsuites" else [root])
    ET.ElementTree(merged).write(out, encoding="unicode")
    return sum(1 for _ in merged.iter("testcase"))


def parse_junit(junit, exit_code, secs, row, unit, who, ok_exits, fail_exits, partial_path=None, absent_dir=None):
    try:
        code = int(exit_code)
    except ValueError:
        code = None

    def unread_report(note):
        """A run whose report cannot be read: UNKNOWN and not whole (incomplete: no cover), and where absence records
        count (a gVisor row, or a directory named), no record of it can be tied to a test, so they read as unread."""
        res = result(row, unit, who, "UNKNOWN", exit_code, secs, note=note)
        res["incomplete"] = f"its report cannot be read ({note})"
        if absent_dir is not None or runtime(row) == "gvisor":
            res["absent_unread"] = f"its report cannot be read ({note}), so no absence record ties to a test"
        return res

    if not os.path.exists(junit):
        return unread_report(f"exit {exit_code}, and no JUnit report")
    damage = []
    case_ids = {}
    try:
        root = junit_root(junit, damage)
        cases = list(junit_cases(root, ids=case_ids))
    except ET.ParseError as e:
        return unread_report(f"the JUnit report does not parse: {e}")
    except OSError as e:
        return unread_report(f"the JUnit report cannot be read: {e}")
    # A report whose only fault is bytes that are not UTF-8 (junit_root) is read with each one as
    # U+FFFD, and its note names each one. It reads FAIL when it holds a failure, with every failure
    # it holds, and UNKNOWN when it holds none: a case its damage hid may have failed. The summary
    # reads it UNKNOWN, not KNOWN, when every failure is on the known-failure list.
    damage_note = (f"the JUnit report holds {len(damage)} byte(s) that are not UTF-8, each read as U+FFFD "
                   "(line:column, the column from 0): " + ", ".join(f"0x{b:02x} at {n}:{c}" for n, c, b in damage)
                   if damage else "")
    passed = sum(1 for c in cases if c[1] == "ok")
    # A flaky case failed first and passed on nextest's own retry: it is a failure the known-failure
    # list's `flaky: ` rule reads with its retries; the runner counted it passed, so the exit check
    # reads only the cases the runner counted failed.
    hard = [c[0] for c in cases if c[1] == "failed"]
    failures = hard + [c[0] for c in cases if c[1] == "flaky"]
    ignored = sum(1 for c in cases if c[1] == "skipped")
    rules = partial_rules(partial_path)
    skipped, partial, skip_lines, partial_lines = [], [], {}, {}
    for c in cases:
        k = skip_reading(c[0], c[3], rules) if c[1] == "ok" else None
        if k and k[1]:
            partial.append((c[0], len(k[0]), k[1]))
            partial_lines[c[0]] = k[0]
        elif k:
            skipped.append(c[0])
            skip_lines[c[0]] = k[0]
    # A test that recorded an absence (absent_records) did not pass: it left out what needs the capability.
    absent_lines, absent_why = absent_records(absent_dir, row, {c[0] for c in cases if c[1] != "skipped"})
    for name in absent_lines or ():
        if name not in failures and name not in skipped:
            skipped.append(name)
    tests = [(c[0], c[2]) for c in cases if c[1] != "skipped"]
    of = len({n for n, _ in tests} | set(failures))
    retries = {}
    for c in cases:
        outcomes, first = c[4][:2]
        if outcomes:
            retries[c[0]] = [{"outcome": o, "ran": 1, "of": of, "shape": f"nextest's own retry {i} of {len(outcomes)}",
                              "scope": "own-process", "first_failure": first} for i, o in enumerate(outcomes, 1)]

    unrecorded = [c[0] for c in cases if len(retries.get(c[0], [])) != c[4][2]]
    # What keeps this report from being a whole run's: no case, a case whose retry elements are not all read, fewer or
    # more cases than it declares, or an exit other than the runner's own for what the report records (its success where
    # no case failed, its failure where one did; flaky cases passed in the end). cover reads it for every attempt, and the
    # status below reads it too; record_retry passes a retry's real exit.
    incomplete = ("the JUnit report names no test" if not cases
                  else "a flaky case has no recorded retry: " + ", ".join(unrecorded[:12]) if unrecorded
                  else junit_declared_gap(root)
                  or (f"exit {exit_code}, which the report does not explain ({len(hard)} failed)"
                      if code not in (fail_exits if hard else ok_exits) else ""))

    def r(s, note=""):
        res = result(row, unit, who, s, exit_code, secs, passed, len(failures), ignored, failures, tests,
                     "; ".join(n for n in (damage_note, note) if n), skipped, partial, skip_lines, retries,
                     absent_lines=absent_lines, partial_lines=partial_lines)
        if damage:
            res["damaged"] = [list(b) for b in damage]
        # The case identities of each failed name (junit_cases), for test_runs: a later pass clears the failure only where
        # it ran each of them as many times.
        named = {f: [i for i in case_ids.get(f, []) if i is not None] for f in failures}
        if named:
            res["ids"] = named
        # A case of any kind (a failed or flaky one too) whose output, or the output of one of nextest's own retries of
        # it, held an absence line.
        res.update(absent_unread=absent_why or "", incomplete=incomplete,
                   printed_absent=sorted(c[0] for c in cases if ABSENT_MARK in c[3] + c[4][3]))
        return res

    if code not in ok_exits + fail_exits:
        return r("UNKNOWN", f"exit {exit_code}: the run did not finish")
    # Each of nextest's retry elements of a case has its retry record: else the reading of them is
    # broken, and a flaky or failed case would read without its retries. A run that is not whole and failed reads FAIL,
    # as parse_libtest's does, and never KNOWN (cmd_summary reads `incomplete`).
    if incomplete and not failures:
        return r("UNKNOWN", incomplete)
    if (code in ok_exits) != (not hard):
        return r("UNKNOWN", f"exit {exit_code} with {len(hard)} failed")
    if damage and not failures:
        return r("UNKNOWN", "it holds no failure, and a damaged report never reads PASS: a case its damage hid may have failed")
    if absent_why and not failures:
        return r("UNKNOWN", absent_why)
    return skip_verdict(r("FAIL" if failures else "PASS", f"not read whole: {incomplete}" if incomplete else ""))


def parse_bun(junit, log, exit_code, secs, row, unit):
    """One `bun test` run's result: its JUnit report (parse_junit), checked against bun's summary line and counts in its
    log. Each skip line of its log's console output (bun_log_marks) is in `log_marks`: a test skipped itself there, and
    no reader can say which, so a unit that read PASS reads UNKNOWN (skip_only), and the summary reads no known failure
    as covering it. In a row of NO_SKIP_ROWS a case bun skipped leaves the run not whole (`incomplete`): PASS reads
    UNKNOWN, with the count, and so does a unit whose failures are all known (cmd_summary)."""
    try:
        text = open(log, encoding="utf-8", errors="replace").read()
    except OSError:
        text = ""
    res = parse_junit(junit, exit_code, secs, row, unit, "runner", (0,), (1,))
    marks = bun_log_marks(log, junit)
    if marks:
        res["log_marks"] = marks
    m = re.search(r"^Ran (\d+) tests? across (\d+) files?\.", text, re.M)
    # A damaged report's note (parse_junit) names its bytes: it stays, before the reason here.
    if res["status"] != "UNKNOWN" and not m:
        res["status"] = "UNKNOWN"
        res["note"] = "; ".join(n for n in (res["note"], "bun ended without its summary line (`Ran N tests across M files.`), "
                                            "so the files after its last output never ran") if n)
        return res
    # bun's own counts must agree with what the JUnit reader counted. A case that failed and then passed on its own
    # `{ retry: N }` (bun 1.5.0 writes a <flakyFailure> for each failed attempt; bun 1.4.5 wrote none) reads as nextest's
    # flaky case does (parse_junit: a failure the known-failure list's `flaky: ` rule reads, never a pass): bun counted
    # it passed, so it is among bun's passes and not among its fails.
    try:
        flaky = sum(1 for c in junit_cases(junit, []) if c[1] == "flaky")
    except (ET.ParseError, OSError):
        flaky = 0
    own = {k: int(n) for n, k in re.findall(r"^\s*(\d+) (pass|fail)\s*$", text, re.M)}
    counted = (res["passed"] + len(res["self_skipped"]) + flaky, res["failed"] - flaky)
    if res["status"] != "UNKNOWN" and (own.get("pass"), own.get("fail", 0)) != counted:
        res["status"] = "UNKNOWN"
        res["note"] = "; ".join(n for n in (res["note"], f"bun counts {own.get('pass')} pass and {own.get('fail', 0)} fail, the "
                                            f"JUnit report {counted[0]} and {counted[1]}"
                                            + (f" ({flaky} flaky case(s) among the passes)" if flaky else "")) if n)
    if row in NO_SKIP_ROWS and res["ignored"]:
        why = f"{res['ignored']} case(s) skipped, and each case of this row must run"
        res["incomplete"] = res["incomplete"] or why
        res.update(status="UNKNOWN" if res["status"] == "PASS" else res["status"], note="; ".join(n for n in (res["note"], why) if n))
    if marks is None and res["status"] != "UNKNOWN":
        res.update(status="UNKNOWN", note=f"bun's log is not read for skip lines: it or its report cannot be read: {log}")
    elif marks and res["status"] == "PASS":
        res.update(status="UNKNOWN", skip_only=True,
                   note=f"{len(marks)} line(s) of bun's log say a test skipped itself, and no reader can tie them to one test: "
                        + "; ".join(marks[:12]))
    return res


def part_retries_in_shard(parts):
    """Rewrites, in place, each part's retry records as the shard's unit holds them. A record of a physical run of a unit's retries (where the
    reader records one: `run`, numbered from 1 within the unit, and `cases`, each name whose count of cases the run ran
    differs from the unit's first attempt, 0 for a test it did not run) is numbered and counted within its part, a
    process of its own. In the shard each run takes the next number after the earlier parts' runs, so that no two parts'
    runs share one, and its `cases` count against the shard's tests: a test of another part, which the run did not run,
    counts 0. A reader of the shard then keeps every part's runs apart and reads a run of one part as telling nothing of
    another part's tests. Counts are case_counts': each test's cases, and 1 for a failure not listed as a test."""

    def counts(tests, failures):
        c = {}
        for name, _ in tests:
            c[name] = c.get(name, 0) + 1
        for name in set(failures) - set(c):
            c[name] = 1
        return c

    shard = counts([t for r in parts for t in r.get("tests", [])], [f for r in parts for f in r.get("failures", [])])
    offset = 0
    for r in parts:
        own = counts(r.get("tests", []), r.get("failures", []))
        recs = [t for ts in r.get("retries", {}).values() for t in ts if "run" in t]
        number = {run: offset + i for i, run in enumerate(sorted({t["run"] for t in recs}), 1)}
        offset += len(number)
        for t in recs:
            t["run"] = number[t["run"]]
            if "cases" in t:
                ran = {n: t["cases"].get(n, own.get(n, 0)) for n in set(shard) | set(t["cases"])}
                t["cases"] = {n: k for n, k in sorted(ran.items()) if k != shard.get(n, 0)}


def parse_bun_parts(row, unit, paths):
    """One unit's result from the results of its parts (PATHS): ts.sh's coding-agent shard runs its files in processes
    of at most 10, each read by parse_bun as a unit of its own, its flaky retries included. It reads as one process
    over every file would: the counts add up, the lists join, and each test keeps its skip lines and retries. The
    status is the parts' worst: UNKNOWN when a part reads UNKNOWN for any reason but tests that skipped themselves
    (skip_only), or a part's result is missing or does not parse; else FAIL when a part failed; else UNKNOWN with
    skip_only when a part's tests skipped themselves, as skip_verdict reads one process; else PASS. The exit is the
    first part's that is neither bun's pass (0) nor its fail (1), else 1 when a part failed, else 0. The note names
    each part that has one. Each part's retry runs keep numbers and case counts of the shard's (part_retries_in_shard)."""
    parts, unread = [], []
    for p in paths:
        try:
            r = json.load(open(p, encoding="utf-8"))
        except (OSError, ValueError):
            r = None
        if isinstance(r, dict) and r.get("status"):
            parts.append(r)
        else:
            unread.append(os.path.basename(p))
    part_retries_in_shard(parts)
    exits = [str(r.get("exit")) for r in parts]
    code = next((e for e in exits if e not in ("0", "1")), "1" if "1" in exits else "0")
    res = result(row, unit, "runner", "PASS", code, sum(float(r.get("seconds") or 0) for r in parts))
    for r in parts:
        for k, v in r.items():
            if k in ("row", "unit", "who", "status", "exit", "seconds", "note", "skip_only"):
                continue
            if isinstance(v, bool):
                res[k] = res.get(k, False) or v
            elif isinstance(v, (int, float)):
                res[k] = res.get(k, 0) + v
            elif isinstance(v, list):
                res[k] = res.get(k, []) + v
            elif isinstance(v, dict):
                merged = res.setdefault(k, {})
                for n, x in v.items():
                    merged[n] = merged[n] + x if isinstance(x, list) and isinstance(merged.get(n), list) else x
            elif v:
                res[k] = "; ".join(s for s in (res.get(k), str(v)) if s)
    skip_only = [r for r in parts if r["status"] == "UNKNOWN" and r.get("skip_only")]
    unknown = [r for r in parts if r["status"] not in ("PASS", "FAIL") and not (r["status"] == "UNKNOWN" and r.get("skip_only"))]
    notes = [] if parts else [f"no part reported, of {len(paths)}"]
    notes += [f"{n}: its result is missing or does not parse" for n in unread]
    notes += [f"{r['unit']}: {r['note']}" for r in parts if r.get("note")]
    res["note"] = "; ".join(notes)
    if not parts or unread or unknown:
        res["status"] = "UNKNOWN"
    elif any(r["status"] == "FAIL" for r in parts):
        res["status"] = "FAIL"
    elif skip_only:
        res.update(status="UNKNOWN", skip_only=True)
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


# The rows whose units ts.sh's `one` runs, so whose JUnit reports bun writes, each unit's log beside its report:
# `<row>-<unit>.log` and `.junit.xml`, a retry's `.retryN.log` and `.retryN.xml`. skip-lines finds a bun log by them
# (bun_log_report), and a retry is read as bun's by them (retry_reading): `one` writes the first attempt and each retry.
BUN_ROWS = ("ts-small", "ts-native", "ts-ca", "ts-sql")
# The bun rows whose every case must run: ts-sql's job gives its files the server they skip without, so a case that
# skipped there found none (its URL's variable renamed in the tests, say).
NO_SKIP_ROWS = ("ts-sql",)
# bun's own line for each case it ran, its case's name after the result word: `(pass) <describe> > <name> [1.00ms]` (no time
# where it rounds to none), `(pass) <name> (attempt 2) [1.00ms]` for a case that passed on a retry of its own (`{ retry:
# N }`; a failed attempt writes no result line of its own, only its error), `(fail) <name> [1.00ms]`, and `(skip) <name>`
# and `(todo) <name>` with no time and no attempt (bun 1.4.5). A name over several lines has the time after its last line.
BUN_RESULT_LINE = re.compile(r"\((pass|fail|skip|todo)\) ")
BUN_RESULT_TIME = re.compile(r" \[[0-9]+(?:\.[0-9]+)?m?s\]$")
BUN_RESULT_ATTEMPT = re.compile(r" \(attempt [0-9]+\)$")
# The kind of case (junit_cases' kind) each result word of bun's names.
BUN_WORD_KIND = {"pass": "ok", "fail": "failed", "skip": "skipped", "todo": "skipped"}
# bun's error for a failed attempt, written before the case's result: its source excerpt of the test's file (lines `N |
# <source>`, `N |` for an empty one, then mostly a caret line under the failing column), its heading (`error: <message>`,
# `<Name>Error: <message>`), the values it compared or their diff, then its stack, frames that end with their place
# (bun_frame). An error made in native code has no excerpt (an AbortError of `c.abort()`: its heading, `DOMException {
# ... }`, one stack line). A test's write with no newline joins bun's first excerpt line (`calling helper: 1 | export
# function helper() {`, `... for case 71 | ...` after a write that ended in `7`): the excerpt starts where the digits of
# its number do, at the first such place after the write unless a skip form sits between it and the last (BUN_EXCERPT_JOINED,
# bun_joined_excerpt).
BUN_EXCERPT_LINE = re.compile(r" *([0-9]+) \|(?: |$)")
BUN_EXCERPT_JOINED = re.compile(r"(?<![0-9])([0-9]+) \|(?: |$)")
BUN_EXCERPT_CARET = re.compile(r" *\^")
BUN_FRAME_START = re.compile(r" +at \S")
# The line and column that end a frame's place (bun_frame); its line is where bun's excerpt for that frame ends.
BUN_FRAME_END = re.compile(r":([0-9]+)(?::([0-9]+))?$")
# A place with no parentheses round it is a path from the root (`/`, a drive letter, `file:`, `node:`), or one with no
# blank and a `/` or `\` (no `:` before it) or a file extension (`helper.ts`).
BUN_FRAME_ROOT = re.compile(r"/|[A-Za-z]:\\|file:|node:")
BUN_FRAME_EXT = re.compile(r"[A-Za-z][A-Za-z0-9]*")
BUN_FRAME_LINE_COL = re.compile(r"[0-9]+:[0-9]+(?::[0-9]+)?")


def bun_frame_path(path):
    """Whether PATH, a bare frame's place less its line and column, is a path (bun_frame); each test a scan of it."""
    if BUN_FRAME_ROOT.match(path):
        return True
    if re.search(r"\s", path):
        return False
    slash = min((i for i in (path.find("/"), path.find("\\")) if i >= 0), default=-1)
    if slash >= 0:
        return ":" not in path[:slash]
    base, dot, ext = path.rpartition(".")
    return bool(dot and base and ":" not in base and BUN_FRAME_EXT.fullmatch(ext))


def bun_frame(text):
    """The place of TEXT when it is one of bun's stack frames, `      at <name> (<place>)` or `      at <place>`, else None.
    Where a test's print and a frame look alike, the print wins: a frame is taken out with bun's error, a print is kept,
    so no frame holds a skip form (bun_skip_line) in its name, or in a place in parentheses that holds a blank, or `: ` in
    its place. A place in parentheses (the first ` (` after the name; it may hold spaces and parentheses, `work
    (copy)/`) is a path (a `/` or `\\`, `node:`, `file:`, `native`, or one bun_frame_path reads: `t.test.ts`), a bare
    `<line>:<col>`, or any text with no blank and no skip form that ends in `:<line>:<col>` (`bin:3:117`, a sourceURL;
    `my-script:1:136`, a node:vm filename; `blob:<uuid>:1:31`), and ends with its line and column (BUN_FRAME_END) or is
    `native`: `    at least 3 retries (limit:5)` and `    at device check (skipped, no /dev/gpu0 until 08:30)` are no
    frames. A place with none round it ends so and is a path
    (bun_frame_path), and one with a blank ends in `:<line>:<col>`: `    at /dev/gpu0 until 08:30` is no frame. Each test
    is a scan of the line, so a long line reads in linear time."""
    if not BUN_FRAME_START.match(text):
        return None
    s = text.rstrip("\r").lstrip(" ")[len("at "):]
    if s.endswith(")") and " (" in s:
        cut = s.index(" (")
        place = s[cut + 2:-1]
        blank = re.search(r"\s", place) is not None
        if ": " in place or bun_skip_line(s[:cut]) or (blank and bun_skip_line(place)):
            return None
        if place in ("native", "[native code]"):
            return place
        end = BUN_FRAME_END.search(place)
        if end is None:
            return None
        pathlike = ("/" in place or "\\" in place or place.startswith(("node:", "file:", "native:"))
                    or BUN_FRAME_LINE_COL.fullmatch(place) or bun_frame_path(place[:end.start()])
                    or (not blank and end.group(2) is not None and not bun_skip_line(place)))
        return place if pathlike else None
    end = BUN_FRAME_END.search(s)
    if end is None or bun_skip_line(s):
        return None
    path = s[:end.start()]
    if ": " in path or (re.search(r"\s", path) and end.group(2) is None):
        return None
    return s if bun_frame_path(path) else None


def bun_number(digits):
    """The line number DIGITS spell, or None where they are more than nine (int() refuses 4,301 digits, and no source
    file has a billion lines): a number no reader can trust is no number."""
    return int(digits) if len(digits) <= 9 else None


def bun_source_line(frames):
    """The line of the first of FRAMES (bun's stack frames, as text) whose place is a path of the tests' own, not
    `node:`'s or native code's: the line bun's excerpt shows (bun prints the excerpt of the first frame with source of
    its own); None where no frame has one."""
    for text in frames:
        place = bun_frame(text)
        if place and ("/" in place or "\\" in place) and not place.startswith("node:"):
            return bun_number(BUN_FRAME_END.search(place).group(1))
    return None


BUN_ERROR_HEADING = re.compile(r"(?:error|[A-Z][A-Za-z0-9_$]*(?:Error|Exception))(?::|$)")
# bun's own lines that say skip, N the report's skipped cases less its todo cases (which bun counts apart, ` N todo`): the
# list's head and the count. bun writes them after its last file's results; a line of this shape and count anywhere in the
# log is read as bun's own.
BUN_SKIP_COUNTS = (re.compile(r"([0-9]+) tests? skipped:"), re.compile(r" ([0-9]+) skip"))
# A skip line in a bun log's console output (bun_skip_line), beside SKIP_MARKER. bun writes a test's console.log to stdout
# and console.error to stderr, and ts.sh joins the two in one log: a test's write with no newline and its next write on the
# other stream share a line (`checking filesystem... UNKNOWN: no sparse file here`), as a write and bun's result do
# (bun_console). So a skip form SKIP_MARKER reads at a line's start (SKIP_FORM) is read where it starts in the line too,
# but not where it is inside a word: a lowercase form after a letter (`unskipped`, `cannot run`), an uppercase one after an
# uppercase letter (`NOSKIP`); after a lowercase letter an uppercase form starts a write (`probeUNKNOWN: no device`). And
# not a count of 0 skipped (`(0 skipped)`, BUN_ZERO_SKIPPED), which says no skip. A form with a colon after it, in any
# case (BUN_SKIP_COLON), is a skip line's shape whatever comes before it (`probeskipped: no device`, `CPUUNKNOWN: no
# device`, `sKiPpEd: no device`; `unskipped: 3` too, read as a skip), a 0 too (`attempt 0 skipped: no device`): so a
# count of 0 skipped is one with no colon after it, in both readers (skip-lines drops each part bun_skip_line reads before
# it drops a count). And the Bun tests' own forms (grep packages/*/test and scripts for a print that says skip) that hold
# no such form: `[skip] ...`, read after any text, and `Skipping ...`, an uppercase form (`, skipping`, `cases skipped:`,
# `will be skipped` and `(3 skipped)` hold one). Only a bun log reads these: in every other row's output `, skipping` and
# its kin are forms no rule reads.
BUN_ZERO = r"(?<![0-9])0 "
BUN_ZERO_SKIPPED = re.compile(BUN_ZERO + r"skipped\b")
_SKIP_FORMS = SKIP_FORM[len("(?:"):-len(")")].split("|")
BUN_SKIP_COLON = "(?i:" + "|".join(f.replace("\\b", "").rstrip(":") for f in _SKIP_FORMS) + r")[ \t]*:"
BUN_SKIP_MARKER = re.compile(
    r"(?<![A-Za-z])(?:" + "|".join(("(?<!" + BUN_ZERO + ")" if f.startswith("skipped") else "") + f
                                   for f in _SKIP_FORMS if f[0].islower()) + ")"
    r"|(?<![A-Z])(?:" + "|".join([f for f in _SKIP_FORMS if f[0].isupper()] + [r"Skipping\b"]) + r")|\[skip\]|" + BUN_SKIP_COLON)


def bun_skip_line(line):
    """Whether LINE, console output of a bun log (bun_console), says a test skipped itself: SKIP_MARKER or BUN_SKIP_MARKER
    reads it, or its text after a CR."""
    return any(SKIP_MARKER.search(p) or BUN_SKIP_MARKER.search(p) for p in line.split("\r"))


def bun_log_text(path):
    """A bun log's text: its bytes as UTF-8, each byte that is not UTF-8 read as U+FFFD, no line end translated; None when
    it cannot be read."""
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8", "replace")
    except OSError:
        return None


def bun_report(junit):
    """What bun's own lines of its log can be, from its JUnit report: ({(kind, its name's first line, (its other lines,
    ...)) of each case}, {each file the report names}, how many cases it skipped that are not todo cases, `<skipped
    message="TODO"/>`, which bun's skip lines do not count); None when the report cannot be read (parse_junit names
    that). bun names a case on its result lines by the describe blocks it is in, outermost first, each with ` > ` after
    it, then its name (the <testsuite> elements around the case, less the outermost, its file's, whose name and a colon
    is the line bun writes before the file's results; bun writes a nested case's classname innermost first, so classname
    is not that name)."""
    try:
        # As parse_junit reads it: a report damaged only by bytes that are not UTF-8 reads with each as U+FFFD, as
        # bun_log_text reads the log, so its unit keeps the verdict parse_junit gives it.
        root = junit_root(junit, [])
    except (OSError, ET.ParseError):
        return None
    parent = {c: p for p in root.iter() for c in p}
    results, files, skipped = set(), set(), 0
    for case in root.iter("testcase"):
        blocks, p = [], parent.get(case)
        while p is not None:
            if p.tag == "testsuite":
                blocks.append(p.get("name", ""))
            p = parent.get(p)
        if blocks:
            files.add(blocks[-1])
        skip = case.find("skipped")
        kind = ("skipped" if skip is not None else
                "failed" if any(e.tag in ("failure", "error") for e in case) else "ok")
        skipped += kind == "skipped" and skip.get("message") != "TODO"
        first, *rest = " > ".join(blocks[-2::-1] + [case.get("name", "")]).split("\n")
        results.add((kind, first, tuple(rest)))
    return results, files, skipped


def bun_result_names(word, text):
    """The names TEXT (a result line's last line, after its word) can end, as bun writes it, in the order they are tried,
    each with whether it is the result of a case that failed an attempt: the text less its time, then also less its
    attempt, then (where bun wrote no time: a skip or todo result never has one) its whole text."""
    timed = BUN_RESULT_TIME.sub("", text, count=1)
    names = [(timed, word == "fail")]
    retried = BUN_RESULT_ATTEMPT.sub("", timed, count=1)
    if retried != timed:
        names.append((retried, True))
    if timed != text:
        names.append((text, word == "fail"))
    return names


def bun_result_at(lines, k, at, results, multi):
    """How many lines from lines[k][at:] are bun's own result line for a case of its report (RESULTS: bun_report's; MULTI:
    {(kind, first line): [other lines, ...]} of its names over several lines), and whether that case failed an attempt (a
    `(fail)` result, or a result `(attempt N)`); (0, False) when they are none. The longest name of the report that the
    lines hold is read: a name over the most lines first, a one-line name last (cases `validates` and `validates\\nskipped:
    a valid enum label` start alike)."""
    m = BUN_RESULT_LINE.match(lines[k], at)
    if not m:
        return 0, False
    word, head = m.group(1), lines[k][m.end():]
    kind = BUN_WORD_KIND[word]
    for rest in sorted(multi.get((kind, head), ()), key=len, reverse=True):
        got = lines[k + 1:k + 1 + len(rest)]
        if len(got) == len(rest) and got[:-1] == list(rest[:-1]):
            for name, failed in bun_result_names(word, got[-1]):
                if name == rest[-1]:
                    return 1 + len(rest), failed
    for name, failed in bun_result_names(word, head):
        if (kind, name, ()) in results:
            return 1, failed
    return 0, False


def bun_errors(parts):
    """PARTS ([(line number, text)], the console output since bun's last own line, before the result of a case that failed
    an attempt) less each error bun wrote, each taken out on its own: a run of bun's stack frames (bun_frame) ends
    one, and bun_error_start says where it starts. An error nothing bounds (no stack line, or no excerpt and no heading) is
    not taken out. What the tests printed before, between and after the errors is kept: the file's and its hooks' output,
    a failed attempt's prints, the attempt that passed, and a write that bun's first excerpt line joined. And no line that
    holds a skip form (bun_skip_line) is ever taken out: where the span read as bun's error holds one, that line (or the
    part of it after a joined write) is kept, and reads as a mark. No reader can tell for sure which lines of the span bun
    wrote, so a skip line there is kept: fail-closed, also where bun's own error, excerpt or frame says skip."""
    keep, prev, i = [], 0, 0
    while i < len(parts):
        if not bun_frame(parts[i][1]):
            i += 1
            continue
        end = i
        while end < len(parts) and bun_frame(parts[end][1]):
            end += 1
        got = bun_error_start(parts, prev, i)
        if got is None:
            keep += parts[prev:end]
        else:
            start, cut = got
            keep += parts[prev:start] + ([(parts[start][0], parts[start][1][:cut])] if cut else [])
            span = [(parts[start][0], parts[start][1][cut or 0:])] + parts[start + 1:end]
            keep += [p for p in span if bun_skip_line(p[1])]
        prev = i = end
    return keep + parts[prev:]


def bun_joined_excerpt(text, number, from_start=False):
    """Where in TEXT bun's excerpt line NUMBER starts after a write that had no newline, or None: at the digits before
    ` |` that spell NUMBER, after any digits the write ended in (`case 7` then line 1 reads `case 71 |`); where NUMBER is
    None, at the whole run of digits. Of several such places, the first (bun's excerpt line follows the write, and its
    source may hold `N |` too: `/* example 1 | value */`), unless the text between the first and the last holds a skip
    form (bun_skip_line): no reader can tell the write's `N |` from bun's (`case 1 | skipped: device absent; case 7` then
    line 1), so the text that may be the write's is kept, from the last. With FROM_START, the start of TEXT is a place too
    (0: the line is bun's from its start): a line that starts `N |` may be a write that starts so, joined to bun's line
    later (`1 | skipped: device absent; case 71 | export function ...`). Each digit run is tried once, from its start."""
    cuts = []
    for m in BUN_EXCERPT_JOINED.finditer(text):
        if number is None:
            k = m.start()
        elif m.group(1).endswith(str(number)):
            k = m.end(1) - len(str(number))
        else:
            continue
        if k or from_start:
            cuts.append(k)
    if not cuts:
        return None
    return cuts[-1] if bun_skip_line(text[cuts[0]:cuts[-1]]) else cuts[0]


def bun_error_start(parts, lo, hi):
    """Where in PARTS[lo:hi] the error whose stack starts at HI starts (bun_errors): (its first line, and how much of that
    line a test's write holds before bun's text, or None), or None where nothing bounds it. It starts at the first line of
    the last source excerpt (BUN_EXCERPT_LINE) since the error before it, or at the line before that when bun's first
    excerpt line joined a write there (BUN_EXCERPT_JOINED, its number one less), or inside that first line when it starts
    `N |` but may be a write joined to bun's line further on (bun_joined_excerpt with FROM_START); at an excerpt of one
    line joined to a write, the line before the caret line (its number the line of the first frame with source of the
    tests' own, bun_source_line); else at its heading
    (BUN_ERROR_HEADING), the last one before its stack."""
    excerpt = [j for j in range(lo, hi) if BUN_EXCERPT_LINE.match(parts[j][1])]
    if excerpt:
        j = excerpt[-1]
        while j > lo and BUN_EXCERPT_LINE.match(parts[j - 1][1]):
            j -= 1
        number = bun_number(BUN_EXCERPT_LINE.match(parts[j][1]).group(1))
        cut = bun_joined_excerpt(parts[j - 1][1], number - 1) if j > lo and number is not None else None
        if cut is not None:
            return j - 1, cut
        nxt = BUN_EXCERPT_LINE.match(parts[j + 1][1]) if j + 1 < hi else None
        first = bun_number(nxt.group(1)) if nxt else number
        first = first - 1 if nxt and first is not None else first
        lead = bun_joined_excerpt(parts[j][1], first, from_start=True)
        return (j, lead) if lead else (j, None)
    caret = next((c for c in range(hi - 1, lo, -1) if BUN_EXCERPT_CARET.fullmatch(parts[c][1])), None)
    stack, k = [], hi
    while k < len(parts) and bun_frame(parts[k][1]):
        stack.append(parts[k][1])
        k += 1
    number = bun_source_line(stack)
    if caret is not None and (cut := bun_joined_excerpt(parts[caret - 1][1], number)) is not None:
        return caret - 1, cut
    heading = next((j for j in range(hi - 1, lo - 1, -1) if BUN_ERROR_HEADING.match(parts[j][1])), None)
    return None if heading is None else (heading, None)


def bun_console(text, report):
    """The parts of a bun log (TEXT) that bun did not write: each test's console output, on stdout and stderr, which bun's
    JUnit report does not hold, as [(the line's number from 1, the part)]. bun's own lines are bound to its report
    (REPORT: bun_report): a case's result line (bun_result_at), the line naming each file of the report, and the two lines
    that count the skipped cases (BUN_SKIP_COUNTS) when the count is the report's and not 0. A result line may end a line a
    test's console output began (bun writes its results to stderr, a test's console.log to stdout, and the runner joins
    the two, so a test's write without a newline is followed by bun's result on the same line): the result is read from
    its own start, its leftmost start that is a result line of a case of the report, and the text before it is console
    output. Before the result of a case that failed an attempt (a `(fail)` result, or a pass `(attempt N)`), bun wrote
    each failed attempt's error (its excerpt, heading, values and stack): bun_errors takes each out. A failing test's own
    output before its error stays (a skip line there keeps its unit from KNOWN). A start is tried only where the text after
    it, whole or less the line's time and attempt, is as long as a name of the report (no other can bind), so each line is
    read in time linear in its length for a given report."""
    results, files, skipped = report
    multi = {}
    for kind, first, rest in results:
        if rest:
            multi.setdefault((kind, first), []).append(rest)
    lengths = {len(first) for _, first, _ in results}
    lines, out, k, since = text.split("\n"), [], 0, 0
    while k < len(lines):
        line, n = lines[k], 0
        timed = BUN_RESULT_TIME.search(line)
        tend = timed.start() if timed else len(line)
        tried = BUN_RESULT_ATTEMPT.search(line, 0, tend)
        ends = {len(line), tend, tried.start() if tried else tend}
        for m in BUN_RESULT_LINE.finditer(line):
            if not any(e - m.end() in lengths for e in ends):
                continue
            n, failed = bun_result_at(lines, k, m.start(), results, multi)
            if n:
                if failed:
                    out[since:] = bun_errors(out[since:])
                if m.start():
                    out.append((k + 1, line[:m.start()]))
                break
        k += n or 1
        if not n and not (line.endswith(":") and line[:-1] in files) and not any(
                (c := rx.fullmatch(line)) and skipped and c.group(1) == str(skipped) for rx in BUN_SKIP_COUNTS):
            out.append((k, line))
            continue
        since = len(out)
    return out


def bun_log_marks(log, junit):
    """The skip lines of a bun unit's log in its console output (bun_console): each part bun_skip_line reads, as `<log>:
    <the part>` (no line number: the order of a run's output moves, and the summary compares each finding with the
    previous cut's). No reader can tie such a line to one test. None when the log or its report cannot be read: without
    the report no line of the log can be told from bun's own (its `N tests skipped:` line is a skip marker)."""
    text, report = bun_log_text(log), bun_report(junit)
    if text is None or report is None:
        return None
    return [f"{os.path.basename(log)}: {part[:300] + '…' if len(part) > 300 else part!r}"
            for _, part in bun_console(text, report) if bun_skip_line(part)]


def bun_unit_marks(r):
    """The skip lines of a bun unit's logs, its first attempt's (parse_bun's `log_marks`) and each whole-unit retry's
    (record_retry's), each once: a mark names its log, and a retry's is kept for each flaky test it was read for."""
    return list(dict.fromkeys(r.get("log_marks", []) + [m for ts in r.get("retries", {}).values() for t in ts
                                                         for m in t.get("log_marks", [])]))


# What passing_outputs names a bun log's console output by, in place of a test (bun_console: no reader can tie it to one).
BUN_CONSOLE = "console output"


def bun_log_report(f):
    """The JUnit report beside a bun log F (BUN_ROWS), or None when F is no bun log: its name starts with a Bun row's, as
    ts.sh names it."""
    if not f.startswith(tuple(r + "-" for r in BUN_ROWS)) or not f.endswith(".log"):
        return None
    m = re.fullmatch(r"(.*\.retry[0-9]+)\.log", f)
    return m.group(1) + ".xml" if m else f[:-len(".log")] + ".junit.xml"


# The clippy row applies the cut's rule (Cut7's kit: a crate fails only on findings beyond what the
# release already has) without linting the release a second time: the findings the release has
# are checked in, one line per (crate, file, lint code, message) with a count. See the file's
# header for how to regenerate it.
CLIPPY_BASELINE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "clippy-baseline.txt")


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


def read_clippy_baseline(path):
    """{(crate, file, code, message): count} from the baseline file: `crate<TAB>file<TAB>code<TAB>
    count<TAB>message` a line, `#` comments. A missing or malformed file stops sc.py: the crate then
    has no result, and reads UNKNOWN."""
    lines = read_lines(path)
    if lines is None:
        sys.exit(f"no clippy baseline at {path}")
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


def clippy_baseline_lines(log, crate, crate_dir, metadata, baseline_path=CLIPPY_BASELINE):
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
    cargo builds no unit whose dependency did not compile (at Cut15, Cut16 and Cut17, omp-shell's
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


def parse_clippy(log, exit_code, secs, crate, crate_dir, ctl_log, ctl_file, metadata, baseline_path=CLIPPY_BASELINE):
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


def platform_results(pc_dir, commit, partial_path=None, not_markers_path=SKIP_FORMS_NOT_MARKERS):
    """One result per platform in PLATFORMS from the platform checks' own report (pc-report:
    summary.md, verdicts.tsv, tests.tsv, passes.json) and each leg's meta.env and JUnit report, all
    found under pc_dir. The verdict is the report's own, for the head tree and the runner's user: PASS
    reads PASS; FAIL, TIMEOUT and FLAKY read FAIL with each test that did not pass named; any
    other verdict, a report of another commit, or a platform it gives no verdict for reads UNKNOWN.
    An UNKNOWN names the head build's failure on that platform, when its build record
    (pc-build-<platform>-head) shows one, with the first compiler error. Each passing attempt the
    report counted is read from passes.json (pc.py writes each test's kept output of exactly the
    passing attempts tests.tsv counts in `passed`; the legs keep it with keep_success_output, which
    sami-checks.yml sets) by the Linux rows' rule: a test whose output holds a skip marker the
    partial-skip list (partial_path) does not let it print skipped itself, and its unit is UNKNOWN
    by name (skip_reading, skip_verdict). Its unit is UNKNOWN too, or stays FAIL when a test failed,
    for a passing attempt whose output is empty or not in passes.json, where a marker could not be
    seen (unread_output), and for a line of a passing attempt's output that says it skipped in a form
    SKIP_MARKER does not read and the exceptions file (not_markers_path) does not name
    (unread_skip_lines: the skip-lines unit's rule, which reads the Linux rows' output and not the
    platforms')."""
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
    try:
        outputs = {(e["platform"], e["tree"], e["user"], e["binary"], e["test"]): e["outputs"]
                   for e in json.load(open(os.path.join(report, "passes.json"), encoding="utf-8"))}
    except (OSError, ValueError, TypeError, KeyError):
        outputs = None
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

    rules = partial_rules(partial_path)
    pats = not_marker_patterns(not_markers_path)

    def row(p):
        key = lambda row: (row.get("platform"), row.get("tree"), row.get("user")) == (p, "head", "user")
        lines = [v.get("verdict", "") for v in verdicts if key(v)]
        if len(lines) != 1:
            bf = build_failure(p)
            return result(p, unit, "runner", "UNKNOWN", "-", 0, note=f"the platform checks' report gives {len(lines)} verdicts "
                          f"for the head on {p}, not 1" + (f"; {bf}" if bf else ""))
        line = lines[0]
        mine = [t for t in tests if key(t)]
        # A failure is named as the JUnit report names the test (binary::test), so the known-failure
        # list can name it. A timeout, or a test with no verdict, gets its verdict after the name, so no
        # entry makes it KNOWN. Its retries are nextest's own, in the same run (the shared reader,
        # junit_cases: a <flakyFailure> attempt that then passed is a fail then a pass; each
        # <rerunFailure> is a fail), one record each, scope own-process, over every repeat of every
        # leg: failure_reason gives a flaky entry its reason only when one of them passed.
        bad = []
        for t in mine:
            v = t.get("verdict")
            if v != "PASS":
                bad.append(f"{t.get('binary')}::{t.get('test')}" + ("" if v in ("FAIL", "FLAKY") else f" ({v})"))
        times, retries, unrecorded = [], {}, []
        for _, d in legs.get(p, ()):
            try:
                cases = list(junit_cases(os.path.join(d, "junit.xml")))
            except (OSError, ET.ParseError):
                continue
            times += [(c[0], c[2]) for c in cases if c[1] != "skipped"]
            of = len({c[0] for c in cases if c[1] != "skipped"})
            for c in cases:
                outcomes, first, elements = c[4][:3]
                # Each of nextest's retry elements has its record, as parse_junit requires: else the
                # reading of them is broken, and the case would read without its retries.
                if len(outcomes) != elements:
                    unrecorded.append(c[0])
                retries.setdefault(c[0], []).extend(
                    {"outcome": o, "ran": 1, "of": of, "shape": f"nextest's own retry {i} of {len(outcomes)}",
                     "scope": "own-process", "first_failure": first} for i, o in enumerate(outcomes, 1))
        # A run_seconds that is no short whole number (a record the platform report read as malformed)
        # is no timing: the row keeps the report's verdict.
        secs = max((int(kv["run_seconds"]) for kv, _ in legs.get(p, ())
                    if re.fullmatch(r"[0-9]{1,9}", kv.get("run_seconds", ""))), default=0)
        exit_code = ",".join(kv.get("run_exit", "?") for kv, _ in legs.get(p, ())) or "-"
        ign = re.search(r"\bignored=(\d+)", line)
        status = {"PASS": "PASS", "FAIL": "FAIL", "TIMEOUT": "FAIL", "FLAKY": "FAIL"}.get(line.split(" ", 1)[0], "UNKNOWN")
        note = line if status == "UNKNOWN" else ""
        if (status == "PASS" and (bad or not mine)) or (status == "FAIL" and not bad):
            status, note = "UNKNOWN", f"the verdict ({line}) and the report's test list disagree"
        if unrecorded:
            status, note = "UNKNOWN", "a flaky case has no recorded retry: " + ", ".join(sorted(set(unrecorded))[:12])
        if status == "UNKNOWN" and build_failure(p):
            note += "; " + build_failure(p)
        # Every passing attempt the report counted (tests.tsv's `passed`, a retry's pass too, whatever
        # the test's verdict) is read from passes.json. A libtest binary prints `running 1 test` for
        # each test nextest runs, so a kept output is never empty: an empty one, a test with no entry,
        # or one with another count than `passed`, is unread. Each output that was kept is read all the
        # same, so an unread attempt hides no skip in another. A test skipped itself when any of its
        # passing attempts printed a skip marker the partial-skip list does not let it print; each line
        # of one in a form the summary does not read is unread.
        skipped, partial, skip_lines, unread, unread_lines = [], [], {}, [], {}
        for t in mine:
            n = f"{t.get('binary')}::{t.get('test')}"
            outs = (outputs or {}).get((p, "head", "user", t.get("binary"), t.get("test")))
            passed = str(t.get("passed")).split("/", 1)[0]
            if passed == "0" and not outs:
                continue
            kept = [o for o in outs if isinstance(o, str) and o.strip()] if isinstance(outs, list) else []
            if not isinstance(outs, list) or str(len(outs)) != passed or len(kept) != len(outs):
                unread.append(n)
            outs = kept
            for o in outs:
                for l in unread_skip_lines(o, pats):
                    unread_lines.setdefault(l, []).append(n)
            reads = [k for k in (skip_reading(n, o, rules) for o in outs) if k]
            whole = [k for k in reads if not k[1]]
            if whole:
                skipped.append(n)
                skip_lines[n] = list(dict.fromkeys(l for k in whole for l in k[0]))
            elif reads:
                partial.append((n, len(dict.fromkeys(l for k in reads for l in k[0])), "; ".join(dict.fromkeys(k[1] for k in reads))))
        res = skip_verdict(result(p, unit, "runner", status, exit_code, secs, len(mine) - len(bad), len(bad),
                                  int(ign.group(1)) if ign else 0, bad, times, note, skipped, partial, skip_lines,
                                  retries={f: retries[f] for f in bad if retries.get(f)}))
        res["unread_output"] = unread
        res["unread_skip_lines"] = [f"{l!r}, printed by {ts[0]}" + (f" and {len(ts) - 1} more" if len(ts) > 1 else "")
                                    for l, ts in sorted(unread_lines.items())]
        said = []
        if outputs is None:
            said.append(f"the platform checks' report has no readable passes.json, so no passing test's output was read "
                        f"({len(unread)} test(s))")
        elif unread:
            said.append(f"{len(unread)} test(s) passed with no output kept in the platform checks' passes.json, so a skip "
                        "marker it printed cannot be read: " + ", ".join(unread[:12]))
        if unread_lines:
            said.append(f"{len(unread_lines)} skip line(s) of passing tests that the summary does not read (each must "
                        "be read by SKIP_MARKER or named in skip-forms-not-markers.txt): " + "; ".join(res["unread_skip_lines"][:6]))
        if said:
            res.pop("skip_only", None)
            res["note"] = "; ".join(([res["note"]] if res["note"] else []) + said)
            if res["status"] == "PASS":
                res["status"] = "UNKNOWN"
        return res

    out = []
    for p in PLATFORMS:
        # A fault reading one platform's unit leaves that row UNKNOWN, naming it, and every other row
        # written: a summary with no row file at all would lose the rows that read fine.
        try:
            out.append(row(p))
        except Exception as err:
            out.append(result(p, unit, "runner", "UNKNOWN", "-", 0,
                              note=f"this platform's results could not be read: {type(err).__name__}: {err}"[:300]))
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
        bins = omp_shell_binaries(meta)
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
    else:
        for key in ["set-runner", "set-root", "lib4"] + [f"gv-{r}-{w}" for r in ("set", "lib4", "orphan") for w in GV_WHO]:
            notes[key] = "the build gave no binary list, so the set could not run"
    for who in SET_WHO:
        exp.append(("builtins", "omp-builtins", who))
    for who in SET_WHO:
        for p in range(1, WORKSPACE_PARTS + 1):
            exp.append(("workspace", f"part {p}/{WORKSPACE_PARTS}", who))
    for unit, _, _, _ in TS_SMALL:
        exp.append(("ts-small", unit, "runner"))
    for unit, _, _, _ in TS_NATIVE:
        exp.append(("ts-native", unit, "runner"))
    exp.append(("ts-native", TS_DRIFT_UNIT, "runner"))
    for s in range(1, CODING_AGENT_SHARDS + 1):
        exp.append(("ts-ca", f"shard {s}/{CODING_AGENT_SHARDS}", "runner"))
    exp.append(("ts-sql", "mysql", "runner"))
    exp.append(("checkts", "check:ts", "runner"))
    for p in PLATFORMS:
        exp.append((p, PLATFORM_CRATES, "runner"))
    for c in CLIPPY_CRATES:
        exp.append(("clippy", c, "runner"))
    exp.append(("skipforms", "tree", "runner"))
    for who in GV_WHO:
        exp.append((f"gv-builtins-{who}", "omp-builtins", who))
    # The run-time half, which the summary job runs on the results before the summary (sc.py skip-lines).
    exp.append(("skipforms", "runtime", "runner"))
    for u in DOCS_UNITS:
        exp.append(("docs", u, "runner"))
    exp.append(("changelog", "changelogs", "runner"))
    ws = rustfmt_workspaces()
    if ws is None:
        notes["rustfmt"] = f"no list of cargo workspaces at {RUSTFMT_WORKSPACES_LIST}, so no workspace can be checked"
    else:
        for m in ws:
            exp.append(("rustfmt", m, "runner"))
    exp.append(("membench", MEMBENCH_UNIT, "runner"))
    exp.append(("bazel-lock", BAZEL_LOCK_UNIT, "runner"))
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


# An `absent: ` entry names a gVisor row (runtime), and its reason cites the runtime's source for the
# absence, a file and line at a named release (`pkg/sentry/vfs/write_count.go:22-26 at
# release-20261116.0`); its sixth field is the whole line the test's run-time probe records, which holds
# `ABSENT: ` (known_rows refuses any other).
ABSENT_LINE = "ABSENT: "
ABSENT_SOURCE = re.compile(r"[\w./-]+\.go:\d+")
ABSENT_RELEASE = re.compile(r"\brelease-\d{8}\.\d+\b")


def known_rows(path):
    """known-failures.txt's entries as lists of fields: five, or six for a `skips: ` or `absent: `
    entry. An `absent: ` entry is refused unless its row is a gVisor row, its reason cites a source
    file and line and a release, its line holds ABSENT_LINE, and its unit is not `*`."""
    rows = []
    if path and os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            if not line.strip() or line.startswith("#"):
                continue
            f = line.rstrip("\n").split("\t")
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


def read_known_skips(path):
    """known-failures.txt's known self-skips: (row, user, unit, test) -> [(the skip line's start as
    a pattern, each `{...}` any text; the reason; the start as written)]."""
    skips = {}
    for f in known_rows(path):
        if len(f) == 6 and f[4].startswith("skips: "):
            skips.setdefault(tuple(f[:4]), []).append((literal_pattern(f[5]), f[4][len("skips: "):], f[5]))
    return skips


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
    """A line as a failure names it: quoted, its first 300 characters."""
    return repr(line if len(line) <= 300 else line[:300] + "…")


def retry_printed_absences(r):
    """The tests of result r that printed an absence line (ABSENT_MARK) in a retry of the unit (record_retry's
    absent_retries), in a case of any kind: like such a line in the first run, it is no pass."""
    return {t for retry in r.get("absent_retries", {}).values() for t in retry.get("printed_absent", [])}


def cover(r):
    """The one rule for cover: (the tests of result r's unit that may cover another user's self-skip of the same test,
    the tests it disqualifies, None) when every attempt of the unit, its first run and each retry (record_retry's
    absent_retries), was read whole: its report or log read, with its suite result and counts (libtest_gap), every case
    it was to run and declares (JUnit), and its absence records readable (`incomplete`, `absent_unread`), and each retry
    record read whole (record_retry's `unread` and `not_whole`, which a fault after the absence reading was saved sets
    too); else (set(), set(), why). A test disqualifies itself where, in any attempt, it failed, skipped itself, or
    printed (in its own output or a retry of nextest's own) or recorded an absence: it covers nothing, also where another
    result read from the same run (gv-lib4's copy of gv-set's unit) holds no such attempt."""
    for f, ts in sorted(r.get("retries", {}).items()):
        for i, t in enumerate(ts, 1):
            why = t.get("unread") or t.get("not_whole")
            if why:
                return set(), set(), f"`{f}` retry {i}: {why}"
    attempts = [("its run", r)] + [(f"the retry {k}", a) for k, a in sorted(r.get("absent_retries", {}).items())]
    for label, a in attempts:
        why = a.get("incomplete") or a.get("absent_unread")
        if why:
            return set(), set(), f"{label}: {why}"
    bad = set(r.get("self_skipped", []))
    for _, a in attempts:
        bad |= (set(a.get("failures", [])) | set(a.get("skip_lines", {})) | set(a.get("printed_absent", []))
                | set(a.get("absent_lines", {})))
    return {n for n, _ in r["tests"] if n not in bad}, bad, None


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


def known_reason(known, row, who, unit, test):
    """The reason the known-failure list gives for a failure: its entry for the unit, else its entry
    for any unit of the row (`*`: a coding-agent shard is the files' sorted index mod 10, so a test
    moves to another shard when a file is added before it). None when the list does not name it."""
    why = known.get((row, who, unit, test))
    return why if why is not None else known.get((row, who, "*", test))


def known_skip(skips, row, who, unit, test, lines):
    """The reason the known-failure list gives for a test that skipped itself: each of its skip lines
    starts as one of the test's `skips: ` entries for this row and user (unit or `*`) says. None when
    a line matches none, no skip line was kept, or a line is a printed absence line (ABSENT_MARK), which
    only an `absent: ` entry reads, whatever an entry's pattern matches."""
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
# built with format! does at run time (omp-iso cow.rs: `{case}: skipped, ...`, case `{place}: ...`).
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
    print!, or write!/writeln! to std::io::stderr() or stdout() (omp-shell's say_not_run)."""
    window = text[max(0, off - 400):off]
    for m in reversed(list(PRINT_CALL.finditer(window))):
        inner = window[m.end():]
        if inner.count("(") >= inner.count(")"):
            return not m.group(0).startswith("write") or "stderr()" in inner or "stdout()" in inner
    return False


def read_not_markers(path):
    """skip-forms-not-markers.txt: [path, start of the printed text with arguments as x, reason]."""
    out = []
    for line in open(path, encoding="utf-8"):
        if line.strip() and not line.startswith("#"):
            f = line.rstrip("\n").split("\t")
            if len(f) != 3:
                sys.exit(f"{path}: not three tab-separated fields: {line!r}")
            out.append(f)
    return out


def skip_forms(tree, exceptions_path, partial_path=None):
    """Every literal under <tree>/crates that says skip, not run, gave up or checked nothing must be
    read by SKIP_MARKER, with its arguments as each of ARG_SAMPLES, or be named in the exceptions file
    (`<path>\\t<start of the literal, arguments as x>\\t<reason>`) as not a skip marker. A literal of
    the partial-skip list must still be printed somewhere. Returns (unread literals, exceptions and
    partial-skip entries that match nothing, the number of .rs files read)."""
    exc = [[e[0], e[1], False] for e in read_not_markers(exceptions_path)]
    partial = [(e[0], e[1]) for e in read_partial_skips(partial_path)]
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


def passing_outputs(results_dir, unreadable):
    """(report, test, output) of each test that passed in a results directory: the passing cases of
    each JUnit report (nextest, bun), with the passing last attempt of each flaky nextest case (the
    case's own output), and the `ok` events of each libtest log (the omp-shell set); and each bun
    log's console output as the test BUN_CONSOLE (what its tests and their files printed, failing
    tests too, less bun's own lines and errors, bun_console, and less the parts the summary reads as
    marks, bun_skip_line). A report that does not parse is added to `unreadable`."""
    for dp, dirs, files in os.walk(results_dir):
        dirs.sort()
        for f in sorted(files):
            p = os.path.join(dp, f)
            if f.endswith(".junit.xml"):
                try:
                    cases = list(junit_cases(p))
                except ET.ParseError:
                    unreadable.append(os.path.relpath(p, results_dir))
                    continue
                for name, kind, _, out, _ in cases:
                    if kind in ("ok", "flaky"):
                        yield p, name, out
            # A bun log's console output (bun_console), which its report does not hold, as the test BUN_CONSOLE, read by
            # bun_skip_line's rule: less each part it reads (the summary reads it as a mark, bun_log_marks), and less each
            # count of 0 skipped (BUN_ZERO_SKIPPED), which it reads as no skip; a bun log that cannot be read or whose
            # report is missing or does not parse (no line of it can then be told from bun's own) is added to `unreadable`.
            elif (report := bun_log_report(f)) is not None:
                text, read = bun_log_text(p), bun_report(os.path.join(dp, report))
                if text is None or read is None:
                    unreadable.append(f"{os.path.relpath(p, results_dir)} (it or its report {report} cannot be read)")
                else:
                    yield p, BUN_CONSOLE, "\n".join(BUN_ZERO_SKIPPED.sub("", part) for _, part in bun_console(text, read)
                                                    if not bun_skip_line(part))
            elif f.endswith(".log"):
                for line in open(p, encoding="utf-8", errors="replace"):
                    ev = libtest_event(line)
                    if ev and ev.get("type") == "test" and ev.get("event") == "ok":
                        yield p, ev.get("name", "?"), ev.get("stdout") or ""


def not_marker_patterns(path):
    """The exceptions file's entries (skip-forms-not-markers.txt) as patterns of a line's start, each
    `x` any text."""
    return [re.compile(r"[ \t]*" + ".*?".join(re.escape(p) for p in e[1].split("x"))) for e in read_not_markers(path)]


def unread_skip_lines(out, pats):
    """Each line of out that SKIP_WORD selects, that SKIP_MARKER does not read and that no pattern of
    the exceptions file (not_marker_patterns) names, stripped and cut to 200 characters."""
    return [line.strip()[:200] for line in out.splitlines()
            if SKIP_WORD.search(line) and not SKIP_MARKER.search(line) and not any(r.match(line) for r in pats)]


def skip_lines(results_dir, exceptions_path):
    """The run-time half of skip-forms: each line of passing_outputs (what a passing test printed, and
    a bun log's console output less its marks) that SKIP_WORD selects must be
    read by SKIP_MARKER or match an entry of the exceptions file (its text from the line's start,
    each `x` any text). Returns ({unread line: [report and test, ...]}, tests read, unreadable reports)."""
    pats = not_marker_patterns(exceptions_path)
    unread, tests, unreadable = {}, 0, []
    for p, name, out in passing_outputs(results_dir, unreadable):
        tests += 1
        for line in unread_skip_lines(out, pats):
            unread.setdefault(line, []).append(f"{os.path.relpath(p, results_dir)} {name}")
    return unread, tests, unreadable


def cmd_skip_lines(results_dir, exceptions_path):
    unread, tests, unreadable = skip_lines(results_dir, exceptions_path)
    fails = [f"a skip line the summary does not read: {line!r}, printed {len(w)} time(s), first by {w[0]}"
             for line, w in sorted(unread.items())]
    if fails:
        status, note = "FAIL", ""
    elif not tests:
        status, note = "UNKNOWN", f"no passing test's output under {results_dir}: nothing was read"
    elif unreadable:
        status, note = "UNKNOWN", f"{len(unreadable)} JUnit report(s) or bun log(s) not read: " + ", ".join(unreadable[:5])
    else:
        status, note = "PASS", f"every skip line of {tests} passing tests is read or named as not a marker"
    return result("skipforms", "runtime", "runner", status, 0, 0, int(status == "PASS"), len(fails), failures=fails, note=note)


def flaky_failed(result_path, known_path):
    """The failed tests of one result that the known-failure list names `flaky: ` for its row,
    user and unit (or `*`): the job runs the whole unit again, at most twice, while one is left. A part
    of a coding-agent shard (ts.sh: `shard N/K part P/Q`) reads its shard's entries."""
    r = json.load(open(result_path, encoding="utf-8"))
    known = read_known(known_path)
    unit = re.sub(r" part [0-9]+/[0-9]+$", "", r["unit"])
    return [f for f in r["failures"]
            if (known_reason(known, r["row"], r["who"], unit, f) or "").startswith("flaky: ")]


# The field libtest-bound.py writes in the `failed` event of each test it had started and that had not reported when
# SIGTERM stopped it from outside (its caller's bound for the whole run, not a bound per test): `"stopped_by": "outer"`
# (.github/sami/libtest-bound.py, main; libtest itself never writes the key), and the exits such a retry ends with (124
# from `timeout`, 143 from libtest-bound). The marker means "unreported when the runner cut the run", not "could not have
# failed": only the marked event is left out, and an unmarked failure of the same test in the same retry (the binary's
# own, or raw output beside the record) stands. The runner's per-test budget and stall events (`"budget"`, `"stall"`) are
# failures and are never left out. A test's captured stdout is never read for it: a test can print anything.
OUTER_STOP_FIELD = ("stopped_by", "outer")
OUTER_STOP_EXITS = ("124", "143")


def retry_reading(r, test, report, exit_code, absent_dir=None):
    """record_retry's reading of one retry of the unit whose result is R: {outcome: TEST's, ran: {each name the retry ran:
    how many cases of it}, note, unread, not_whole, failures: the tests it failed, skipped: the tests the reader lists as
    self-skips, skip_lines: their skip lines, skip_cases: the other tests with a case that checked nothing (one the
    runner skipped, `<skipped/>`, or one that passed with a skip marker the partial-skip list approves), log_marks: the
    skip lines of a bun retry's log (parse_bun's, bun_log_marks), which no reader can tie to one test, absent: the
    retry's absence reading (below)}. The retry is
    read by the unit's own reader, as its first attempt is, its exit code too: parse_libtest; parse_junit with nextest's
    exits; parse_bun on a ts row, with the retry's log beside its report (ts.sh: `<unit>.retryN.xml` and
    `<unit>.retryN.log`), so bun's summary line and counts are checked. A reading that is not whole (UNKNOWN for any
    reason but a test that skipped itself: an exit that is not the runner's, no suite footer, counts that are not the
    records'; or one whose reader marks it `incomplete`: a libtest run libtest-bound stopped, `not_run` in its footer; a
    bun retry whose log is missing or empty, its report read alone) is `fail` for TEST, and `not_whole` and the note say
    why; what it read (each failure and self-skip) is kept all the same. A unit reader that raises (a fault of sc.py's
    own), or a JUnit report whose cases cannot all be decoded (a decoder that raises partway), leaves the cases already
    decoded: they are kept (every failure, a case nextest retried itself too, as parse_junit counts it, whatever its last
    attempt printed; and every case that passed with a skip marker as a self-skip, with its marker lines, since no reader
    is left to tell an approved partial pass from one), and the retry is not read whole, naming the fault. This keeps the
    cases decoded before a fault; it bounds neither memory nor work (ET.parse reads the whole report first, and the unit
    reader reads it again). A retry that left nothing to read (its report missing or empty, or a libtest log missing or
    empty: a file of no bytes is evidence of nothing, as a missing one is; a two-pass retry whose passes did not merge has
    no report), or whose report cannot be opened or does not parse, is `fail` and `unread`, named, and read nothing. Each
    test reads by every case of its name, as the runner wrote them, never by a count: a failed case fails it; a self-skip
    or a case that checked nothing (passed_attempt, the rule of nextest's own retries too) makes it `skip`; else it
    passed. TEST is `fail` where the retry did not read it.
    `absent` is what the summary reads of the retry against itself (record_retry's `absent_retries`; cover,
    absent_reading): its absence records (with the directory of its own a gVisor row's retry runs with, ABSENT_DIR), the
    lines absent_reading and a printed absence line need, and `incomplete`, why it is not whole. A retry that left
    nothing to read, or whose reader raised, has no records that can be tied to a test: on a gVisor row (or with a
    directory named) they read as unread."""
    counted = absent_dir is not None or runtime(r["row"]) == "gvisor"

    def no_records(why):
        return {"tests": [], "failures": [], "skip_lines": {}, "partial_lines": {}, "absent_lines": {},
                "absent_unread": f"{why}, so no absence record ties to a test" if counted else "",
                "printed_absent": [], "incomplete": why}

    def nothing(why):
        return {"outcome": "fail", "ran": {}, "note": why, "unread": why, "not_whole": "", "failures": [], "skipped": [],
                "skip_lines": {}, "skip_cases": [], "ids": {}, "log_marks": [], "absent": no_records(why)}

    kinds = {}  # each name the retry read: [the kind of each of its cases]; a passing case with a skip marker is `skip`
    marks = {}  # each name with a case that passed with a skip marker: {each marker line: None}, in order, each once
    ids = {}  # each name: the identity (`file:line`) of each of its cases that ran, not skipped (junit_cases)
    incomplete = ""  # why the retry's evidence is not whole, where the reader cannot tell (a bun log missing)
    cut = set()  # the tests libtest-bound failed because SIGTERM stopped it from outside (no failure they showed)
    shown = set()  # the tests with a `failed` event the runner did not mark: a failure the test showed

    def decoded(name, kind, out):
        kinds.setdefault(name, []).append(kind)
        if kind == "skip":
            seen = marks.setdefault(name, {})
            for line in (out or "").splitlines():
                if SKIP_MARKER.search(line):
                    seen.setdefault(line.strip(), None)
    if report.endswith(".xml"):
        if not os.path.isfile(report) or os.path.getsize(report) == 0:
            return nothing(f"its report is {'missing' if not os.path.isfile(report) else 'empty'}: {os.path.basename(report)}")
        # Case by case, so a fault partway keeps the cases before it (ET.parse reads the whole file first: a report
        # that does not parse has none).
        cases = []
        try:
            for c in junit_cases(report, ids=ids):
                cases.append(c)
        except ET.ParseError as e:
            return nothing(f"its report does not parse ({e}): {os.path.basename(report)}")
        except OSError as e:
            return nothing(f"its report cannot be opened ({type(e).__name__}: {e}): {os.path.basename(report)}")
        except Exception as e:  # noqa: BLE001 - a decoding fault: the cases before it are kept, the rest is not read
            incomplete = f"its report's cases could not all be decoded, past {len(cases)}: {type(e).__name__}: {str(e)[:200]}"
        def unit_reader():
            nonlocal incomplete
            if r["row"] in BUN_ROWS:
                m = re.fullmatch(r"(.*\.retry[0-9]+)\.xml", report)
                log = m.group(1) + ".log" if m else None
                if log is None or not os.path.isfile(log) or os.path.getsize(log) == 0:
                    # Without bun's log its summary line and counts cannot be checked, but the report's cases still read.
                    incomplete = incomplete or (
                        f"its log is {'missing' if log is None or not os.path.isfile(log) else 'empty'}: "
                        f"{os.path.basename(log) if log else '(no <unit>.retryN.log beside ' + os.path.basename(report) + ')'}")
                    return parse_junit(report, exit_code, 0, r["row"], r["unit"], r["who"], (0,), (1,), absent_dir=absent_dir)
                return parse_bun(report, log, exit_code, 0, r["row"], r["unit"])
            return parse_junit(report, exit_code, 0, r["row"], r["unit"], r["who"], (0,), (100,), absent_dir=absent_dir)
        ran = {}
        for name, kind, _, out, _ in cases:
            if kind != "skipped":
                ran[name] = ran.get(name, 0) + 1
            decoded(name, "skip" if kind == "ok" and passed_attempt(out) == "skip" else kind, out)
        ids = {n: sorted(i for i in v if i is not None) for n, v in ids.items()}
    else:
        try:
            text = open(report, encoding="utf-8", errors="replace").read()
        except OSError:
            text = None
        if not text:
            return nothing(f"its log is {'missing' if text is None else 'empty'}: {os.path.basename(report)}")
        ran = {}
        for line in text.splitlines():
            ev = libtest_event(line)
            # libtest-bound.py's event for a test it had started when SIGTERM stopped it from outside (its field, in a
            # retry that ended so: exit 124 or 143): no failure the test showed. Only this event is left out.
            if (ev and ev.get("type") == "test" and ev.get("event") == "failed"
                    and ev.get(OUTER_STOP_FIELD[0]) == OUTER_STOP_FIELD[1] and str(exit_code) in OUTER_STOP_EXITS):
                cut.add(ev.get("name"))
            elif ev and ev.get("type") == "test" and ev.get("event") == "failed":
                shown.add(ev.get("name"))
            if ev and ev.get("type") == "test" and ev.get("event") in ("ok", "failed"):
                ran[ev.get("name")] = 1
                decoded(ev.get("name"), "failed" if ev["event"] == "failed" else "skip" if passed_attempt(ev.get("stdout")) == "skip"
                        else "ok", ev.get("stdout"))

        # A test with an unmarked failure in the retry failed whatever else the runner wrote of it.
        cut -= shown

        def unit_reader():
            return parse_libtest(report, exit_code, 0, r["row"], r["unit"], r["who"], absent_dir=absent_dir)
    try:
        reading = unit_reader()
        absent = dict({k: reading.get(k) or ([] if k in ("tests", "failures") else {}) for k in
                       ("tests", "failures", "skip_lines", "partial_lines", "absent_lines")},
                      absent_unread=reading.get("absent_unread") or "", printed_absent=reading.get("printed_absent", []),
                      incomplete=incomplete or reading.get("incomplete") or "")
    except Exception as e:  # noqa: BLE001 - a fault of a reader: the cases decoded above are kept, the rest is not read
        why = f"the reader raised {type(e).__name__}: {str(e)[:200]}"
        reading = {"status": "UNKNOWN", "note": why, "failures": [], "self_skipped": sorted(marks),
                   "skip_lines": {n: list(v) for n, v in marks.items()}}
        absent = no_records(why)
    self_skipped = set(reading.get("self_skipped", []))
    failures = (set(reading["failures"]) | {n for n, ks in kinds.items() if "failed" in ks or "flaky" in ks}) - cut
    # A failure takes precedence over a self-skip per case, not per name: a name with a failed case and another case that
    # passed with a skip marker (test.each, or same-named tests) is a failure and a self-skip, each kept with its line.
    skipped = {n for n in self_skipped if n not in failures or "skip" in kinds.get(n, ())}
    skip_cases = {n for n, ks in kinds.items() if "skipped" in ks or "skip" in ks} - failures - skipped
    outcome = ("fail" if test in failures or test not in kinds else "skip" if test in skipped | skip_cases else "pass")
    found = {"ran": ran, "failures": sorted(failures), "skipped": sorted(skipped), "skip_cases": sorted(skip_cases),
             "cut": sorted(cut),
             "unread": "", "skip_lines": {s: v for s, v in reading.get("skip_lines", {}).items() if s in skipped}, "ids": ids,
             "log_marks": reading.get("log_marks", []), "absent": absent}
    unwhole = incomplete or reading.get("incomplete")
    if unwhole or (reading["status"] == "UNKNOWN" and not reading.get("skip_only")):
        why = f"it did not read whole: {unwhole or reading['note']}"
        # Not whole for cover too: a unit with such a retry covers no other user's self-skip.
        absent["incomplete"] = absent["incomplete"] or why
        return found | {"outcome": "fail", "note": why, "not_whole": why}
    return found | {"outcome": outcome, "note": "", "not_whole": ""}


def case_counts(res):
    """How many cases of each name a result ran: {name: count} of its tests, and of each failure it does not list as a
    test. A Bun report names a test.each case and same-named tests of two describe blocks alike, so a retry that ran
    fewer of them ran fewer tests although it ran each name."""
    counts = {}
    for name, _ in res["tests"]:
        counts[name] = counts.get(name, 0) + 1
    for name in set(res["failures"]) - set(counts):
        counts[name] = 1
    return counts


def record_retry(result_path, test, report, shape, scope="whole-unit", absent_dir=None, *, exit_code):
    """Reads one retry (retry_reading) and adds to the result's `retries` for `test`: the outcome, how many of the
    unit's tests the retry ran, `shape` (the script's words for how it ran) and `scope`; its `note`, `unread` (it left
    nothing to read) and `not_whole` (it did not read whole) when it has them; and what the summary needs of the whole
    run: `run`, the physical run of the unit it was (1 for the first retry; each try of a script writes its own REPORT,
    and the script reads it once for each test still left, so a REPORT already read is the same run), `report`, `failed`
    (every test the run failed), `skipped` and `skip_lines` (every test that skipped itself in it, and its skip lines),
    `skip_cases` (each other test with a case that checked nothing), `cases` (how many cases of each name it ran,
    where that is not the first attempt's count: 0 for a test of the unit it did not run, and each name only it ran; a
    retry that left nothing to read records none) and `ids` (each name that failed in the first attempt, an earlier run
    or this one: the `file:line` of each of its cases that ran, as test_runs needs them; a JUnit report only), and
    `log_marks` (a bun retry's: its log, `<unit>.retryN.log` beside its report, is read as its first attempt's is, and
    each of its skip lines, bun_log_marks, is kept, which no reader can tie to this test, so the summary reads each as an
    open self-skip). REPORT is a libtest log or a JUnit report (nextest, bun);
    EXIT_CODE, the exit of the command that wrote it (`sc.py retried --exit`). The outcome is `pass`, `partial`, `skip`
    (it passed after a skip marker, or was skipped, or skipped itself) or `fail` (it failed, did not end, is not in the
    report, or the retry was not read whole: a bun retry's log missing, or not read for skip lines). A retry whose
    reader raised (a fault of sc.py's own) is `fail` and `unread`, naming the exception, and is recorded all the same, so
    the script, which reads this command's output, never takes a crash for a retry with nothing in it. The summary reads
    a unit with a retry `unread` or `not_whole` UNKNOWN whatever a later retry reads, adds each failure and self-skip of
    each run to the unit's (with_retries), and judges a `flaky: ` entry by the last run that read its test (test_runs).
    With scope `whole-unit`, the retry is the unit's command again (the same binary or filter,
    threads and user), and a pass in it that did not run every test the unit ran (each name as many times as the unit
    ran it: case_counts) is `partial`: a test alone or at another size is not the same race. With scope `own-process`,
    the runner gives each test a process of its own (nextest), so its retry alone is that same process again, as in
    nextest's own retries; a pass then counts however many tests ran. Returns the outcome.
    Every retry's absence reading (retry_reading's `absent`; with ABSENT_DIR, the directory of its own a gVisor row's
    retry runs with), with `incomplete` naming each test it was to run and did not (each of the unit's for a whole-unit
    retry, the test for one of its own process), is kept in `absent_retries` under the report's name, which the summary
    reads as it reads the unit's own run (cover, absent_reading)."""
    if scope not in ("whole-unit", "own-process"):
        sys.exit(f"retried: scope {scope!r} is neither whole-unit nor own-process")
    r = json.load(open(result_path, encoding="utf-8"))
    try:
        reading = retry_reading(r, test, report, exit_code, absent_dir)
    except Exception as e:  # noqa: BLE001 - any fault of a reader leaves the retry not read, and recorded
        why = f"the reader raised {type(e).__name__}: {str(e)[:200]}"
        reading = {"outcome": "fail", "ran": {}, "note": why, "unread": why, "not_whole": "", "failures": [], "skipped": [],
                   "skip_lines": {}, "skip_cases": [], "ids": {}, "log_marks": [],
                   "absent": {"tests": [], "failures": [], "skip_lines": {}, "partial_lines": {}, "absent_lines": {},
                              "absent_unread": (f"{why}, so no absence record ties to a test"
                                                if absent_dir is not None or runtime(r["row"]) == "gvisor" else ""),
                              "printed_absent": [], "incomplete": why}}
    outcome, ran = reading["outcome"], reading["ran"]
    unit = case_counts(r)
    of = sum(unit.values())
    n = sum(min(ran.get(name, 0), k) for name, k in unit.items())
    # The unit's tests are its first attempt's. Where that attempt is not whole (a binary the runner stopped), a retry
    # that ran only those reads whole by this test, though the unit may hold more; no script reaches that (each reruns the
    # whole binary or unit: set.sh, gvisor-run.sh, nextest.sh, ts.sh), and such a unit never reads KNOWN (cmd_summary).
    absent = reading["absent"]
    named = set(ran) | set(reading["failures"]) | set(reading["skipped"]) | set(reading["skip_cases"])
    missing = sorted(set(unit) - set(ran)) if scope == "whole-unit" else [] if test in named else [test]
    if missing and not absent["incomplete"]:
        absent["incomplete"] = f"it did not run {len(missing)} test(s) it was to run: " + ", ".join(missing[:10])
    r.setdefault("absent_retries", {})[os.path.basename(report)] = absent
    if outcome == "pass" and n < of and scope == "whole-unit":
        outcome = "partial"
    runs = {t["report"]: t["run"] for ts in r.get("retries", {}).values() for t in ts if "run" in t}
    name = os.path.basename(report)
    retry = {"outcome": outcome, "ran": n, "of": of, "shape": shape, "scope": scope,
             "run": runs.get(name, max(runs.values(), default=0) + 1), "report": name,
             "failed": reading["failures"], "skipped": reading["skipped"]}
    for k in ("note", "unread", "not_whole", "skip_lines", "skip_cases", "log_marks"):
        if reading[k]:
            retry[k] = reading[k]
    failed_so_far = set(r["failures"]) | set(reading["failures"]) | {f for _, t in retry_runs(r) for f in t.get("failed", [])}
    kept_ids = {f: v for f, v in reading["ids"].items() if f in failed_so_far}
    if kept_ids:
        retry["ids"] = kept_ids
    if not reading["unread"]:
        retry["cases"] = {k: ran.get(k, 0) for k in sorted(set(unit) | set(ran)) if ran.get(k, 0) != unit.get(k, 0)}
    r.setdefault("retries", {}).setdefault(test, []).append(retry)
    # The answer the script stops retrying on is the summary's: a pass that does not cover the cases of every failing
    # attempt not yet cleared (test_runs) is `partial` or `unclear`, and the script runs the unit again. The run is
    # matched by its number: the script reads one retry report once for each flaky test, and test_runs tells each run by
    # the first record of it. A fault here (sc.py's own) leaves the retry recorded, `fail`, and its run not read whole: the
    # note goes on every record of that run, as retry_runs and failure_reason read a run by its first record.
    if outcome == "pass":
        try:
            seq = test_runs(r, test)
            if seq and seq[-1][1].get("run") == retry["run"] and seq[-1][0] != "pass":
                outcome = retry["outcome"] = seq[-1][0]
        except Exception as e:  # noqa: BLE001 - recorded, and no pass
            why = f"its coverage could not be read: {type(e).__name__}: {str(e)[:200]}"
            outcome = retry["outcome"] = "fail"
            retry["note"] = why
            for t in (t for ts in r["retries"].values() for t in ts if t.get("run") == retry["run"]):
                t["not_whole"] = t.get("not_whole") or why
            # The absence reading saved above was read before this fault: it is not whole either.
            absent["incomplete"] = absent["incomplete"] or why
    json.dump(r, open(result_path, "w", encoding="utf-8"))
    return outcome


def retry_runs(r):
    """The physical runs of a unit's retries that record_retry read (its records with a `run`), in order: [(run, a record
    of it)]; each record of one run holds the same `failed`, `skipped`, `skip_cases`, `cases`, `ids`, `unread` and
    `not_whole`."""
    runs = {}
    for ts in r.get("retries", {}).values():
        for t in ts:
            if "run" in t:
                runs.setdefault(t["run"], t)
    return sorted(runs.items())


def with_retries(r):
    """R with the failures, self-skips and skip lines of each run of its retries added (retry_runs) to its own, the
    first attempt's first, in order; `retry_new`, the failures only a retry read; and `names_seen`, every test any
    attempt read (a test only a retry ran is in the unit too). The retry ran the whole unit, so a test that failed or
    skipped itself there did so in the unit; every skip line of every attempt is kept, so that a `skips:` entry is read
    against each. The summary reads this, for its verdict, for the other user's passes and for the entries to remove;
    the previous cut's report is read so too."""
    failures, skipped = list(r["failures"]), list(r.get("self_skipped", []))
    lines = {s: list(v) for s, v in (r.get("skip_lines") or {}).items()}
    seen = {n for n, _ in r["tests"]}
    for _, t in retry_runs(r):
        failures += [f for f in t.get("failed", []) if f not in failures]
        skipped += [s for s in t.get("skipped", []) if s not in skipped]
        for s, v in (t.get("skip_lines") or {}).items():
            lines[s] = lines.get(s, []) + [line for line in v if line not in lines.get(s, [])]
        seen |= {n for n, k in (t.get("cases") or {}).items() if k}
    new = failures[len(r["failures"]):]
    return dict(r, failures=failures, failed=r["failed"] + len(new), self_skipped=skipped, skip_lines=lines, retry_new=new,
                names_seen=sorted(seen))


def test_runs(r, f):
    """Test F's runs after the unit's first attempt, in order: [(outcome, the record that tells it)]. First its own
    retries that are no run of the whole unit (nextest's own retries, in the first attempt's process), then each run of
    the unit's retries (retry_runs) that read F: its own record's outcome where the script retried F in that run, else
    what the run read of it, case by case (`fail`; `skip` for a self-skip or a case the runner skipped; `pass`, or
    `partial` where a whole-unit run did not run every test the unit ran or was not read whole). A run that did not run
    F (its `cases` give F 0: another test alone, a narrower run) or that left nothing to read tells nothing of it.
    Each attempt that was read and recorded F failing leaves what a pass must cover: the identity (`file:line`) of each
    case of F it ran, with how many times it ran it (`ids`; the first attempt's from its own JUnit parse; one identity
    `*` where no attempt names any, as libtest's). A run that left nothing to read, or did not read whole and recorded
    no failure of F, adds nothing (its incompleteness still makes the unit UNKNOWN). A record with no identities where
    other attempts give them (a first attempt from before them) proves nothing a pass ran: as a requirement it leaves any
    pass `unclear`, and as a pass it covers nothing. A narrower failure adds to that, never replaces it. A pass
    clears F's failure only where, for each identity of every failing attempt not yet cleared, it ran that identity
    exactly as many times: fewer is `partial`; cases alike on either side (two at one `file:line`, in the failing
    attempt or the pass) leave it `unclear`, and the failure is not judged: no pass can show the failed case was the one
    that passed."""
    first = [x for x in r["failures"] if x not in r.get("retry_new", [])]  # R may be with_retries' merge
    unit = case_counts(dict(r, failures=first))
    own = r.get("retries", {}).get(f, [])
    seq = [(t["outcome"], t) for t in own if "run" not in t]
    mine = {t["run"]: t for t in own if "run" in t}

    named = f in (r.get("ids") or {}) or any(f in (t.get("ids") or {}) for _, t in retry_runs(r))

    def identities(rec, n):
        if f in (rec.get("ids") or {}):
            return Counter(rec["ids"][f])
        return Counter({"?": 1}) if named else Counter({"*": n}) if n else Counter()

    def cover(req, ran):
        # pass, partial or unclear: whether RAN (a pass's identities) covers REQ (a failing attempt's).
        word = "pass"
        for i, k in req.items():
            if i == "?":  # a failing record with no identities: nothing shows which case failed
                word = "unclear"
                continue
            if ran[i] < k:
                return "partial"
            if ran[i] > 1:  # cases alike: on the failing side too, as the pass ran it at least as often
                word = "unclear"
        return word

    needs = [identities(r, unit.get(f, 0))] if f in first else []  # what each failing attempt not yet cleared needs
    for j, t in retry_runs(r):
        n = t.get("cases", {}).get(f, unit.get(f, 0))
        if j in mine:
            o = mine[j]["outcome"]
        elif t.get("unread"):
            continue
        elif f in t.get("failed", []):
            o = "fail"
        elif f in t.get("skipped", []) or f in t.get("skip_cases", []):
            o = "skip"
        elif n == 0:
            continue
        else:
            o = "pass" if t["scope"] == "whole-unit" and t["ran"] >= t["of"] and not t.get("not_whole") else "partial"
        ran = identities(t, n)
        if o == "fail":
            if ran and f in t.get("failed", []):  # a run read, that recorded F failing (an unread one records none)
                needs.append(ran)
        elif o == "pass":
            words = {cover(req, ran) for req in needs}
            o = "partial" if "partial" in words else "unclear" if "unclear" in words else "pass"
            if o == "pass":
                needs = []
        seq.append((o, t))
    return seq


# The summary's comparison with the previous cut ("First seen at this cut"). A failure's words hold
# parts that move when other lines of the tree move (a line number, a column): each (rows, pattern,
# replacement) here takes one out in those rows, so that finding_key names the same finding at two
# cuts, and keeps what tells one finding from another (its file, lint and message; the source line
# where the row prints it, as rustfmt does; a panic's assertion). A row this does not name
# keeps its words whole, so a finding there that only moved reads first seen, never standing. What it
# cannot tell apart: a finding fixed at one place and made again, with the same words, at another
# place of the same file in the same cut reads as one that moved. The clippy and docs rows print no
# source line, so there the same words are a file, a lint (or a link) and a message.
FINDING_MOVES = (
    # A lint place, `path:line[:col]: ...` (cargo clippy, rustdoc, rustfmt): its line and column.
    (("clippy", "docs", "rustfmt"), re.compile(r"^([^\s:]+):\d+(?::\d+)?(?=: )"), r"\1"),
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
    # A CHANGELOG over the tool's ceiling (parse_changelog), its whole path, spaces included: its
    # sizes, which move at every cut.
    (("changelog",), re.compile(r"^(.+ is over the \d+-byte ceiling): .*$"), r"\1"),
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
        # A retry's failures and self-skips are the unit's, as the summary reads them (with_retries).
        m = with_retries(r)
        failures, self_skipped = m["failures"], m["self_skipped"]
        fails = {}
        for f in failures:
            for k, n in finding_keys(r["row"], f).items():
                fails[k] = fails.get(k, 0) + n
        bad = set(failures) | set(self_skipped)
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
    run's plant). READING(r, f): the summary's word for a failure, NEW or KNOWN. On a Rust row one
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
    # read: without it every known failure would read NEW, and no stale entry could be listed.
    if known_path is not None and not os.path.isfile(known_path):
        sys.exit(f"::error::the known-failure list {known_path} is not a file, so no failure could be read as known")
    known = read_known(known_path)
    skips = read_known_skips(known_path)
    absent = read_known_absent(known_path)

    def failure_reason(r, row, f):
        """(the reason, how the summary shows it) for failure f of result r; no reason when the
        failure is NEW. A flaky entry gives its reason only when the last run of the test (test_runs:
        each retry that ran it, the test retried or a sibling of it) passed it in the shape it failed
        in, in the same job: the whole unit again (set.sh, nextest.sh, ts.sh), or, where each test has
        a process of its own (nextest), that process again (record_retry's scope): a retry of a test
        alone from a shared process does not show the race of the full run, and a test that failed in
        the last run it ran is failed. When that last run was not read whole and did not read the test
        failing, or its last pass may be of another case than the one that failed (test_runs' `unclear`),
        the failure is not judged: it reads UNKNOWN here, and its unit UNKNOWN."""
        why = known_reason(known, row, r["who"], r["unit"], f)
        seq = test_runs(r, f)
        outcomes = [o for o, _ in seq]

        def told(t):
            what = "in its own process again" if t["scope"] == "own-process" else "a rerun of the unit"
            return f"{what}: {t['ran']} of {t['of']} tests, {t['shape']}" + (f"; {t['note']}" if t.get("note") else "")

        def first(t):
            return f"; first failure: {t['first_failure']}" if t.get("first_failure") else ""

        if why is None:
            if "pass" in outcomes:
                t = seq[outcomes.index("pass")][1]
                return None, (f"**NEW** (flaky, and not on the known-failure list: it passed on retry "
                              f"{outcomes.index('pass') + 1} of {len(seq)}, {told(t)}{first(t)})")
            return None, "**NEW**"
        if not why.startswith("flaky: "):
            return why, f"KNOWN ({why})"
        last = seq[-1][1] if seq else {}
        if seq and (last.get("unread") or (last.get("not_whole") and f not in last.get("failed", []))):
            return why, f"UNKNOWN ({why}; its last run was not read whole, so it is not judged: {told(last)})"
        if outcomes and outcomes[-1] == "unclear":
            # Which of test_runs' two `unclear` causes: a record of the failure with no case identities, or cases alike.
            first_fail = f in r["failures"] and f not in r.get("retry_new", [])
            recs = ([r] if first_fail else []) + [t for _, t in retry_runs(r) if f in t.get("failed", [])]
            if any(f not in (t.get("ids") or {}) for t in recs):
                cause = "a record of its failure holds no case identities, so no pass can show it ran the case that failed"
            else:
                cause = ("its cases cannot be told apart in the report (one name at one file and line), so its last pass "
                         "may be of a case other than the one that failed")
            return why, f"UNKNOWN ({why}; {cause}, and it is not judged: {told(last)})"
        if outcomes and outcomes[-1] == "pass":
            t = seq[-1][1]
            return why, f"KNOWN ({why}; it passed on retry {len(seq)} of {len(seq)}, {told(t)}{first(t)})"
        if not seq:
            return None, f"**NEW** (listed as `{why}`, but no retry of its unit ran)"
        seen = "; ".join(f"{o} ({told(t)})" for o, t in seq)
        if "pass" in outcomes:
            return None, f"**NEW** (listed as `{why}`, but the last run of it did not pass it: {seen})"
        return None, f"**NEW** (listed as `{why}`, but no retry of its shape passed it: {seen}{first(seq[0][1])})"

    def failure_word(r, row, f):
        """The summary's word for failure f of result r, the same in the details and under "First seen at this cut":
        NEW, UNKNOWN (not judged: failure_reason's `UNKNOWN (...)`) or KNOWN."""
        why, shown = failure_reason(r, row, f)
        return "NEW" if why is None else "UNKNOWN" if shown.startswith("UNKNOWN (") else "KNOWN"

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
    # self-skip only by a gVisor row's pass), as the one rule `cover` says. Results pooled under one runtime, unit and
    # user (gVisor's omp-shell binary is read twice, as gv-set's unit, which its retries go to, and gv-lib4's copy) give
    # none where one of them is not whole, and no test one of them disqualifies.
    passed_as, barred, no_cover = {}, {}, set()
    for r in results:
        key = (runtime(r["row"]), r["unit"], r["who"])
        tests, bad, why = cover(r)
        if why:
            no_cover.add(key)
        passed_as.setdefault(key, set()).update(tests)
        barred.setdefault(key, set()).update(bad)
    for key in passed_as:
        passed_as[key] = set() if key in no_cover else passed_as[key] - barred[key]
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
    first_seen = []
    lines = []
    commit = os.environ.get("SC_COMMIT", "?")
    lines.append(f"## sami checks of `{commit}`")
    lines.append("")
    lines.append("Report only: nothing here gates a release. A row passes when every unit in it was read and passed, "
                 "and reads KNOWN when its only failures are on the known-failure list. A unit is UNKNOWN when its "
                 "runner did not end normally (libtest 0/101, nextest 0/100, bun 0/1 with its summary line, clippy "
                 "0/101), when a passing test printed a skip marker and passed as no other user (even when every "
                 "failure of the unit is known), when a clean clippy crate's planted control was not caught, when "
                 "clippy did not lint a unit of its crate (each one named: a finding it read still fails it), when the "
                 "platform checks gave its platform no verdict, when cargo fmt listed no target root or rustfmt could "
                 "not read a file, when rustfmt's places could not be sorted by its run at the upstream base, when "
                 "its JUnit report holds bytes that are not UTF-8 (each named) and every failure in it, if any, is on "
                 "the known-failure list, or when no job (or more than one) reported it; its "
                 "row is then UNKNOWN too, unless another of its units failed: a failure outranks a unit that could not "
                 "be read. A test whose only skip lines are sub-cases the partial-skip list names for "
                 "it, with that entry's witness line in its output, passes and is listed as partial. A self-skip the "
                 "known-failure list names (`skips: `, for that row and user) reads KNOWN; a test whose absence record "
                 "is exactly the line an `absent: ` entry names for that row, user and unit reads ABSENT (counted apart, "
                 "under \"Absent here\"), and any other reading of such a test, or a record no entry names, fails its "
                 "unit; a failure with a `flaky: ` "
                 "entry reads KNOWN only when the last run of the test in the same job (a retry of its unit) passed it. "
                 "The summary exits 0 when "
                 "every row that ran passed, 1 when it found a fault (a row failed, a known-failure entry is to be "
                 "removed, or the run is planted), and 2 when a row is UNKNOWN and it found no fault: 2 says that "
                 "the run could not look, not that it found something.")
    lines.append("")
    lines.append("| Row | Verdict | Units: pass / known / fail / UNKNOWN | Tests: passed / failed / ignored / skipped themselves | Longest unit |")
    lines.append("|---|---|---|---|---|")
    details = []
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
            unlisted, as_no_other = [], ""
            if r is None:
                r = result(key, e[1], e[2], "UNKNOWN", "-", 0, note="no result: its job reported nothing (it failed before its upload, did not run, or its upload was planted away)")
            elif e in dup:
                r = dict(r, status="UNKNOWN", note="two jobs reported this unit")
            else:
                # A test with `absent: ` entries for this row, user and unit is read by them alone, once the unit was
                # read (its runner ended normally, so its list of tests is whole): a record that is exactly their line
                # reads ABSENT, and any other reading (no record, another line, another skip line, a failure, no such
                # test) fails the unit (absent_reading). A record no entry of this row, user and unit names fails it
                # too: no other user's pass and no other entry reads it. Each retry, in a directory of records of its
                # own (record_retry's absent_retries), is read so for each test it ran. A run whose records could not be
                # read is not judged by them: the unit is UNKNOWN unless it fails, and never KNOWN.
                # A run that is not whole (`incomplete`) is judged by none of them: its list of tests is not the unit's,
                # so a test it did not show proves nothing (not that it left its unit, not that it recorded no absence).
                judged = (r["status"] in ("PASS", "FAIL") or bool(r.get("skip_only"))) and not r.get("incomplete")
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
                for report, retry in sorted(r.get("absent_retries", {}).items()) if judged else ():
                    if retry["absent_unread"]:
                        unread.append(f"the retry {report}: {retry['absent_unread']}")
                        continue
                    ran = {n for n, _ in retry["tests"]} | set(retry["failures"])
                    for test, entries in sorted(here.items()):
                        bad = absent_reading(entries, test, retry)[0] if test in ran else None
                        if bad is not None:
                            absent_bad[f"(the retry {report}: {test})"] = f"{test} (absent: in the retry {report}, {bad})"
                    for test, lines_ in sorted(retry["absent_lines"].items()):
                        if test not in here:
                            absent_bad[f"(the retry {report}: {test})"] = (
                                f"{test} (absent: in the retry {report}, it recorded an absence no `absent:` entry names "
                                f"for this row, user and unit: {quoted_line(lines_[0])})")
                # A retry ran the whole unit: each failure and self-skip of each of its runs is the unit's (with_retries).
                # Each attempt's absence records are read above against that attempt alone.
                first_skipped = set(r.get("self_skipped", []))  # the first attempt's own, for the names below
                r = with_retries(r)
                new = r["retry_new"]
                # A self-skip is covered when the same test passed as the other user on the same runtime, and known when
                # each of its skip lines is a `skips: ` entry of this row and user. A platform row runs as one user on a
                # system of its own, so no other row's pass covers its self-skip.
                others = [] if key in PLATFORMS else [w for w in (GV_WHO if runtime(key) == "gvisor" else SET_WHO) if w != r["who"]]
                as_no_other = " and passed as no other user" if others else ""
                open_ = [s for s in r.get("self_skipped", []) if not any(s in passed_as.get((runtime(key), r["unit"], w), ()) for w in others)]
                listed = {}
                for s in open_:
                    why = known_skip(skips, key, r["who"], r["unit"], s, r.get("skip_lines", {}).get(s))
                    if why is not None:
                        listed[s] = why
                # A test an `absent: ` entry rules, or that recorded an absence no entry names, is read above. A printed
                # absence line (nothing recorded it: a host row, or SC_ABSENT_DIR did not reach the test) is never
                # covered by the other user's pass: only an `absent: ` entry reads an absence, and none names a host row.
                # A self-skip only a retry had (with_retries merged it) whose line is an absence line is named as the one
                # below: it was in a retry.
                names = [s for s in r.get("self_skipped", []) if s not in listed and s not in here and s not in absent_bad
                         and (s in open_ or any(ABSENT_MARK in line for line in r.get("skip_lines", {}).get(s, [])))]
                in_retry = retry_printed_absences(r) - first_skipped
                unlisted = [f"{s} (an absence line in a retry)" if s in in_retry else s for s in names]
                # A test that printed an absence line in a retry of the unit (no entry rules it) is open too, whatever its
                # first run read; its name says it was in a retry.
                unlisted += sorted(f"{s} (an absence line in a retry)"
                                   for s in retry_printed_absences(r) - set(names) - set(here) - set(absent_bad))
                # A skip line of bun's log (parse_bun's log_marks, and a whole-unit retry's, record_retry's) is a
                # self-skip no reader can tie to one test: no other user's pass and no `skips: ` entry covers it, so it
                # stays open, and its unit UNKNOWN.
                unlisted += [f"(a line of bun's log) {m}" for m in bun_unit_marks(r)]
                r = dict(r, known_skips=listed, absent=gone, absent_ruled=sorted(set(here) | set(absent_bad)),
                         absent_records_unread=unread)
                said_absent = f"; {len(gone)} test(s) recorded the absence their `absent:` entry names" if gone else ""
                if new:
                    # One a retry failed that no entry names fails the unit, and reads NEW. A first attempt that did not read
                    # whole stays UNKNOWN, its note kept: a failure an entry names says nothing of what that attempt hid.
                    said = f"a retry of the unit failed {len(new)} test(s) its first attempt did not: " + ", ".join(new[:12])
                    hidden = r["status"] == "UNKNOWN" and not r.get("skip_only")
                    if not hidden or any(failure_reason(r, key, f)[0] is None for f in new):
                        r["status"] = "FAIL"
                    r["note"] = f"{r['note']}; {said}" if r.get("note") else said
                # A failure of the first attempt that a retry recorded again, read, and that no entry clears, is confirmed:
                # it decides, FAIL, even where the first attempt did not read whole (its note stays).
                confirmed = [f for f in r["failures"] if f not in new and failure_reason(r, key, f)[0] is None
                             and any(f in t.get("failed", []) for _, t in retry_runs(r) if not t.get("unread"))]
                if confirmed and r["status"] == "UNKNOWN":
                    said = f"a retry of the unit failed again {len(confirmed)} test(s): " + ", ".join(confirmed[:12])
                    r["status"] = "FAIL"
                    r["note"] = f"{r['note']}; {said}" if r.get("note") else said
                if absent_bad:
                    # A test that failed is counted once: its failure stays, and its absence reading is named beside it. A
                    # retry's reading is keyed `(the retry <report>: <test>)`; its test is counted once too.
                    bad_tests = {k[k.index(": ") + 2:-1] if k.startswith("(the retry ") else k for k in absent_bad}
                    r.update(status="FAIL", failures=r["failures"] + list(absent_bad.values()),
                             failed=r["failed"] + len(bad_tests - set(r["failures"])),
                             note=f"{len(absent_bad)} absence reading(s) did not read ABSENT as an `absent:` entry of this "
                                  "row, user and unit says")
                elif unread and r["status"] != "FAIL":
                    r.update(status="UNKNOWN", note="the absence records cannot be read: " + "; ".join(unread))
                elif r.get("skip_only") and r["status"] == "UNKNOWN":
                    if unlisted:
                        r["note"] = f"{len(unlisted)} test(s) skipped themselves here{as_no_other}: " + ", ".join(unlisted[:12])
                    elif listed:
                        r.update(status="KNOWN", note=f"{len(listed)} test(s) skipped themselves as the known-failure list says" + said_absent)
                    elif gone and len(gone) == len(r["self_skipped"]):
                        r.update(status="PASS", note=said_absent[2:])
                    else:
                        r.update(status="PASS", note=f"{len(r['self_skipped']) - len(gone)} test(s) skipped themselves as {r['who']} "
                                                     f"and passed as {', '.join(others)}" + said_absent)
            # Known failures make a unit KNOWN only when nothing else is open: a test that skipped
            # itself here, passed as no other user and is not a known skip makes it UNKNOWN, and so
            # does a JUnit report read with bytes that are not UTF-8 (parse_junit's damaged): a case
            # its damage hid may have failed; and so does a case bun skipped in a row whose every case must
            # run (NO_SKIP_ROWS); and so does a platform test that passed with no output kept, or that
            # printed a skip line in a form the summary does not read, where a skip could not be seen.
            if r["status"] == "FAIL" and r["failures"] and all(failure_reason(r, key, f)[0] for f in r["failures"]):
                if unlisted:
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {len(unlisted)} test(s) skipped themselves here"
                                                       f"{as_no_other}: " + ", ".join(unlisted[:12]))
                elif r.get("not_linted"):
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {len(r['not_linted'])} unit(s) of the crate "
                                                       "were not linted, each named below")
                elif r.get("damaged"):
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {r['note']}; a case its damage hid "
                                                       "may have failed")
                elif key in NO_SKIP_ROWS and r["ignored"]:
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {r['note']}")
                elif any(t.get("unread") or t.get("not_whole") for ts in r.get("retries", {}).values() for t in ts):
                    # A retry that left nothing to read, or did not read whole, hides what it ran (as its first attempt
                    # would read UNKNOWN), so no later retry makes the unit KNOWN.
                    gone = [f"`{f}` retry {i}: {t.get('unread') or t['not_whole']}" for f, ts in r["retries"].items()
                            for i, t in enumerate(ts, 1) if t.get("unread") or t.get("not_whole")]
                    r = dict(r, status="UNKNOWN", note="every failure is known, but a retry of the unit was not read, or not "
                                                       "read whole, so what it ran is not known: " + "; ".join(gone)[:600])
                elif unjudged := [f for f in r["failures"] if failure_reason(r, key, f)[1].startswith("UNKNOWN (")]:
                    # A failure whose last pass may be of another case than the one that failed is not judged.
                    r = dict(r, status="UNKNOWN", note="every failure is known or not judged, but these are not judged (each "
                                                       "named below): " + ", ".join(unjudged[:12]))
                elif r.get("unread_output"):
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {len(r['unread_output'])} test(s) passed with no "
                                                       "output kept in the platform checks' passes.json, so a skip marker it printed "
                                                       "cannot be read: " + ", ".join(r["unread_output"][:12]))
                elif r.get("unread_skip_lines"):
                    r = dict(r, status="UNKNOWN", note=f"every failure is known, but {len(r['unread_skip_lines'])} skip line(s) of "
                                                       "passing tests are not read (each must be read by SKIP_MARKER or named in "
                                                       "skip-forms-not-markers.txt): " + "; ".join(r["unread_skip_lines"][:6]))
                else:
                    r = dict(r, status="KNOWN")
            # Absence records that could not be read leave a unit whose failures are all known UNKNOWN, never KNOWN.
            if r["status"] == "KNOWN" and r.get("absent_records_unread"):
                r = dict(r, status="UNKNOWN", note="every failure is known, but the absence records cannot be read: "
                                                   + "; ".join(r["absent_records_unread"]))
            # A run that is not whole (`incomplete`: a runner that stopped the binary, a report short of what it declares)
            # whose failures are all known stays FAIL, not KNOWN, also where a whole retry passed: this reader judges a
            # retry only for the tests the first attempt named (its own new failures and its absence records are not
            # read against an attempt that is not whole), so the tests the first attempt did not run were checked
            # nowhere it reads. Only KNOWN turns: an UNKNOWN (an outer stop, a skip still open) stays UNKNOWN, and PASS
            # has no failure.
            if r["status"] == "KNOWN" and r.get("incomplete"):
                r = dict(r, status="FAIL", note=f"every failure is known, but the run was not read whole: {r['incomplete']}")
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
        # This row's failures that the previous cut's report does not hold (row_first_seen); on a
        # planted run, a unit entry of the planted row names the plant among its failures.
        planted_here = os.environ.get("SC_PLANT", "") == key and key in PLANTS
        seen_here = [] if prev_index is None else row_first_seen(
            key, rs, prev_index, lambda r, f: failure_word(r, key, f),
            keep=(lambda f: PLANTS[key][2] in f) if planted_here else None)
        first_seen += seen_here
        seen_said = {(e["unit"], e["who"], e["finding"]): e["previous"] for e in seen_here if e["kind"] == "failure"}
        for r in rs:
            if r["status"] == "UNKNOWN":
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): UNKNOWN: {r['note']}")
            elif r.get("damaged"):
                # A damaged report that reads FAIL (parse_junit): its note names each byte read as U+FFFD.
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): {r['status']}: {r['note']}")
            for f in r["failures"]:
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): FAILED `{f}`: {failure_reason(r, key, f)[1]}"
                               + (f"; **first seen at this cut** ({seen_said[(r['unit'], r['who'], f)]})"
                                  if (r["unit"], r["who"], f) in seen_said else ""))
            for m in bun_unit_marks(r):
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): SKIPPED ITSELF (a line of bun's log, which no reader "
                               f"can tie to one test) {m}")
            for f in r.get("baseline_fell", []):
                details.append(f"- **{title}** `{r['unit']}`: fewer here than in the clippy baseline (a change of the baseline, not a failure): {f}")
            not_linted = {}
            for u, why in r.get("not_linted", []):
                not_linted.setdefault(why, []).append(u)
            for why, us in not_linted.items():
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): UNKNOWN: {len(us)} unit(s) not linted, so their findings "
                               f"are not known: {why}: " + ", ".join(f"`{u}`" for u in us))
            for f in r.get("upstream_places", []):
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): KNOWN `{f}`: upstream's own: the same run fails at "
                               f"the upstream base `{r.get('upstream_base', '')[:12]}` on lines the fork left as they are")
            for f in r.get("unsorted_places", []):
                details.append(f"- **{title}** `{r['unit']}` ({r['who']}): UNSORTED `{f}`")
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
        rust_read[job] = ([r["unit"] for r in rs if r["status"] in ("PASS", "FAIL")],
                          [(r["unit"], r["note"]) for r in rs if r["status"] == "UNKNOWN"])
        if verdict != "PASS":
            details.append(f"- **{title}**: {verdict}: the job's conclusion is [{conclusion or 'none'}]; "
                           "its failing tests are in that job's annotations and log")
        seen_here = [] if prev_index is None else row_first_seen(
            job, rs, prev_index, lambda r, f: failure_word(r, job, f))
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
        for e in first_seen[:200]:
            name = row_title[e["row"]]
            if e["kind"] == "failure":
                said = ("**NEW**" if e["reading"] == "NEW" else "UNKNOWN (not judged; it is named below)" if e["reading"] == "UNKNOWN"
                        else "KNOWN (on the known-failure list)")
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
    # listed when its test ran without skipping itself, or printed no skip line that starts so.
    # An entry is listed only where every attempt that could show its test failing was read whole: a unit with a retry
    # that left nothing to read, or that did not read whole, cannot show that the test never failed or skipped itself.
    def entry_results(row, who, unit):
        def read(r):
            return None if r is None or any(t.get("unread") or t.get("not_whole")
                                            for ts in r.get("retries", {}).values() for t in ts) else with_retries(r)
        if unit == "*":
            return [read(got.get(e)) for e in exp if e[0] == row and e[2] == who], "its row"
        return [read(got.get((row, unit, who)))], "its unit"

    stale = []
    for (row, who, unit, test), why in sorted(known.items()):
        rs, where = entry_results(row, who, unit)
        if not rs or any(r is None or r["status"] == "UNKNOWN" or test in r["failures"] for r in rs):
            continue
        names = {n for r in rs for n in r.get("names_seen", [n for n, _ in r["tests"]])}
        if test in names and why.startswith("flaky: "):
            continue
        # A run that is not whole (`incomplete`) did not show every test of its unit: a test it did not show did not
        # leave its unit.
        if test not in names and any(r.get("incomplete") for r in rs):
            continue
        stale.append(f"- `{unit}` ({who}) `{test}`: " + ("passed" if test in names else f"no longer in {where}")
                     + f" (listed for: {why})")
    for (row, who, unit, test), entries in sorted(skips.items()):
        rs, where = entry_results(row, who, unit)
        if not rs or any(r is None or (r["status"] == "UNKNOWN" and not r.get("skip_only")) or test in r["failures"]
                         for r in rs):
            continue
        names = {n for r in rs for n in r.get("names_seen", [n for n, _ in r["tests"]])}
        printed = [line for r in rs for line in r.get("skip_lines", {}).get(test, [])]
        for pattern, why, start in entries:
            if test not in names and any(r.get("incomplete") for r in rs):
                continue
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
    # sami-checks.yml gives as sc-report's verdict.json, and whose commit, verdict, subset and rows it
    # gives as a notice and the summary job's output `verdict` (verdict_notice).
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
        said = (f"it found no fault, but these rows could not be read and read UNKNOWN: {named('UNKNOWN')}. This run did "
                "not look at everything it was to check; each reason is in the list below. 2 is not the failure code.")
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


# The summary job's verdict notice (sami-checks.yml's Summary step) holds only these fields of
# verdict.json, whose size does not grow with the failures a run finds: `rows` grows with the row
# count alone. The runner keeps the first NOTICE_LIMIT characters of an annotation message
# (actions/runner src/Runner.Worker/ExecutionContext.cs:143 and 810-812 at 55f52e57), and a cut
# notice does not parse, so the whole verdict, first seen at this cut and all, stays in sc-report's
# verdict.json and summary.md (and the step summary, up to STEP_SUMMARY_LIMIT); the job's output
# `verdict` carries the notice's fields.
NOTICE_KEYS = ("commit", "verdict", "subset", "rows")
NOTICE_LIMIT = 4096


def verdict_notice(record):
    """The verdict notice of a verdict.json RECORD: its NOTICE_KEYS, as one JSON line."""
    return json.dumps({k: record.get(k) for k in NOTICE_KEYS}, separators=(",", ":"))


# The runner attaches no step summary over 1 MiB (actions/runner src/Runner.Worker/FileCommandManager.cs
# 229-258 at 55f52e57); the Summary step's is kept under that.
STEP_SUMMARY_LIMIT = (1 << 20) - 4096


def step_summary_text(md_text, record, limit=STEP_SUMMARY_LIMIT):
    """The step summary for summary.md's MD_TEXT, whose verdict is RECORD: all of it when it fits in LIMIT
    bytes; else its lines from the top, its verdict line as the notice's fields (verdict_notice), as
    many as fit with a last line that says the whole of it is in sc-report."""
    size = len(md_text.encode())
    if size <= limit:
        return md_text
    note = (f"(summary.md is {size:,} bytes, past the {limit:,} bytes of a step summary GitHub attaches: this is its "
            "top, its verdict line holding the notice's fields; the whole of it is in sc-report's summary.md and verdict.json.)")
    kept, used = [], len(note.encode()) + 2
    for ln in md_text.split("\n"):
        if ln.startswith("sami-checks verdict: `") and record:
            ln = f"sami-checks verdict: `{verdict_notice(record)}`"
        used += len(ln.encode()) + 1
        if used > limit:
            break
        kept.append(ln)
    return "\n".join(kept) + "\n\n" + note + "\n"


# The summary's contract: it exits 0 with a verdict file that reads PASS, 1 with FAIL, 2 with UNKNOWN,
# or 2 with no verdict file (it stopped before its verdict).
SUMMARY_KEPT = {(0, "PASS"), (1, "FAIL"), (2, "UNKNOWN"), (2, None)}
VERDICT_LINE = "sami-checks verdict: `"


def md_verdict(lines):
    """(the record of summary.md's first verdict line: None when it has none, "unparsed" when that line
    is no whole JSON object; its first exit line, or None) of summary.md's LINES."""
    record, exit_line = None, None
    for ln in lines:
        if record is None and ln.startswith(VERDICT_LINE):
            try:
                record = json.loads(ln[len(VERDICT_LINE):-1]) if ln.endswith("`") else "unparsed"
            except ValueError:
                record = "unparsed"
            if not isinstance(record, dict):
                record = "unparsed"
        if exit_line is None and ln.startswith("**Exit "):
            exit_line = ln
    return record, exit_line


def write_text(path, text):
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def read_text(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read()


class Unpublished(Exception):
    """A report the Summary step could not stage, check or publish; its message says which and why."""


class Publication:
    """sami-checks.yml's Summary step after `sc.py summary` (cmd_publish). It decides the verdict the
    step stands by, exports sc-report's results.json (not read back: a failed export is a reason), and
    stages every report that carries the verdict (sc-report's verdict.json and summary.md, and under
    SC/stage the notice, the job's output and the step summary's text), reading each back and checking
    they agree; a report it cannot stage or check makes it stage the reason alone (fallback, which
    writes its two staged files without reading them back: a write completes or raises, and a raise
    leaves no marker). It writes nothing GitHub reads: the step's shell publishes the staged reports
    once it has checked this command's exit. On a clean pass or fail it writes nothing to its own
    standard output; on a fault, error() writes an annotation there, and when that write fails the
    command ends 1, with no marker, so the step's shell publishes the reason alone."""

    def __init__(self, code, sc_dir):
        self.code = code
        self.rc = int(code) if code.isdigit() else None
        self.report = os.path.join(sc_dir, "report")
        self.results = os.path.join(sc_dir, "results")
        self.stage = os.path.join(sc_dir, "stage")
        self.verdict_path = os.path.join(self.report, "verdict.json")
        self.summary_md = os.path.join(self.report, "summary.md")
        self.staged = {"notice": os.path.join(self.stage, "notice.json"), "output": os.path.join(self.stage, "job-output.txt"),
                       "step summary": os.path.join(self.stage, "step-summary.md"),
                       "digest": os.path.join(self.stage, "notice.sha256")}
        self.file_record = None  # the verdict file as the summary left it (a dict), or None
        self.lines = []  # summary.md as the summary left it
        self.confirmed = False  # the summary found a fault

    def error(self, msg, unknown):
        print(f"::error title=sami-checks summary::{'UNKNOWN: ' if unknown else ''}{msg}", flush=True)

    def remove(self, path):
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        except OSError as e:
            self.error(f"{path} could not be removed ({e}); the step that withholds a stale report reads it", unknown=True)

    def run(self):
        """The step's exit once every report is staged and checked (stage_reports); Unpublished otherwise."""
        # A verdict file that reads FAIL is decided before any other read, so no later fault of this
        # command can make it UNKNOWN.
        self.file_record, read = read_verdict_file(self.verdict_path)
        self.confirmed = read == "FAIL"
        try:
            self.lines = read_text(self.summary_md).split("\n")
        except FileNotFoundError:
            pass
        except OSError as e:
            self.error(f"summary.md could not be read ({e})", unknown=False)
        md_record, md_exit = md_verdict(self.lines)
        reasons = []
        # sc-report's results.json, which the next cut compares with.
        try:
            with open(os.path.join(self.report, "results.json"), "w", encoding="utf-8") as f:
                json.dump(load_results(self.results), f)
        except Exception as e:  # noqa: BLE001 (any fault of the export: the reports say so)
            reasons.append(f"the units' results could not be written to sc-report's results.json ({type(e).__name__}: {e})")
        # The verdict the step stands by (found_fault, which the shell's recovery shares): the fault
        # the summary found stands, whatever else went wrong, as a fault outranks what could not be read.
        self.confirmed = found_fault(self.rc, read, md_exit)
        if (self.rc, read) in SUMMARY_KEPT:
            final = read
        elif self.confirmed:
            final = "FAIL"
            self.error(f"the summary ended with exit {self.code} and a verdict file that reads {read or 'nothing'}, but it "
                       "found a fault: the fault it found stands, so the summary exits 1", unknown=False)
        else:
            final = "UNKNOWN"
            reasons.insert(0, f"the summary ended with exit {self.code} and a verdict file that reads {read or 'nothing'}, "
                              "outside its contract (0 and PASS, 1 and FAIL, 2 and UNKNOWN or no verdict file)")
        for why in reasons:
            self.error(why, unknown=final != "FAIL")
        if final is None:
            raise Unpublished("the summary wrote no verdict")
        if self.file_record is None:
            raise Unpublished("the summary wrote no verdict file that could be read")
        # summary.md must read as the verdict file the summary wrote, else it was cut short or left stale.
        fv = self.file_record.get("verdict")
        if not (md_record == self.file_record and fv in SUMMARY_EXIT and md_exit
                and md_exit.startswith(f"**Exit {SUMMARY_EXIT[fv]} ({fv})**")):
            why = "summary.md does not read as the summary's verdict file (it was cut short, or left as it was before that file changed)"
            if final == "FAIL":
                self.error(f"{why}; the fault it found stands", unknown=False)
            else:
                self.error(why, unknown=True)
                reasons.append(why)
        if reasons and final == "PASS":
            final = "UNKNOWN"
        record = dict(self.file_record, verdict=final)
        self.stage_reports(record, reasons)
        return SUMMARY_EXIT[final]

    def exit_line(self, record, reasons):
        """summary.md's exit line for RECORD, the verdict the step stands by, and why it differs."""
        final = record["verdict"]
        if final == "FAIL":
            rows = ", ".join(f"`{k}`" for k, v in (record.get("rows") or {}).items() if v == "FAIL") or "none named"
            return f"**Exit 1 (FAIL)**: it found a fault: these rows read FAIL: {rows}."
        why = "; ".join(reasons) or "summary.md did not read as the verdict"
        if self.file_record.get("verdict") == "PASS":
            return f"**Exit 2 (UNKNOWN)**: every row that ran passed, but {why}, so no reader can see this pass. 2 is not the failure code."
        return f"**Exit 2 (UNKNOWN)**: {why}, so this run gives no verdict to stand by. 2 is not the failure code."

    def stage_reports(self, record, reasons):
        """Write every report for RECORD, read each back, and check they agree; Unpublished otherwise."""
        final = record["verdict"]
        want_exit = f"**Exit {SUMMARY_EXIT[final]} ({final})**"
        line = json.dumps(record, separators=(",", ":"))
        lines = list(self.lines)
        md_record, md_exit = md_verdict(lines)
        if md_record != record:
            at = next((i for i, ln in enumerate(lines) if ln.startswith(VERDICT_LINE)), None)
            if at is None:
                lines[0:0] = [f"{VERDICT_LINE}{line}`", ""]
            else:
                lines[at] = f"{VERDICT_LINE}{line}`"
        if not (md_exit and md_exit.startswith(want_exit)):
            said = self.exit_line(record, reasons)
            at = next((i for i, ln in enumerate(lines) if ln.startswith("**Exit ")), None)
            if at is None:
                vl = next(i for i, ln in enumerate(lines) if ln.startswith(VERDICT_LINE))
                lines[vl + 1:vl + 1] = ["", said]
            else:
                lines[at] = said
        try:
            if lines != self.lines:
                write_text(self.summary_md, "\n".join(lines))
            if record != self.file_record:
                write_text(self.verdict_path, line + "\n")
        except OSError as e:
            raise Unpublished(f"sc-report could not be made to read {final} ({e})") from None
        notice = verdict_notice(record)
        if len(notice) > NOTICE_LIMIT:
            raise Unpublished(f"the verdict notice is {len(notice):,} characters, over the {NOTICE_LIMIT:,} characters "
                              "of a notice the runner keeps")
        staged = self.staged
        # GitHub's destinations are bounded: the job's output carries the notice's fields, and the step
        # summary is summary.md cut at STEP_SUMMARY_LIMIT bytes (step_summary_text). The notice's sha256
        # is staged beside it, so the step's shell writes only the notice checked here.
        digest = hashlib.sha256((notice + "\n").encode()).hexdigest()
        try:
            os.makedirs(self.stage, exist_ok=True)
            write_text(staged["notice"], notice + "\n")
            write_text(staged["digest"], digest + "\n")
            write_text(staged["output"], f"verdict={notice}\n")
            write_text(staged["step summary"], step_summary_text(read_text(self.summary_md), record))
            got = {"verdict": read_text(self.verdict_path), "md": read_text(self.summary_md),
                   "notice": read_text(staged["notice"]), "digest": read_text(staged["digest"]),
                   "output": read_text(staged["output"]), "step summary": read_text(staged["step summary"])}
        except OSError as e:
            raise Unpublished(f"the staged reports could not be written or read back ({e})") from None
        try:
            verdict_ok = json.loads(got["verdict"]) == record
        except ValueError:
            verdict_ok = False
        md_record, md_exit = md_verdict(got["md"].split("\n"))
        ss_record, ss_exit = md_verdict(got["step summary"].split("\n"))
        apart = [name for name, ok in (("verdict.json", verdict_ok),
                                       ("summary.md", md_record == record and bool(md_exit) and md_exit.startswith(want_exit)),
                                       ("the notice", got["notice"] == notice + "\n" and got["digest"] == digest + "\n"),
                                       ("the job's output", got["output"] == f"verdict={notice}\n"),
                                       ("the step summary", isinstance(ss_record, dict) and ss_record.get("verdict") == final
                                        and bool(ss_exit) and ss_exit.startswith(want_exit)
                                        and len(got["step summary"].encode()) <= STEP_SUMMARY_LIMIT)) if not ok]
        if apart:
            raise Unpublished(f"the staged reports do not agree on {final}: {', '.join(apart)} read otherwise")

    def fallback(self, reason):
        """Stage REASON alone: FAIL when the summary found a fault (its verdict file is kept), else
        UNKNOWN (the verdict file made UNKNOWN, or removed); summary.md and the staged step summary are
        the reason and that verdict line (and, for FAIL, the summary's body), the staged job output is
        empty, and no notice is staged. Returns the step's exit; a staged report it cannot write raises,
        so that the command ends with no marker and the step's shell publishes the reason itself."""
        line_rec = None
        body = []
        if self.confirmed:
            md_record = md_verdict(self.lines)[0]
            line_rec = self.file_record or (md_record if isinstance(md_record, dict) and md_record.get("verdict") == "FAIL" else None)
            # The summary's body (its failures) stays under the reason; its own verdict and exit lines go.
            body = [ln for ln in self.lines if not ln.startswith((VERDICT_LINE, "**Exit "))]
            rows = ", ".join(f"`{k}`" for k, v in ((line_rec or {}).get("rows") or {}).items() if v == "FAIL") or "none named"
            said = (f"**Exit 1 (FAIL)**: it found a fault: these rows read FAIL: {rows}. But {reason}, so no other report "
                    "of this run is published; the fault it found stands.")
            self.error(f"{reason}, so this run publishes that alone; the fault it found stands, so the summary exits 1", unknown=False)
        else:
            if self.file_record:
                line_rec = dict(self.file_record, verdict="UNKNOWN")
                try:
                    write_text(self.verdict_path, json.dumps(line_rec, separators=(",", ":")) + "\n")
                except OSError:
                    self.remove(self.verdict_path)
            else:
                self.remove(self.verdict_path)
            said = (f"**Exit 2 (UNKNOWN)**: every row that ran passed, but {reason}, so no reader can see this pass. 2 is not "
                    "the failure code." if (self.file_record or {}).get("verdict") == "PASS" else
                    f"**Exit 2 (UNKNOWN)**: {reason}, so this run gives no verdict. 2 is not the failure code.")
            self.error(f"{reason}, so this run publishes that alone and the summary exits 2", unknown=True)
        text = said + "\n" + (f"\n{VERDICT_LINE}{json.dumps(line_rec, separators=(',', ':'))}`\n" if line_rec else "")
        text += ("\n" + "\n".join(body)) if any(body) else ""
        try:
            write_text(self.summary_md, text)
        except OSError:
            self.remove(self.summary_md)
        os.makedirs(self.stage, exist_ok=True)
        try:
            os.remove(self.staged["notice"])
        except FileNotFoundError:
            pass
        # "none": no notice was staged, so the step's shell can tell this from a notice removed later.
        write_text(self.staged["digest"], "none\n")
        write_text(self.staged["step summary"], step_summary_text(text, line_rec))
        write_text(self.staged["output"], "")
        return 1 if self.confirmed else 2


# The exit sc.py publish gives once it has staged every report (or the reason alone): PUBLISHED + the
# step's exit. An unhandled exception (1) or a signal cannot give one, so the step's shell, which also
# reads it from SC/stage/published, never mistakes a crash for a publication.
PUBLISHED = 10


def cmd_publish(code, sc_dir):
    """`sc.py publish CODE SC`: the Summary step's staging of `sc.py summary`'s reports under SC
    (CODE: its exit), as Publication says. Writes PUBLISHED plus the step's exit to SC/stage/published
    once every report is staged (or the reason alone), and exits with it. The step's shell publishes
    the staged step summary, job output and notice only when that file and this exit agree; with no
    such file, or a file whose exit differs from the command's, it publishes the reason alone itself."""
    p = Publication(code, sc_dir)
    try:
        rc = p.run()
    except Unpublished as e:
        rc = p.fallback(str(e))
    except Exception as e:  # noqa: BLE001 (a fault of its own: the reason alone, still from one place)
        import traceback
        traceback.print_exc()
        rc = p.fallback(f"sc.py publish failed ({type(e).__name__}: {e})")
    os.makedirs(p.stage, exist_ok=True)
    write_text(os.path.join(p.stage, "published"), f"{PUBLISHED + rc}\n")
    sys.exit(PUBLISHED + rc)


# Bytes of a verdict file read; a larger one reads as unreadable (the largest real one, run 50160192207's,
# is 534,016 bytes). A known limit: publish and verdict-of share this read, so a FAIL verdict file over it
# no longer settles the verdict, and a summary that also ended outside its contract then reads UNKNOWN.
VERDICT_READ_LIMIT = 64 << 20


def read_verdict_file(path):
    """(the verdict file's record, or None; its verdict, "unreadable", or None when there is no file).
    At most VERDICT_READ_LIMIT bytes are read."""
    try:
        with open(path, "rb") as f:
            data = f.read(VERDICT_READ_LIMIT + 1)
    except FileNotFoundError:
        return None, None
    except OSError:
        return None, "unreadable"
    try:
        record = json.loads(data.decode("utf-8")) if len(data) <= VERDICT_READ_LIMIT else None
    except ValueError:  # UnicodeDecodeError is one
        record = None
    return (record, record.get("verdict")) if isinstance(record, dict) else (None, "unreadable")


def found_fault(rc, read, md_exit):
    """Whether a summary that exited RC found a fault: its verdict file reads FAIL (READ, written only
    once the whole verdict is reached), or it exited 1 with no verdict file it could write and its
    summary.md's exit line (MD_EXIT) says Exit 1 (FAIL) (a crash of Python, also exit 1, prints none)."""
    return read == "FAIL" or (rc == 1 and read in (None, "unreadable") and bool(md_exit)
                              and md_exit.startswith("**Exit 1 (FAIL)**"))


# summary.md's exit line comes after its verdict line, which holds the whole verdict and can be long;
# md_exit_line looks this far into the file for it, in decoded characters (up to 4 bytes each in UTF-8),
# holding one piece of at most 65,536 characters of a line at a time.
MD_SCAN_LIMIT = 1 << 30


def md_exit_line(path):
    """The start (up to 65,536 characters) of summary.md's first exit line within MD_SCAN_LIMIT characters, or None."""
    seen, at_line_start = 0, True
    with open(path, encoding="utf-8", errors="replace") as f:
        while seen < MD_SCAN_LIMIT:
            piece = f.readline(1 << 16)
            if not piece:
                return None
            if at_line_start and piece.startswith("**Exit "):
                return piece.rstrip("\n")
            seen += len(piece)
            at_line_start = piece.endswith("\n")
    return None


def cmd_verdict_of(code, sc_dir):
    """`sc.py verdict-of CODE SC`: FAIL on stdout when the summary, which exited CODE, found a fault
    (found_fault, sc.py publish's own rule, on SC/report), else nothing. A verdict file that reads
    FAIL settles it; else summary.md's exit line is read where the summary writes it (md_exit_line).
    The Summary step's recovery reads it; when this command fails too, the recovery reads UNKNOWN."""
    report = os.path.join(sc_dir, "report")
    read = read_verdict_file(os.path.join(report, "verdict.json"))[1]
    if read != "FAIL":
        try:
            exit_line = md_exit_line(os.path.join(report, "summary.md"))
        except OSError:
            exit_line = None
        if not found_fault(int(code) if code.isdigit() else None, read, exit_line):
            return
    print("FAIL")


def cmd_withhold(report_dir, withheld_dir):
    """`sc.py withhold REPORT WITHHELD`: after a Summary step that did not pass, which never stands
    by a PASS, move REPORT's verdict.json and summary.md to WITHHELD when either reads PASS or cannot
    be read as a verdict (verdict.json's own field; summary.md's verdict line and exit line, never its
    other text). One it cannot read or move fails the command, and sc-report is not uploaded."""
    for name in ("verdict.json", "summary.md"):
        path = os.path.join(report_dir, name)
        if not os.path.lexists(path):
            continue
        try:
            text = read_text(path)
        except OSError as e:
            sys.exit(f"::error title=sami-checks summary::{path} could not be read ({e}), so sc-report, whose verdict "
                     "could not be checked, is not uploaded")
        if name == "verdict.json":
            try:
                record = json.loads(text)
                stale = not isinstance(record, dict) or record.get("verdict") not in ("FAIL", "UNKNOWN")
            except ValueError:
                stale = True
        else:
            record, exit_line = md_verdict(text.split("\n"))
            # Kept only with a FAIL or UNKNOWN exit line, and a verdict line (when it has one) that agrees.
            told = next((v for v in ("FAIL", "UNKNOWN") if exit_line and exit_line.startswith(
                f"**Exit {SUMMARY_EXIT[v]} ({v})**")), None)
            stale = told is None or not (record is None or (isinstance(record, dict) and record.get("verdict") == told))
        if stale:
            print(f"::error title=sami-checks summary::{path} reads PASS, or no verdict, after the Summary step did not "
                  "pass, so it is withheld from sc-report", flush=True)
            try:
                os.makedirs(withheld_dir, exist_ok=True)
                os.replace(path, os.path.join(withheld_dir, name))
            except OSError as e:
                sys.exit(f"::error title=sami-checks summary::{path} could not be withheld ({e}), so sc-report is not uploaded")


def selftest():
    """`sc.py selftest`, in a temporary directory it removes when it ends."""
    import shutil
    import tempfile

    d = tempfile.mkdtemp()
    try:
        selftest_in(d)
    finally:
        shutil.rmtree(d, ignore_errors=True)


def selftest_in(d):
    import contextlib
    import io
    import shutil
    import tempfile

    fails = []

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
    s1 = {"type": "suite", "event": "started", "test_count": 1}
    a_s = {"type": "test", "event": "started", "name": "a"}
    a_ok = {"type": "test", "event": "ok", "name": "a", "exec_time": 0.5}
    a_slow = {"type": "test", "event": "timeout", "name": "a"}
    a_skip = {"type": "test", "event": "ok", "name": "a", "exec_time": 0.1, "stdout": "skipped: no zsh\n"}
    b_s = {"type": "test", "event": "started", "name": "b"}
    b_f = {"type": "test", "event": "failed", "name": "b", "exec_time": 2.0}
    end_ok = {"type": "suite", "event": "ok", "passed": 1, "failed": 0}
    end_f = {"type": "suite", "event": "failed", "passed": 1, "failed": 1}
    check("libtest pass", lt([s1, a_s, a_ok, end_ok], 0)["status"], "PASS")
    check("libtest pass with raw lines", lt([s1, a_s, a_ok, end_ok], 0, "a child's line\n{not json\n")["status"], "PASS")
    r = lt([s1, a_s, a_slow, a_ok, end_ok], 0)
    check("libtest 60 s warning then ok", (r["status"], r["failed"], "a" in r["note"]), ("PASS", 0, True))
    r = lt([s0, a_s, a_ok, b_s, b_f, end_f], 101)
    check("libtest fail", (r["status"], r["failures"]), ("FAIL", ["b"]))
    r = lt([s0, a_s, a_ok, b_s, {"type": "test", "event": "timeout", "name": "b"}], 124)
    check("libtest hang bound", r["status"], "UNKNOWN")
    check("libtest hang names the test past its warning", "never ended: b" in r["note"], True)
    check("libtest killed", lt([s1, a_s, a_ok, end_ok], 137)["status"], "UNKNOWN")
    check("libtest no suite end", lt([s0, a_s, a_ok], 0)["status"], "UNKNOWN")
    check("libtest nothing read", lt([], 0)["status"], "UNKNOWN")
    check("libtest exit 0 with a failure", lt([s0, a_s, a_ok, b_s, b_f, end_f], 0)["status"], "UNKNOWN")
    check("libtest no log", parse_libtest(os.path.join(d, "absent"), "0", 1, "r", "u", "w")["status"], "UNKNOWN")
    r = lt([s1, a_s, a_skip, end_ok], 0)
    check("libtest self-skip", (r["status"], r["passed"], r["self_skipped"]), ("UNKNOWN", 0, ["a"]))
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
    # after it on the same line (run 45287678343, omp-shell lib): the event still counts.
    p = os.path.join(d, "glued.log")
    with open(p, "w") as f:
        f.write(json.dumps(s0) + "\n" + json.dumps(a_s) + "\n" + json.dumps(b_s) + "\nrunning 1 test\nTerminated\n"
                "test shell::tests::process_control::kill_builtin_signals_only_the_shell_at_its_own_pid ... "
                '{ "type": "test", "name": "a", "event": "ok", "exec_time": 0.013708871 }\nok\n'
                + json.dumps({"type": "test", "event": "ok", "name": "b", "exec_time": 0.1}) + "\n"
                + json.dumps({"type": "suite", "event": "ok", "passed": 2, "failed": 0}) + "\n")
    r = parse_libtest(p, "0", 1, "set-runner", "x", "runner")
    check("libtest event after a child's unfinished line", (r["status"], r["passed"]), ("PASS", 2))

    ju = os.path.join(d, "j.xml")
    with open(ju, "w") as f:
        f.write('<testsuites><testsuite name="omp-builtins"><testcase classname="omp-builtins" name="t1" time="1.5"/>'
                '<testcase classname="omp-builtins" name="t2" time="3"><failure message="x"/></testcase>'
                '<testcase name="t3" time="0"><skipped/></testcase></testsuite></testsuites>')
    r = parse_junit(ju, "100", 1, "builtins", "u", "runner", (0,), (100,))
    check("nextest fail", (r["status"], r["passed"], r["failed"], r["ignored"]), ("FAIL", 1, 1, 1))
    check("nextest error exit", parse_junit(ju, "101", 1, "b", "u", "r", (0,), (100,))["status"], "UNKNOWN")
    check("nextest no junit", parse_junit(os.path.join(d, "no.xml"), "0", 1, "b", "u", "r", (0,), (100,))["status"], "UNKNOWN")
    je = os.path.join(d, "e.xml")
    with open(je, "w") as f:
        f.write('<testsuites><testsuite name="p"/></testsuites>')
    check("nextest: a report that names no test reads UNKNOWN, not PASS",
          parse_junit(je, "0", 1, "b", "u", "r", (0,), (100,))["status"], "UNKNOWN")
    js = os.path.join(d, "s.xml")
    with open(js, "w") as f:
        f.write('<testsuites><testsuite name="p"><testcase classname="p" name="t1" time="1"><system-out>'
                'skipped: no reflink here\n</system-out></testcase></testsuite></testsuites>')
    r = parse_junit(js, "0", 1, "b", "u", "r", (0,), (100,))
    check("nextest self-skip", (r["status"], r["self_skipped"]), ("UNKNOWN", ["p::t1"]))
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
          (["omp-builtins::t2"], 1, ["p::t1"]))
    try:
        junit_merge(jm, [ju, os.path.join(d, "no-pass2.xml")])
    except OSError:
        pass
    check("JUnit merge with a missing pass writes nothing", os.path.exists(jm), False)
    # A pass that holds fewer cases than it declares writes nothing either: the merged report keeps no input's root, so
    # its count is read before the merge (d8609c3f wrote it, and the merged report read PASS).
    jshort = os.path.join(d, "short-pass.xml")
    with open(jshort, "w") as f:
        f.write('<testsuites tests="2"><testsuite name="p" tests="2"><testcase classname="p" name="t9" time="1"/>'
                '</testsuite></testsuites>')
    try:
        junit_merge(jm, [ju, jshort])
        merged = "written"
    except ValueError as e:
        merged = "declares 2" in str(e)
    check("JUnit merge of a pass short of the cases it declares writes nothing", (merged, os.path.exists(jm)), (True, False))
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
    # A JUnit report whose only fault is bytes that are not UTF-8 (junit_root): bun 1.4.5 wrote a lone
    # 0xC3, the first byte of the `×` of `$w×$h`, into two passing tests' names (sami-checks runs
    # 47799972297 and 47878850828, ts-ca shard 9), the strict parse rejected the report, and the shard
    # read UNKNOWN with its five failures unread. Read with each such byte as U+FFFD, a report with a
    # failure reads FAIL with every failure, its note naming each byte; one with no failure reads
    # UNKNOWN; bun's own counts are still compared; and a report with any other fault reads UNKNOWN
    # as the strict parse reads it. The summary's reading of one whose every failure is known is below.
    jd, jl = os.path.join(d, "damaged.xml"), os.path.join(d, "damaged.log")

    def damaged(body, log, exit_code="1"):
        with open(jd, "wb") as f:
            f.write(b'<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="a.test.ts">\n' + body)
        with open(jl, "w") as f:
            f.write(log)
        return parse_bun(jd, jl, exit_code, 1, "ts-ca", f"shard 9/{CODING_AGENT_SHARDS}")

    pics = (b'<testcase classname="pic" name="the $w\xc3480 picture" time="1"/>\n'
            b'<testcase classname="pic" name="a $w\xc3100 picture" time="1"/>\n')
    failed_case = b'<testcase classname="pic" name="f" time="1"><failure message="x"/></testcase>\n'
    end = b"</testsuite></testsuites>\n"
    bytes_note = ("the JUnit report holds 2 byte(s) that are not UTF-8, each read as U+FFFD (line:column, the column "
                  "from 0): 0xc3 at 3:38, 0xc3 at 4:36")
    damaged_fail = damaged(pics + failed_case + end, " 2 pass\n 1 fail\nRan 3 tests across 1 file. [1.00s]\n")
    check("bun: a report damaged only by bytes that are not UTF-8, with a failure, reads FAIL with it, each byte named",
          tuple(damaged_fail[k] for k in ("status", "failures", "passed", "failed", "note", "damaged")),
          ("FAIL", ["pic::f"], 2, 1, bytes_note, [[3, 38, 0xC3], [4, 36, 0xC3]]))
    check("bun: a damaged report's names read with U+FFFD", [n for n, _ in damaged_fail["tests"]],
          ["pic::the $w\ufffd480 picture", "pic::a $w\ufffd100 picture", "pic::f"])
    r = damaged(pics + failed_case + end, " 3 pass\n 1 fail\nRan 4 tests across 1 file. [1.00s]\n")
    check("bun: a damaged report whose counts differ from bun's reads UNKNOWN, its bytes still named", (r["status"], r["note"]),
          ("UNKNOWN", f"{bytes_note}; bun counts 3 pass and 1 fail, the JUnit report 2 and 1"))
    r = damaged(pics + end, " 2 pass\nRan 2 tests across 1 file. [1.00s]\n", "0")
    check("bun: a damaged report with no failure reads UNKNOWN, never PASS", (r["status"], r["passed"], r.get("skip_only"), r["note"]),
          ("UNKNOWN", 2, None, f"{bytes_note}; it holds no failure, and a damaged report never reads PASS: a case its "
                               "damage hid may have failed"))
    for label, body, place in (("cut short after its bytes", pics + failed_case + b"</testsuite>\n", "line 3, column 38"),
                               ("with a fault before its bytes", b'<testcase name="a & b"/>\n' + pics + failed_case + end,
                                "line 3, column 19"),
                               ("cut short, with no byte that is not UTF-8", failed_case + b"</testsuite>\n", "line 5, column 0")):
        r = damaged(body, " 2 pass\n 1 fail\nRan 3 tests across 1 file. [1.00s]\n")
        check(f"bun: a report {label} reads UNKNOWN as the strict parse reads it",
              (r["status"], r["failures"], "damaged" in r, r["note"].startswith("the JUnit report does not parse: "),
               r["note"].rsplit(": ", 1)[-1]), ("UNKNOWN", [], False, True, place))
    # ts.sh's coding-agent shard runs its files in processes of at most 10, each read as a unit of its own, and
    # parse_bun_parts reads them as the shard's one unit, as one process over every file would read.
    def part(name, n, status, exit_code, skip_only=False, **kw):
        p = os.path.join(d, f"part-{name}.json")
        r = result("ts-ca", f"shard 1/10 part {n}/3", "runner", status, exit_code, 2, **kw)
        if skip_only:
            r["skip_only"] = True
        with open(p, "w") as f:
            json.dump(r, f)
        return p

    retry = {"outcome": "pass", "ran": 2, "of": 2, "shape": "s", "scope": "whole-unit"}
    p_pass = part("pass", 1, "PASS", "0", passed=2, tests=[("a::x", 1.0), ("a::y", 1.0)])
    p_fail = part("fail", 2, "FAIL", "1", passed=1, failed=1, ignored=1, failures=["b::z"],
                  tests=[("b::w", 1.0), ("b::z", 1.0)], retries={"b::z": [retry]})
    p_skip = part("skip", 3, "UNKNOWN", "0", skip_only=True, self_skipped=["c::s"], tests=[("c::s", 1.0)],
                  skip_lines={"c::s": ["c: skipped: no x"]}, note="1 passing test(s) printed a skip marker")
    r = parse_bun_parts("ts-ca", "shard 1/10", [p_pass, p_fail])
    check("bun parts: counts and lists add up, the status and exit are the failed part's",
          (r["unit"], r["status"], r["exit"], r["seconds"], r["passed"], r["failed"], r["ignored"], r["failures"],
           [n for n, _ in r["tests"]], r["retries"], r["note"]),
          ("shard 1/10", "FAIL", "1", 4.0, 3, 1, 1, ["b::z"], ["a::x", "a::y", "b::w", "b::z"], {"b::z": [retry]}, ""))
    r = parse_bun_parts("ts-ca", "shard 1/10", [p_fail, p_skip])
    check("bun parts: a failed part outranks one whose tests skipped themselves, which stay listed",
          (r["status"], r.get("skip_only"), r["self_skipped"], r["skip_lines"], r["note"]),
          ("FAIL", None, ["c::s"], {"c::s": ["c: skipped: no x"]}, "shard 1/10 part 3/3: 1 passing test(s) printed a skip marker"))
    r = parse_bun_parts("ts-ca", "shard 1/10", [p_pass, p_skip])
    check("bun parts: tests that skipped themselves leave the unit UNKNOWN as skip_only", (r["status"], r.get("skip_only")),
          ("UNKNOWN", True))
    p_crash = part("crash", 2, "UNKNOWN", "134", passed=1, tests=[("b::w", 1.0)], note="exit 134: the run did not finish")
    r = parse_bun_parts("ts-ca", "shard 1/10", [p_pass, p_crash, p_skip])
    check("bun parts: a part that did not finish leaves the unit UNKNOWN with its exit, named",
          (r["status"], r["exit"], r.get("skip_only"), r["note"].split("; ")[0]),
          ("UNKNOWN", "134", None, "shard 1/10 part 2/3: exit 134: the run did not finish"))
    r = parse_bun_parts("ts-ca", "shard 1/10", [p_pass, os.path.join(d, "no-part.json")])
    check("bun parts: a part with no result leaves the unit UNKNOWN, named", (r["status"], r["note"], r["passed"]),
          ("UNKNOWN", "no-part.json: its result is missing or does not parse", 2))
    p_again = part("again", 3, "FAIL", "1", failed=1, failures=["b::z"], tests=[("b::z", 1.0)],
                   retries={"b::z": [dict(retry, ran=1)]})
    check("bun parts: one test name's retries in two parts are both kept",
          parse_bun_parts("ts-ca", "shard 1/10", [p_fail, p_again])["retries"], {"b::z": [retry, dict(retry, ran=1)]})
    # Each part's retry runs are numbered from 1 within the part, and its `cases` count against the part's tests. In the
    # shard each run keeps a number of its own and counts against the shard's tests, so a reader keying runs by number
    # keeps both and reads a run of one part as telling nothing of the other part's tests.
    run_rec = {"outcome": "pass", "ran": 2, "of": 2, "shape": "s", "scope": "whole-unit", "run": 1, "cases": {}}
    p_run1 = part("run1", 1, "FAIL", "1", passed=1, failed=1, failures=["d::a"], tests=[("d::a", 1.0), ("d::x", 1.0)],
                  retries={"d::a": [dict(run_rec, report="p1.retry1.xml", failed=[])]})
    p_run2 = part("run2", 2, "FAIL", "1", passed=1, failed=1, failures=["d::b"], tests=[("d::b", 1.0), ("d::c", 1.0)],
                  retries={"d::b": [dict(run_rec, report="p2.retry1.xml", failed=["d::c"])]})
    r = parse_bun_parts("ts-ca", "shard 1/10", [p_run1, p_run2])
    check("bun parts: each part's retry runs keep a number of their own and count against the shard's tests",
          [(t["run"], t["report"], t["failed"], t["cases"]) for n in ("d::a", "d::b") for t in r["retries"][n]],
          [(1, "p1.retry1.xml", [], {"d::b": 0, "d::c": 0}), (2, "p2.retry1.xml", ["d::c"], {"d::a": 0, "d::x": 0})])
    # A part's failed test is retried when the known-failure list names it flaky for the part's shard, as for the shard.
    part_known = os.path.join(d, "part-known.txt")
    for shard_, want_ in (("shard 1/10", ["b::z"]), ("*", ["b::z"]), ("shard 2/10", [])):
        with open(part_known, "w") as f:
            f.write(f"ts-ca\trunner\t{shard_}\tb::z\tflaky: a race\n")
        check(f"a shard part's flaky failure, listed for unit {shard_!r}", flaky_failed(p_fail, part_known), want_)
    check("check:ts timed out", parse_plain("124", 1, "checkts", "check:ts", blog)["status"], "UNKNOWN")
    check("check:ts could not run", parse_plain("127", 1, "checkts", "check:ts", blog)["status"], "UNKNOWN")
    check("check:ts failed", parse_plain("2", 1, "checkts", "check:ts", blog)["status"], "FAIL")
    for line, want in (("t: not run: this process cannot give a file to uid 65534", True),
                       ("fifo-case: skipped: no FIFO", True), ("skipped: bare", True),
                       ("cp --reflink=always: the host half is skipped: no reflink", True),
                       ("running 1 test", False), ("test result: ok. 1 passed", False)):
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line + "\n")), want)
    # The tree's real skip lines at run time (run 45272140047 on 509a2d77): omp-iso cow.rs:928, whose
    # case name holds ": ", and omp-shell zsh_mod_zftp.rs:352's give-up; and lines that are no marker.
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
    # omp-builtins diff.rs:1091 and find.rs:4060 skip a year their platform's SystemTime cannot hold,
    # after up to eight colon-prefix segments; no other semicolon clause is added.
    for line, want in (("year -10000: SystemTime cannot represent it on this platform; skipping", True),
                       ("a: b: c: d: e: f: g: h: SystemTime cannot represent it on this platform; skipping", True),
                       ("a: b: c: d: e: f: g: h: i: SystemTime cannot represent it on this platform; skipping", False),
                       ("year -10000: SystemTime cannot represent it; skipping", False),
                       ("parser completed; skipped 0 records", False),
                       ("x: parser completed; skipped 0 records", False)):
        check(f"skip marker in {line!r}", bool(SKIP_MARKER.search(line + "\n")), want)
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
            for e in (s1, {"type": "test", "event": "started", "name": name},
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
    own_a = diag("crates/vfs/src/a.rs", 3, "clippy::needless_raw_string_hashes", hashes)
    own_b = diag("crates/vfs/src/a.rs", 9, "clippy::needless_raw_string_hashes", hashes)
    cast = diag("crates/vfs/src/b.rs", 86, "function_casts_as_integer", "direct cast of function item into an integer")
    dep_f = diag("crates/shell/src/b.rs", 1, "unused_variables", "unused variable: `x`", "warning")
    # The same place twice (a module two targets build) is one finding.
    again = own_a
    noise = '    Checking omp-vfs v0.1.0\n{"reason":"compiler-artifact"}\n' + json.dumps(
        {"reason": "compiler-message", "message": {"message": "aborting due to 2 previous errors", "code": None, "spans": []}}) + "\n"
    ctl = write("ctl.log", diag("crates/vfs/src/lib.rs", 90, "unused_imports",
                                f"unused import: `std::collections::BTreeMap as {CLIPPY_CONTROL}`"))
    noctl = write("noctl.log", "    Checking omp-vfs v0.1.0\n")
    bl = write("baseline.txt", "# a comment\n"
               f"omp-vfs\tcrates/vfs/src/a.rs\tclippy::needless_raw_string_hashes\t1\t{hashes}\n"
               f"omp-vfs\tcrates/vfs/src/c.rs\tclippy::doc_markdown\t2\titem in documentation is missing backticks\n"
               f"omp-shell\tcrates/shell/src/b.rs\tunused_variables\t1\tunused variable: `x`\n")

    # The crate's targets, as `cargo metadata --no-deps` gives them: a lib, a bin and two tests that
    # cargo tests, a bench it does not (`test` false), and a build script. An artifact or a "could
    # not compile" line of a log names one of its units; the forms below are the ones the tree's
    # pinned nightly-2026-11-08 printed for a scratch crate of these targets.
    vfs_manifest = "/t/crates/vfs/Cargo.toml"

    def tgt(kind, name, test):
        return {"kind": [kind], "name": name, "src_path": f"/t/crates/vfs/{name}.rs", "test": test}

    cmeta = write("clippy-metadata.json", json.dumps({"workspace_root": "/t", "packages": [{
        "name": "omp-vfs", "manifest_path": vfs_manifest, "targets": [
            tgt("lib", "omp_vfs", True), tgt("bin", "vb", True), tgt("test", "ta", True), tgt("test", "tb", True),
            tgt("bench", "bb", False), tgt("custom-build", "build-script-build", False)]}]}))

    def art(kind, name, test, manifest=vfs_manifest):
        return json.dumps({"reason": "compiler-artifact", "manifest_path": manifest, "target": {"kind": [kind], "name": name},
                           "profile": {"test": test}, "fresh": False}) + "\n"

    build_script = art("custom-build", "build-script-build", False)
    whole = (build_script + art("lib", "omp_vfs", False) + art("lib", "omp_vfs", True) + art("bin", "vb", True)
             + art("test", "ta", True) + art("test", "tb", True))

    def cl(text, ex, c=ctl, base=bl, arts=whole):
        return parse_clippy(write("c.log", arts + text), str(ex), 1, "omp-vfs", "crates/vfs", c, "crates/vfs/src/lib.rs", cmeta, base)

    r = cl(noise + dep_f + own_a + again + cast, 101)
    check("clippy: a key the baseline lacks fails, named by place and lint",
          (r["status"], r["failures"], r["baseline_fell"]),
          ("FAIL", ["crates/vfs/src/b.rs:86: function_casts_as_integer: direct cast of function item into an integer"],
           [f"crates/vfs/src/c.rs: clippy::doc_markdown: item in documentation is missing backticks (0 here, 2 in the baseline): delete its line"]))
    r = cl(own_a + own_b, 101)
    check("clippy: a key with more places than the baseline fails, each place named",
          (r["status"], r["failures"]),
          ("FAIL", [f"crates/vfs/src/a.rs:3: clippy::needless_raw_string_hashes: {hashes} (2 here, 1 in the baseline)",
                    f"crates/vfs/src/a.rs:9: clippy::needless_raw_string_hashes: {hashes} (2 here, 1 in the baseline)"]))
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
    r = cl(diag("crates/vfs/tests/ta.rs", 4, "clippy::len_zero", "length comparison to zero", "warning"), 0)
    check("clippy: a test target's finding at warn, at exit 0: FAIL, the place named",
          (r["status"], r["failures"]), ("FAIL", ["crates/vfs/tests/ta.rs:4: clippy::len_zero: length comparison to zero"]))
    # A missing log is UNKNOWN by itself, at exit 0 as at 101 (at 101 another branch also gives UNKNOWN).
    for ex in ("0", "101"):
        r = parse_clippy(os.path.join(d, "absent"), ex, 1, "omp-vfs", "crates/vfs", ctl, "crates/vfs/src/lib.rs", cmeta, bl)
        check(f"clippy: no log, exit {ex}", (r["status"], r["note"]), ("UNKNOWN", "no log"))
    check("clippy: a crate the tree lacks", parse_clippy(ctl, "0", 1, "pi-x", "-", ctl, "-", cmeta, bl)["status"], "UNKNOWN")
    check("clippy: the short format names no lint code, so it reads nothing",
          clippy_diagnostics(write("short.log", "crates/vfs/src/a.rs:3:5: error: unnecessary hashes around raw string literal\n")), ({}, []))
    # A compile error with no code (rustc gives a syntax error code=null) is a finding no baseline
    # line holds: its target was never linted, so the crate fails beside findings within the baseline.
    broken = json.dumps({"reason": "compiler-message", "message": {
        "message": "expected expression, found `;`", "level": "error", "code": None,
        "spans": [{"file_name": "crates/vfs/tests/broken.rs", "line_start": 3, "column_start": 13, "is_primary": True}]}}) + "\n"
    uncoded = "crates/vfs/tests/broken.rs:3: error: expected expression, found `;`"
    r = cl(noise + own_a + broken, 101)
    check("clippy: a compile error with no code fails beside findings within the baseline",
          (r["status"], r["failures"]), ("FAIL", [uncoded]))
    in_base = write("baseline-error.txt", f"omp-vfs\tcrates/vfs/tests/broken.rs\terror\t1\texpected expression, found `;`\n")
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
    r = cl(own_a, 101, base=write("baseline-3.txt", f"omp-vfs\tcrates/vfs/src/a.rs\tclippy::needless_raw_string_hashes\t3\t{hashes}\n"))
    check("clippy: a fallen count names its replacement line", (r["status"], r["baseline_fell"]),
          ("KNOWN", [f"crates/vfs/src/a.rs: clippy::needless_raw_string_hashes: {hashes} (1 here, 3 in the baseline): its line becomes "
                     f"`omp-vfs\tcrates/vfs/src/a.rs\tclippy::needless_raw_string_hashes\t1\t{hashes}` (tab-separated)"]))
    # The baseline lines a log gives (the regeneration step), read back as the same baseline.
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        clippy_baseline_lines(write("c.log", whole + noise + dep_f + own_a + own_b + again + cast + broken), "omp-vfs", "crates/vfs", cmeta, bl)
    check("clippy: a regenerated baseline names a compile error in a comment, not a line",
          "# omp-vfs: a compile error, not a baseline line: crates/vfs/tests/broken.rs:3: expected expression, found `;`" in buf.getvalue(), True)
    regen = write("regen.txt", buf.getvalue())
    check("clippy: regenerated baseline lines", read_clippy_baseline(regen),
          {("omp-vfs", "crates/vfs/src/a.rs", "clippy::needless_raw_string_hashes", hashes): 2,
           ("omp-vfs", "crates/vfs/src/b.rs", "function_casts_as_integer", "direct cast of function item into an integer"): 1})
    check("clippy: against its own regenerated baseline, a log reads KNOWN",
          cl(noise + own_a + own_b + cast, 101, base=regen)["status"], "KNOWN")
    # The units a crate's log shows linted (clippy_not_linted). cargo builds no unit whose dependency
    # did not compile: at Cut17 (run 45948734940) omp-shell's lib stopped on one lint under -D
    # warnings, cargo built none of its 71 tests nor obash, and the crate read FAIL on that one
    # finding while it listed 16 baseline lines of those tests for deletion.
    check("clippy units: the build script, the lib its tests and bin need, each target cargo tests, in cargo's words",
          clippy_units(cmeta, "omp-vfs"), (vfs_manifest, ["lib", "lib test", 'bin "vb" test', 'test "ta"', 'test "tb"', "build script"]))
    natives = write("clippy-metadata-natives.json", json.dumps({"packages": [{
        "name": "omp-natives", "manifest_path": "/t/crates/natives/Cargo.toml",
        "targets": [dict(tgt("lib", "pi_natives", True), kind=["cdylib"]), tgt("example", "ex", False)]}]}))
    check("clippy units: a cdylib-only crate is its lib test; an example cargo does not test is none",
          clippy_units(natives, "omp-natives"), ("/t/crates/natives/Cargo.toml", ["lib test"]))
    no_units = write("clippy-metadata-none.json", json.dumps({"packages": [
        {"name": "omp-vfs", "manifest_path": vfs_manifest, "targets": []},
        {"name": "omp-xfs", "manifest_path": "/t/crates/xfs/Cargo.toml", "targets": [tgt("lib", "omp_xfs", False)]}]}))
    check("clippy units: a package the metadata lacks, no metadata, and a package with no unit `--tests` builds",
          (clippy_units(cmeta, "pi-x"), clippy_units(os.path.join(d, "absent.json"), "omp-vfs"), clippy_units(no_units, "omp-vfs"),
           clippy_units(no_units, "omp-xfs")), (None, None, None, None))
    r = parse_clippy(write("c.log", ""), "0", 1, "omp-vfs", "crates/vfs", ctl, "crates/vfs/src/lib.rs", no_units, bl)
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        clippy_baseline_lines(write("c.log", ""), "omp-vfs", "crates/vfs", no_units, bl)
    check("clippy: a crate whose metadata names no unit reads UNKNOWN, lists no line for removal, and keeps its baseline lines",
          (r["status"], r["baseline_fell"], read_clippy_baseline(write("regen-none.txt", buf.getvalue()))),
          ("UNKNOWN", [], {k: v for k, v in read_clippy_baseline(bl).items() if k[0] == "omp-vfs"}))

    def cmsg(f, line, code, msg, kind="lib", name="omp_vfs"):
        """An error of a unit of omp-vfs as cargo gives it, with its manifest and target."""
        m = json.loads(diag(f, line, code, msg))
        m["message"]["code"] = {"code": code} if code else None
        return json.dumps(dict(m, manifest_path=vfs_manifest, target={"kind": [kind], "name": name})) + "\n"

    def stopped(unit):
        return f"error: could not compile `omp-vfs` ({unit}) due to 1 previous error\n"

    long_doc = "first doc comment paragraph is too long"
    lib_lint = cmsg("crates/vfs/src/lib.rs", 12, "clippy::too_long_first_doc_paragraph", long_doc)
    skipped = "cargo did not build it: `lib` did not compile"
    bl_t = write("baseline-tests.txt", open(bl).read()
                 + "omp-vfs\tcrates/vfs/tests/ta.rs\tclippy::doc_markdown\t9\titem in documentation is missing backticks\n")
    # Cut17's shape: the lib and its test stop on a lint (-D warnings); cargo builds the build script only.
    cut17 = lib_lint + stopped("lib") + "warning: build failed, waiting for other jobs to finish...\n" + lib_lint + stopped("lib test")
    lib_stopped = cl(cut17, 101, base=bl_t, arts=build_script)
    check("clippy: a lib that stops on a lint: each unit cargo skipped is named UNKNOWN, its finding still fails, no line is listed for removal",
          (lib_stopped["status"], lib_stopped["failures"], lib_stopped["not_linted"], lib_stopped["baseline_fell"],
           lib_stopped["note"].split("; ")[-2:]),
          ("FAIL", [f"crates/vfs/src/lib.rs:12: clippy::too_long_first_doc_paragraph: {long_doc}"],
           [['bin "vb" test', skipped], ['test "ta"', skipped], ['test "tb"', skipped]], [],
           ["3 of 6 unit(s) of omp-vfs were not linted, each named UNKNOWN",
            "3 baseline line(s) with fewer places here are not listed for removal, as a unit not linted may hold them"]))
    mismatched = cmsg("crates/vfs/src/lib.rs", 7, "E0308", "mismatched types")
    no_lints = "it did not compile (error: mismatched types), so rustc did not run all its lints"
    r = cl(mismatched + stopped("lib") + mismatched + stopped("lib test"), 101, arts=build_script)
    check("clippy: a lib that does not compile: it and each unit cargo skipped are named UNKNOWN, its error fails, no line is listed for removal",
          (r["status"], r["failures"], r["not_linted"], r["baseline_fell"]),
          ("FAIL", ["crates/vfs/src/lib.rs:7: E0308: mismatched types"],
           [["lib", no_lints], ["lib test", no_lints], ['bin "vb" test', skipped], ['test "ta"', skipped], ['test "tb"', skipped]], []))
    # Another crate's artifacts (a dependency's, or a crate with the same target names) count for none of its units.
    foreign = "".join(art(k, n, t, "/t/crates/xfs/Cargo.toml") for k, n, t in (
        ("lib", "omp_vfs", False), ("lib", "omp_vfs", True), ("bin", "vb", True), ("test", "ta", True), ("test", "tb", True)))
    r = cl(foreign + mismatched + stopped("lib") + mismatched + stopped("lib test"), 101, arts=build_script)
    check("clippy: another crate's artifacts of the same names count for none of the crate's units",
          [u for u, _ in r["not_linted"]], ["lib", "lib test", 'bin "vb" test', 'test "ta"', 'test "tb"'])
    a_lint = cmsg("crates/vfs/src/a.rs", 3, "clippy::needless_raw_string_hashes", hashes)
    r = cl(a_lint + stopped("lib") + a_lint + stopped("lib test"), 101, arts=build_script)
    check("clippy: findings within the baseline beside units not linted read UNKNOWN, not KNOWN, and list no line for removal",
          (r["status"], r["failed"], len(r["not_linted"]), r["baseline_fell"], r["note"].startswith("3 of 6 unit(s) of omp-vfs were not linted")),
          ("UNKNOWN", 0, 3, [], True))
    r = cl("error: could not compile `omp-xfs` (lib) due to 2 previous errors\n", 101, arts="")
    check("clippy: a dependency that does not compile leaves every unit not linted, each named",
          (r["status"], [u for u, _ in r["not_linted"]], {w for _, w in r["not_linted"]}),
          ("UNKNOWN", ["lib", "lib test", 'bin "vb" test', 'test "ta"', 'test "tb"', "build script"],
           {"cargo did not build it: `omp-xfs` (lib) did not compile"}))
    ta_lint = cmsg("crates/vfs/tests/ta.rs", 4, "clippy::len_zero", "length comparison to zero", "test", "ta")
    r = cl(ta_lint + stopped('test "ta"'), 101, arts=whole.replace(art("test", "ta", True), ""))
    check("clippy: a lib that compiles with a finding in a test target: FAIL, the place named; that test, stopped on a lint, was linted",
          (r["status"], r["failures"], r["not_linted"], len(r["baseline_fell"])),
          ("FAIL", ["crates/vfs/tests/ta.rs:4: clippy::len_zero: length comparison to zero"], [], 2))
    r = cl(dep_f, 0)
    check("clippy: a clean crate whose every unit was linted reads PASS and names no unit UNKNOWN", (r["status"], r["not_linted"]), ("PASS", []))
    r = cl(dep_f, 0, arts=whole.replace(art("test", "tb", True), ""))
    check("clippy: a unit the metadata names that cargo neither built nor reported is named UNKNOWN",
          (r["status"], r["not_linted"]), ("UNKNOWN", [['test "tb"', "cargo neither built it nor said that it failed"]]))
    r = cl(stopped('test "tb"'), 101, arts=whole.replace(art("test", "tb", True), ""))
    check("clippy: a unit that stopped with no error message was not linted",
          (r["status"], r["not_linted"]), ("UNKNOWN", [['test "tb"', "it did not compile (no error message), so rustc did not run all its lints"]]))
    r = parse_clippy(write("c.log", whole + dep_f), "0", 1, "omp-vfs", "crates/vfs", ctl, "crates/vfs/src/lib.rs", os.path.join(d, "absent.json"), bl)
    check("clippy: no metadata of the crate", (r["status"], r["note"].endswith("so what clippy linted is not known")), ("UNKNOWN", True))
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        clippy_baseline_lines(write("c.log", build_script + cut17), "omp-vfs", "crates/vfs", cmeta, bl_t)
    check("clippy: a regenerated baseline of a crate not linted whole keeps its baseline lines, after a comment naming its units",
          (buf.getvalue().splitlines()[0], read_clippy_baseline(write("regen-partial.txt", buf.getvalue()))),
          ('# omp-vfs: not linted whole (3 unit(s) were not linted: bin "vb" test, test "ta", test "tb"), so its lines are the baseline\'s, unchanged',
           {k: v for k, v in read_clippy_baseline(bl_t).items() if k[0] == "omp-vfs"}))
    # Every lint is a warning (clippy.sh: --cap-lints warn), so clippy's exit no longer says that it
    # found something. Under -D warnings any lint of the crate made it exit 101, and exit 101 with no
    # finding of its own read UNKNOWN; clippy_dropped is that cross-check, message by message. A real
    # log gives each message its unit's manifest_path; a message with none (the forms above) is the
    # crate's by its span, and another crate's manifest is not.
    def wmsg(spans, code="clippy::needless_raw_string_hashes", text=hashes, manifest=vfs_manifest):
        return json.dumps({"reason": "compiler-message", "manifest_path": manifest, "target": {"kind": ["lib"], "name": "omp_vfs"},
                           "message": {"message": text, "level": "warning", "code": {"code": code} if code else None,
                                       "spans": spans}}) + "\n"

    def span(f, line, primary=True):
        return [{"file_name": f, "line_start": line, "column_start": 5, "is_primary": primary}]

    for what, text in (("no primary span", wmsg(span("crates/vfs/src/a.rs", 3, primary=False))),
                       ("no code", wmsg(span("crates/vfs/src/a.rs", 7), code=None, text="a lint whose code the log does not give")),
                       ("its place outside the crate's directory", wmsg(span("/t/target/debug/build/omp-vfs-0/out/gen.rs", 7))),
                       ("a code and no span", wmsg([], code="clippy::multiple_crate_versions", text="multiple versions for dependency `x`: 0.1.0, 0.2.0")),
                       ("no code, in a message that names no manifest", warned)):
        r = cl(text, 0)
        check(f"clippy: a warning of the crate that gives no finding ({what}), at exit 0, reads UNKNOWN",
              (r["status"], "give no finding the reader can place" in r["note"]), ("UNKNOWN", True))
    r = cl(wmsg(span("crates/shell/src/b.rs", 1), code="unused_variables", text="unused variable: `x`",
                manifest="/t/crates/shell/Cargo.toml"), 0)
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
          "macos\thead\tuser\tomp-shell\ta::x\tPASS\t1/1\t0\t0\t0\t0\nmacos\thead\tuser\tomp-shell\ta::y\tTIMEOUT\t0/1\t0\t0\t1\t0\n")
    write("pc/pc-results-macos-head-user-1/meta.env", "platform=macos\ntree=head\nwho=user\nleg=1\nrun_exit=100\nrun_seconds=2220\n")
    pc_report(commit, [("macos", "TIMEOUT (1 past the time bound: omp-shell a::y) run=2 ignored=1")])
    got = {r["row"]: r for r in platform_results(pc, commit)}
    check("platform timeout reads FAIL with its test named",
          (got["macos"]["status"], got["macos"]["failures"], got["macos"]["passed"], got["macos"]["ignored"], got["macos"]["seconds"]),
          ("FAIL", ["omp-shell::a::y (TIMEOUT)"], 1, 1, 2220.0))
    pc_report(commit, [("ubuntu", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0")])
    check("platform the report gives no verdict for", platform_results(pc, commit)[0]["status"], "UNKNOWN")
    # A platform whose head build failed: its UNKNOWN names the first compiler error.
    os.makedirs(os.path.join(pc, "pc-build-macos-head"))
    write("pc/pc-build-macos-head/build.env", "sha=x\nexit=101\nseconds=898\n")
    write("pc/pc-build-macos-head/build-head.log", "   Compiling omp-shell v1.0.0\nerror[E0063]: missing field `on_busy`\n"
          "   --> crates/shell/src/sys/spawn/unix/tests.rs:688:11\nerror: could not compile `omp-shell`\n")
    note = platform_results(pc, commit)[0]["note"]
    check("platform build failure named", "failed (exit 101): error[E0063]: missing field `on_busy` at crates/shell/src/sys/spawn/unix/tests.rs:688:11" in note, True)
    # The cases below are of a head that built.
    os.remove(os.path.join(pc, "pc-build-macos-head", "build.env"))
    pc_report(commit, [("macos", "UNKNOWN (no test list: no archive) run=? ignored=?")])
    check("platform UNKNOWN verdict", platform_results(pc, commit)[0]["status"], "UNKNOWN")
    pc_report(commit, [("macos", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0")])
    check("platform PASS beside a test that did not pass", platform_results(pc, commit)[0]["status"], "UNKNOWN")
    pc_report("d" * 40, [("macos", "TIMEOUT (1 past the time bound: omp-shell a::y) run=2 ignored=1")])
    check("platform report of another commit", {r["status"] for r in platform_results(pc, commit)}, {"UNKNOWN"})
    check("no platform report", {r["status"] for r in platform_results(os.path.join(d, "nopc"), commit)}, {"UNKNOWN"})
    # A leg whose meta.env the platform report read as malformed: the report's UNKNOWN stands. Timing
    # no one can read (a run_seconds that is no short whole number, a JUnit time that is no number)
    # is no timing, and an error reading one platform's unit leaves that row UNKNOWN and every other
    # row written.
    pc_report(commit, [("macos", "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? "
                                 "(leg 1: its meta.env is malformed: line 6: the value of run_seconds is not printable ASCII)")])
    junit_ok = junit_cases

    def junit_boom(path):
        raise RuntimeError("boom")

    for what, seconds, junit, reader, secs in (("a run_seconds with a tab", "1\t2", None, junit_ok, 0.0),
                                               ("a run_seconds of 4301 digits", "9" * 4301, None, junit_ok, 0.0),
                                               ("a run_seconds of 310 digits", "9" * 310, None, junit_ok, 0.0),
                                               ("a JUnit time that is no number", "7", "oops", junit_ok, 7.0),
                                               ("an error reading the unit", "7", None, junit_boom, 0.0)):
        write("pc/pc-results-macos-head-user-1/meta.env",
              f"platform=macos\ntree=head\nwho=user\nleg=1\nrun_exit=0\nrun_seconds={seconds}\n")
        jx = os.path.join(pc, "pc-results-macos-head-user-1", "junit.xml")
        if junit is None:
            if os.path.exists(jx):
                os.remove(jx)
        else:
            write("pc/pc-results-macos-head-user-1/junit.xml", '<testsuites><testsuite name="omp-shell">'
                  f'<testcase name="a::x" classname="omp-shell" time="{junit}"/></testsuite></testsuites>')
        globals()["junit_cases"] = reader
        try:
            rows_got = {r["row"]: r for r in platform_results(pc, commit)}
            # The macOS note: the report's own UNKNOWN line, or for a fault, the fault named.
            said = ("RuntimeError: boom" in rows_got["macos"]["note"] if reader is junit_boom
                    else rows_got["macos"]["note"].startswith("UNKNOWN (no test list"))
            got = {p: (r["status"], r["seconds"]) + ((said,) if p == "macos" else ()) for p, r in rows_got.items()}
        except Exception as err:  # the check is that nothing escapes; name whatever did
            got = {"error": repr(err)[:200]}
        finally:
            globals()["junit_cases"] = junit_ok
        check(f"platform rows with {what}: the report's UNKNOWN stands, its note says why, and every row is written",
              got, {"macos": ("UNKNOWN", secs, True)})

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
    r = parse_rustfmt("sdk/w/Cargo.toml", write("fmt.log", roots), "0", 2, ftree)
    check("rustfmt: formatted needs no read of the upstream base", r["status"], "PASS")
    check("rustfmt: the result names the row and the workspace", (r["row"], r["unit"], r["who"]), ("rustfmt", "sdk/w/Cargo.toml", "runner"))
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
    # 45915095510: omp-builtins tail.rs, `left behind trailing whitespace`, at the tree and the base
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
    check("rustfmt: no list", rustfmt_workspaces(os.path.join(d, "absent.txt")), None)
    check("rustfmt: the gate's list names a workspace beside the root's", len(rustfmt_workspaces() or []) > 1, True)
    # The plant's place: the first library (else binary) root by manifest path.
    def pkg(manifest, *targets):
        return {"manifest_path": f"{ftree}/{manifest}", "targets": [{"kind": k, "src_path": f"{ftree}/{s}"} for k, s in targets]}
    check("rustfmt plant: a library first, by manifest path",
          rustfmt_plant_target({"packages": [pkg("crates/vcs/Cargo.toml", (["lib"], "crates/vcs/src/lib.rs")),
                                             pkg("crates/ast/Cargo.toml", (["bin"], "crates/ast/src/main.rs"),
                                                 (["test"], "crates/ast/tests/a.rs"), (["cdylib", "rlib"], "crates/ast/src/lib.rs"))]}, ftree),
          "crates/ast/src/lib.rs")
    check("rustfmt plant: a binary when there is no library",
          rustfmt_plant_target({"packages": [pkg("Cargo.toml", (["bin"], "src/main.rs"), (["test"], "tests/a.rs"))]}, ftree), "src/main.rs")
    check("rustfmt plant: no library or binary", rustfmt_plant_target({"packages": [pkg("Cargo.toml", (["test"], "tests/a.rs"))]}, ftree), None)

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
    panic = ("thread 'main' panicked at crates/shell/benches/memory.rs:249:2:\nassertion `left == right` failed: every idle vproc "
             "holds its task\n  left: 271\n right: 272\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n")
    panic_said = "thread 'main' panicked at crates/shell/benches/memory.rs:249:2: assertion 'left == right' failed: every idle vproc holds its task"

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
          pr["bench_stderr"], ["thread 'main' panicked at crates/shell/benches/memory.rs:249:2:",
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
          mb(None, "-", bex="101", build="   Compiling omp-shell\nerror[E0425]: cannot find value `y`\nerror: could not compile\n", built=False)[:3],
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

    # The bazel-lock row: parse_bazel_lock on what gen-bazel-lock.ts --check prints, against a tree whose
    # MODULE.bazel.lock records three Cargo files, an environment variable and a repository mapping. The
    # stale line's words are Bazel 9.2.0's (SingleExtensionEvalFunction, RepoRecordedInput), as the
    # regeneration check printed them at Cut17 d4db2228; several reasons are joined by commas,
    # and only the first recorded input that differs is named.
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
    # an omp-shell binary, a clippy crate, a platform, a cargo workspace of the rustfmt row and the memory bench.
    fmt_ws = rustfmt_workspaces() or ["Cargo.toml"]
    silent = {("set-root", "omp-shell::zle_pty", "root"), ("clippy", "omp-vfs", "runner"), ("macos", PLATFORM_CRATES, "runner"),
              ("rustfmt", fmt_ws[-1], "runner"), ("membench", MEMBENCH_UNIT, "runner")}
    res = os.path.join(d, "res")
    build = os.path.join(d, "build")
    os.makedirs(res)
    os.makedirs(build)
    target = os.path.join(d, "target")
    meta = {"rust-binaries": {
        "x": {"binary-id": "omp-shell", "binary-path": f"{target}/debug/deps/omp_shell-1"},
        "y": {"binary-id": "omp-shell::zle_pty", "binary-path": f"{target}/debug/deps/zle_pty-1"},
        "z": {"binary-id": "omp-vcs", "binary-path": f"{target}/debug/deps/omp_vcs-1"},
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
    check("summary names the silent unit UNKNOWN", "`omp-shell::zle_pty` (root): UNKNOWN: no result" in out, True)
    check("summary row of the silent unit", "| omp-shell set (root) | **UNKNOWN** | 1 / 0 / 0 / 1 |" in out, True)
    check("summary other rows pass", "| omp-shell set (runner) | **PASS** | 2 / 0 / 0 / 0 |" in out, True)
    check("summary names the silent clippy crate UNKNOWN", "`omp-vfs` (runner): UNKNOWN: no result" in out, True)
    check("summary row of the silent clippy crate",
          "| clippy --tests, every lint a warning, per crate (failed: findings beyond clippy-baseline.txt) | **UNKNOWN** | 5 / 0 / 0 / 1 |" in out, True)
    check("summary row of the silent platform", "| macOS: omp-shell, platform checks | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("summary names the silent rustfmt workspace UNKNOWN", f"`{fmt_ws[-1]}` (runner): UNKNOWN: no result" in out, True)
    check("summary row of the silent rustfmt workspace",
          f"| rustfmt: cargo fmt --check, per cargo workspace | **UNKNOWN** | {len(fmt_ws) - 1} / 0 / 0 / 1 |" in out, True)
    check("summary row of the silent memory bench",
          (f"`{MEMBENCH_UNIT}` (runner): UNKNOWN: no result" in out,
           "| omp-shell memory bench, release (benches/memory.rs: its PASS/MISS targets) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out),
          (True, True))
    # And the same with every unit present passes.
    for row, unit, who in sorted(silent):
        # The root unit's file is silent.json: a later case replaces it under that name.
        name = "silent.json" if row == "set-root" else f"silent-{row}.json"
        json.dump(result(row, unit, who, "PASS", 0, 1, passed=1), open(os.path.join(res, name), "w"))
    rc, out = summary()
    check("summary exit when every unit passed", rc, 0)
    check("summary row of a platform that reported", "| macOS: omp-shell, platform checks | **PASS** | 1 / 0 / 0 / 0 |" in out, True)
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
    open(bad_known, "w").write("set-runner\trunner\tomp-shell\n")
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
    # pipefail` (its defaults.run.shell), then its step that withholds a stale report and the
    # sc-report upload, each only when its own `if:` holds, evaluated as GitHub does for the steps'
    # outcomes. The step ends with the summary's exit, also when a command after the summary fails:
    # a result that cannot be opened stops the summary (2) and the results.json export after it,
    # which must not end the step 1. Each command here writes to files no larger than FILE_CAP_KB
    # (ulimit -f), and its output is read back only whole: output past STEP_OUT_CAP fails the selftest.
    STEP_OUT_CAP = 4 << 20  # bytes of a command's output read back
    FILE_CAP_KB = 64 << 10  # KiB any file a command here writes may reach

    def run_capped(cmd, cwd=None, env=None, merge=False):
        """(the exit, stdout, stderr) of CMD, its files capped at FILE_CAP_KB and its output written to
        files under d, read back whole; output past STEP_OUT_CAP raises. merge: stderr into stdout."""
        fd, out_path = tempfile.mkstemp(prefix="out-", dir=d)
        os.close(fd)
        err_path = out_path + ".err"
        with open(out_path, "wb") as out_f, open(err_path, "wb") as err_f:
            p = subprocess.run(["bash", "--noprofile", "--norc", "-c", f'ulimit -f {FILE_CAP_KB} && exec "$@"', "capped", *cmd],
                               cwd=cwd, env=env, stdout=out_f, stderr=out_f if merge else err_f, check=False)
        texts = []
        for path in (out_path, err_path):
            if os.path.getsize(path) > STEP_OUT_CAP:
                raise RuntimeError(f"{cmd[0]} wrote {os.path.getsize(path):,} bytes to {path}, over the {STEP_OUT_CAP:,}-byte cap")
            with open(path, "rb") as f:
                texts.append(f.read().decode("utf-8", "replace"))
        return p.returncode, texts[0], texts[1]

    def summary_step(field, name=None, uses=None):
        """FIELD of the summary job's step named NAME (or using USES), or "" when it has none."""
        pick = f'select(.name == "{name}")' if name else f'select((.uses // "") | test("{uses}"))'
        got = run_capped(["yq", "-r", f".jobs.summary.steps[] | {pick} | .{field}", WORKFLOW])[1].strip()
        return "" if got in ("", "null") else got

    step_run = summary_step("run", "Summary")
    withhold_run, withhold_if = summary_step("run", "Withhold a stale report"), summary_step("if", "Withhold a stale report")
    upload_if = summary_step("if", uses="upload-artifact")
    check("summary step: the workflow's Summary step, its step that withholds a stale report and sc-report's upload are read",
          ("sc.py summary" in step_run, 'exit "$' in step_run, bool(withhold_run), "steps.summary.outcome" in withhold_if,
           "steps.withhold.outcome" in upload_if), (True, True, True, True, True))

    def step_if(expr, outcomes):
        """EXPR, a step's `if:`, as GitHub evaluates it for the step OUTCOMES ({step id: outcome})."""
        e = expr.replace("${{", "").replace("}}", "").replace("always()", "True").replace("&&", " and ").replace("||", " or ")
        for step, outcome in outcomes.items():
            e = e.replace(f"steps.{step}.outcome", repr(outcome))
        if re.search(r"steps\.|\w+\(", e):
            raise ValueError(f"an if: the selftest cannot evaluate: {expr}")
        return eval(e, {"__builtins__": {}}, {"True": True})  # the workflow's own if:, made literal

    # sc-report is uploaded only when the Summary step passed or the step that withholds a stale
    # report has verified the report and succeeded: never when that step failed, was cancelled or
    # did not run after a Summary step that did not pass.
    check("sc-report: uploaded only after a Summary step that passed, or a report the withholding step verified",
          {(s, w): step_if(upload_if, {"summary": s, "withhold": w})
           for s, w in (("success", "skipped"), ("failure", "success"), ("failure", "failure"), ("failure", "cancelled"),
                        ("cancelled", "cancelled"), ("cancelled", "success"))},
          {("success", "skipped"): True, ("failure", "success"): True, ("failure", "failure"): False,
           ("failure", "cancelled"): False, ("cancelled", "cancelled"): False, ("cancelled", "success"): True})
    tool_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

    # The long case's failures: enough first-seen entries that verdict.json runs past the 4,096
    # characters of an annotation message the runner keeps.
    LONG_FAILURES = 40
    long_failures = [f"planted::a_failing_test_whose_name_fills_the_verdict_{i:03d}" for i in range(LONG_FAILURES)]

    # The step's tool is the real one but for an sc.py that plants one fault. MODE, for `sc.py
    # summary`: summary-raises: it raises after it wrote its verdict (summary_main then exits 2);
    # summary-raises-early: the same, having printed nothing to summary.md, which it leaves read-only;
    # summary-killed: SIGTERM ends it after it wrote its verdict and summary (exit 143);
    # summary-killed-cut: the same, after a multibyte character cut short at summary.md's end;
    # verdict-unwritable: it cannot write its verdict file (ENOSPC), and so exits 1 on a fault with
    # none; summary-short: summary.md takes the summary only up to its exit line (a short write);
    # summary-cut-unseen: summary.md is cut inside its verdict line after the summary exits 0 (a cut
    # the summary did not see, so its verdict file still reads PASS).
    # MODE, for `sc.py publish`: report-readonly: the report directory and its files are read-only;
    # stdout-full: its own standard output is /dev/full (it stages, so a clean pass or fail is
    # unaffected). MODE kill-at-verdict-of: SIGKILL ends `sc.py verdict-of` and the step's shell.
    # SPECS, for `sc.py publish`: (path suffix, mode letter, opens to let pass, kind, bytes): the open
    # after that many raises OSError (raise) or RuntimeError (crash), or writes that many bytes and
    # then fails (short); killself, killall: SIGKILL ends it (killall: the step's shell too); lock,
    # memerr, empty-notice, cut-notice, remove-notice, none-notice: once the file is written, it is made
    # unreadable, memory runs out, or the staged notice is emptied, cut to its first 40 bytes, removed with
    # its digest, or removed with its digest made "none" (as the fallback stages it); wreck: the verdict
    # file is cut after "FAIL", summary.md removed, kill.
    PLANT_TOOL = (
        "import builtins, contextlib, errno, io, os, signal, sys\n"
        "REAL = {real!r}\nMODE = {mode!r}\nSPECS = {specs!r}\n"
        "def real_module():\n"
        "    g = {{'__name__': 'sc_real', '__file__': REAL}}\n"
        "    exec(compile(open(REAL, encoding='utf-8').read(), REAL, 'exec'), g)\n"
        "    return g\n"
        "STEP_SHELL = b'--noprofile\\0--norc\\0-e\\0-o\\0pipefail\\0-c\\0'\n"
        "def kill_step_shells():\n"
        "    pid = os.getppid()\n"
        "    while pid > 1:\n"
        "        try:\n"
        "            with builtins.open('/proc/%d/cmdline' % pid, 'rb') as f:\n"
        "                cmdline = f.read()\n"
        "            with builtins.open('/proc/%d/stat' % pid) as f:\n"
        "                ppid = int(f.read().rsplit(')', 1)[1].split()[1])\n"
        "        except OSError:\n"
        "            break\n"
        "        if STEP_SHELL not in cmdline:\n"
        "            break\n"
        "        os.kill(pid, signal.SIGKILL)\n"
        "        pid = ppid\n"
        "    os.kill(os.getpid(), signal.SIGKILL)\n"
        "class Short:\n"
        "    def __init__(self, f, n):\n"
        "        self.f, self.n = f, n\n"
        "    def __enter__(self):\n"
        "        return self\n"
        "    def __exit__(self, *a):\n"
        "        self.f.close()\n"
        "    def close(self):\n"
        "        self.f.close()\n"
        "    def write(self, s):\n"
        "        self.f.write(s[:max(self.n, 0)])\n"
        "        self.f.flush()\n"
        "        self.n -= len(s)\n"
        "        if self.n < 0:\n"
        "            raise OSError(errno.ENOSPC, 'planted: a short write')\n"
        "        return len(s)\n"
        "class After:\n"
        "    def __init__(self, f, path, kind):\n"
        "        self.f, self.path, self.kind = f, path, kind\n"
        "    def __enter__(self):\n"
        "        return self\n"
        "    def write(self, s):\n"
        "        return self.f.write(s)\n"
        "    def __exit__(self, *a):\n"
        "        self.close()\n"
        "    def close(self):\n"
        "        self.f.close()\n"
        "        if self.kind == 'lock':\n"
        "            os.chmod(self.path, 0)\n"
        "        elif self.kind == 'memerr':\n"
        "            raise MemoryError('planted: memory ran out after ' + self.path)\n"
        "        elif self.kind in ('empty-notice', 'cut-notice', 'remove-notice', 'none-notice'):\n"
        "            stage = os.path.join(os.environ['SC'], 'stage')\n"
        "            notice = os.path.join(stage, 'notice.json')\n"
        "            if self.kind in ('remove-notice', 'none-notice'):\n"
        "                for name in ('notice.json', 'notice.sha256'):\n"
        "                    if os.path.exists(os.path.join(stage, name)):\n"
        "                        os.remove(os.path.join(stage, name))\n"
        "                if self.kind == 'none-notice':\n"
        "                    with builtins.open(os.path.join(stage, 'notice.sha256'), 'w') as f:\n"
        "                        f.write('none\\n')\n"
        "            else:\n"
        "                os.truncate(notice, 0 if self.kind == 'empty-notice' else 40)\n"
        "COUNTS = {{}}\n"
        "def planted_open(path, mode='r', *a, **k):\n"
        "    for i, (suffix, m, skip, kind, n) in enumerate(SPECS):\n"
        "        if str(path).endswith('/' + suffix) and m in mode:\n"
        "            COUNTS[i] = COUNTS.get(i, 0) + 1\n"
        "            if COUNTS[i] == skip + 1:\n"
        "                if kind == 'raise':\n"
        "                    raise OSError(errno.EACCES, 'planted: ' + suffix + ' cannot be opened')\n"
        "                if kind == 'crash':\n"
        "                    raise RuntimeError('planted: a crash at ' + suffix)\n"
        "                if kind == 'killall':\n"
        "                    kill_step_shells()\n"
        "                if kind == 'wreck':\n"
        "                    report = os.path.join(os.environ['SC'], 'report')\n"
        "                    v = os.path.join(report, 'verdict.json')\n"
        "                    with builtins.open(v) as f:\n"
        "                        t = f.read()\n"
        "                    with builtins.open(v, 'w') as f:\n"
        "                        f.write(t[:t.index('\"verdict\":\"FAIL\"') + len('\"verdict\":\"FAIL\"')])\n"
        "                    os.remove(os.path.join(report, 'summary.md'))\n"
        "                    os.kill(os.getpid(), signal.SIGKILL)\n"
        "                if kind == 'killself':\n"
        "                    os.kill(os.getpid(), signal.SIGKILL)\n"
        "                if kind in ('lock', 'memerr', 'empty-notice', 'cut-notice', 'remove-notice', 'none-notice'):\n"
        "                    return After(builtins.open(path, mode, *a, **k), str(path), kind)\n"
        "                return Short(builtins.open(path, mode, *a, **k), n)\n"
        "    return builtins.open(path, mode, *a, **k)\n"
        "cmd = sys.argv[1:2] if __name__ == '__main__' else []\n"
        "OTHER_MODES = ('report-readonly', 'stdout-full', 'kill-at-verdict-of')\n"
        "if cmd == ['publish'] and (SPECS or MODE in OTHER_MODES):\n"
        "    g = real_module()\n"
        "    g['open'] = planted_open\n"
        "    if MODE == 'report-readonly':\n"
        "        report = os.path.join(os.environ['SC'], 'report')\n"
        "        for name in os.listdir(report):\n"
        "            os.chmod(os.path.join(report, name), 0o444)\n"
        "        os.chmod(report, 0o555)\n"
        "    elif MODE == 'stdout-full':\n"
        "        sys.stdout = open('/dev/full', 'w')\n"
        "    g['main'](sys.argv[1:])\n"
        "    sys.exit(0)\n"
        "elif cmd == ['verdict-of'] and MODE == 'kill-at-verdict-of':\n"
        "    kill_step_shells()\n"
        "elif cmd == ['summary'] and MODE and MODE not in OTHER_MODES:\n"
        "    g = real_module()\n"
        "    real_summary = g['cmd_summary']\n"
        "    if MODE == 'verdict-unwritable':\n"
        "        def full_open(path, mode='r', *a, **k):\n"
        "            if path == os.environ['SC_VERDICT'] and 'w' in mode:\n"
        "                raise OSError(errno.ENOSPC, 'No space left on device (planted)')\n"
        "            return builtins.open(path, mode, *a, **k)\n"
        "        g['open'] = full_open\n"
        "    elif MODE == 'summary-short':\n"
        "        class ShortOut:\n"
        "            def write(self, s):\n"
        "                end = s.index('\\n', s.index('**Exit ')) + 1 if '**Exit ' in s else len(s) // 2\n"
        "                sys.__stdout__.write(s[:end])\n"
        "                sys.__stdout__.flush()\n"
        "                raise OSError(errno.ENOSPC, 'planted: a short write to summary.md')\n"
        "            def flush(self):\n"
        "                pass\n"
        "        sys.stdout = ShortOut()\n"
        "    elif MODE == 'summary-cut-unseen':\n"
        "        code = real_summary(*sys.argv[2:])\n"
        "        sys.stdout.flush()\n"
        "        md = os.readlink('/proc/self/fd/1')\n"
        "        with open(md, encoding='utf-8') as f:\n"
        "            cut = f.read().index('sami-checks verdict: `') + 40\n"
        "        os.ftruncate(1, cut)\n"
        "        sys.exit(code)\n"
        "    elif MODE in ('summary-killed', 'summary-killed-cut'):\n"
        "        real_summary(*sys.argv[2:])\n"
        "        sys.stdout.flush()\n"
        "        if MODE == 'summary-killed-cut':\n"
        "            os.write(1, b'\\n\\xe2\\x82')\n"
        "        os.kill(os.getpid(), signal.SIGTERM)\n"
        "    else:\n"
        "        def raising(*a):\n"
        "            if MODE == 'summary-raises-early':\n"
        "                with contextlib.redirect_stdout(io.StringIO()):\n"
        "                    real_summary(*a)\n"
        "                os.chmod(os.readlink('/proc/self/fd/1'), 0o444)\n"
        "            else:\n"
        "                real_summary(*a)\n"
        "            raise RuntimeError('planted: the summary raised after it wrote its verdict')\n"
        "        g['cmd_summary'] = raising\n"
        "    sys.exit(g['summary_main'](sys.argv[2:]))\n"
        "__file__ = REAL\nexec(compile(open(REAL, encoding='utf-8').read(), REAL, 'exec'))\n")

    def text_of(path):
        """PATH whole, or "" when it cannot be read (never /dev/full, which reads without end); one past
        STEP_OUT_CAP fails the selftest."""
        if path == "/dev/full":
            return ""
        try:
            if os.path.getsize(path) > STEP_OUT_CAP:
                raise RuntimeError(f"{path} is past the {STEP_OUT_CAP:,}-byte cap")
            with open(path, "rb") as f:
                return f.read().decode("utf-8", "replace")
        except OSError:
            return ""

    def verdict_of(text, prefix):
        """The verdict of TEXT's first line that starts with PREFIX (its JSON from there, without a
        closing backtick), None when it has none, "unparsed" when it does not parse."""
        line = next((ln for ln in text.splitlines() if ln.startswith(prefix)), None)
        if line is None:
            return None
        body = line[len(prefix):]
        try:
            return json.loads(body.removesuffix("`"))["verdict"]
        except (ValueError, KeyError, TypeError):
            return "unparsed"

    # A `cat` that fails once partway, on the GitHub file the step copies a staged report into (the
    # same file by inode, as a path can name it through a link): summary-partial writes the first
    # five lines of the step summary and fails; output-partial the first 40 bytes of the job's output.
    # Every other cat, and every later one, is the real cat.
    PARTIAL_CAT = ("#!/bin/bash\n"
                   "if [ ! -e {done!r} ] && [ /proc/$$/fd/1 -ef {target!r} ]; then\n"
                   "  : > {done!r}\n"
                   "  {cat!r} \"$@\" | {cut}\n"
                   "  exit 1\n"
                   "fi\n"
                   "exec {cat!r} \"$@\"\n")
    # A `cat` that reads the staged notice cut to its first 40 bytes and leaves the file whole, as a
    # notice cut while the shell reads it and restored before any second read would be (notice-read-cut).
    NOTICE_CAT = ("#!/bin/bash\n"
                  "case \"${{1:-}}\" in */stage/notice.json) exec {head!r} -c 40 \"$1\";; esac\n"
                  "exec {cat!r} \"$@\"\n")
    # The step's own standard output from its publication on (the line that starts it, PUBLISH_FROM):
    # full, /dev/full; broken-pipe, a pipe no one reads (as when the runner's reader is gone).
    PUBLISH_FROM = 'rm -f "$SC/stage/published"'
    SHELL_STDOUT = {"full": "exec 1>/dev/full\n",
                    "broken-pipe": "mkfifo {fifo!r}; exec 3<>{fifo!r}; exec 1>{fifo!r}; exec 3<&-; rm -f {fifo!r}\n"}

    def run_step(planted, dangling=False, unwritable=None, long=False, plant=None, commit="selftest", specs=(),
                 outcome=None, before_withhold=None, fail_text=None, cat_plant=None, shell_stdout=None):
        """What each reader of the Summary step sees, on a private copy of the passing results with
        planted {unit: FAIL or UNKNOWN}: the step's exit (rc), its output (out), the report's
        verdict.json and summary.md as the step left them, the step summary (ss), the notices, the
        job's output, and what sc-report uploads (uploaded, up_verdict: its verdict.json's verdict,
        up_md: its summary.md's verdict line's verdict, withheld: the files the withholding step moved).
        unwritable: output (the job's output), step-summary or results-json cannot be written. plant
        and specs: PLANT_TOOL's MODE and SPECS. long: a unit of set-runner fails LONG_FAILURES tests
        that the previous cut's report (the passing results) passed, so each is first seen and the
        verdict's whole form runs past the runner's cut. commit: SC_COMMIT. outcome: the Summary step's
        outcome when not its exit's (cancelled). before_withhold: md-unreadable (summary.md cannot be
        read by the withholding step) or no-verdict (verdict.json is {} and summary.md a heading).
        fail_text: set-runner's unit fails with this failure. cat_plant: summary-partial or
        output-partial (PARTIAL_CAT), or notice-read-cut (NOTICE_CAT). shell_stdout: full or broken-pipe
        (SHELL_STDOUT)."""
        w = tempfile.mkdtemp(prefix="step-run-", dir=d)
        if plant or specs:
            real = os.path.join(tool_root, ".github", "sami-checks")
            tool = os.path.join(w, "tool-of-a-plant", ".github", "sami-checks")
            os.makedirs(tool)
            for n in os.listdir(real):
                if n != "sc.py":
                    os.symlink(os.path.join(real, n), os.path.join(tool, n))
            with open(os.path.join(tool, "sc.py"), "w") as f:
                f.write(PLANT_TOOL.format(real=os.path.join(real, "sc.py"), mode=plant, specs=list(specs)))
            os.symlink(os.path.join(w, "tool-of-a-plant"), os.path.join(w, "tool"))
        else:
            os.symlink(tool_root, os.path.join(w, "tool"))
        sc_dir = os.path.join(w, "sc")
        report = os.path.join(sc_dir, "report")
        shutil.copytree(res, os.path.join(sc_dir, "results"))
        shutil.copytree(build, os.path.join(sc_dir, "build"))
        previous = os.path.join(w, "previous")
        if long:
            os.makedirs(previous)
            with open(os.path.join(previous, "results.json"), "w") as f:
                json.dump(load_results(res), f)
            with open(os.path.join(sc_dir, "results", os.path.basename(paths[set_a])), "w") as f:
                json.dump(result(*set_a, "FAIL", 101, 1, failed=LONG_FAILURES, failures=long_failures), f)
        if fail_text:
            with open(os.path.join(sc_dir, "results", os.path.basename(paths[set_a])), "w") as f:
                json.dump(result(*set_a, "FAIL", 101, 1, failed=1, failures=[fail_text]), f)
        for k, s in planted.items():
            with open(os.path.join(sc_dir, "results", os.path.basename(paths[k])), "w") as f:
                json.dump(planted_unit(k, s), f)
        if dangling:
            os.symlink(os.path.join(w, "gone.json"), os.path.join(sc_dir, "results", "unreadable.json"))
        if unwritable == "results-json":
            os.makedirs(os.path.join(report, "results.json"))
        step_summary = "/dev/full" if unwritable == "step-summary" else os.path.join(w, "step-summary.md")
        env = dict(os.environ, SC=sc_dir, SC_VERDICT=os.path.join(report, "verdict.json"),
                   GITHUB_STEP_SUMMARY=step_summary,
                   GITHUB_OUTPUT="/dev/full" if unwritable == "output" else os.path.join(w, "output"),
                   SC_PLATFORMS="", SC_SILENT="", SC_PLANT="", SC_COMMIT=commit, SC_ROWS="set-runner,checkts",
                   SC_RUST_TESTS="rust_test=success rust_test_macos=success", SC_PREVIOUS=previous if long else "")
        if cat_plant:
            bin_dir = os.path.join(w, "bin")
            os.makedirs(bin_dir)
            with open(os.path.join(bin_dir, "cat"), "w") as f:
                if cat_plant == "notice-read-cut":
                    f.write(NOTICE_CAT.format(head=shutil.which("head"), cat=shutil.which("cat")))
                else:
                    f.write(PARTIAL_CAT.format(done=os.path.join(w, "partial-done"), cat=shutil.which("cat"),
                                               target=step_summary if cat_plant == "summary-partial" else env["GITHUB_OUTPUT"],
                                               cut="head -n 5" if cat_plant == "summary-partial" else "head -c 40"))
            os.chmod(os.path.join(bin_dir, "cat"), 0o755)
            env["PATH"] = bin_dir + os.pathsep + env.get("PATH", "")
        script = step_run
        if shell_stdout:
            at = script.index(PUBLISH_FROM)
            script = script[:at] + SHELL_STDOUT[shell_stdout].format(fifo=os.path.join(w, "stdout-fifo")) + script[at:]
        rc, out, _ = run_capped(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], cwd=w, env=env,
                                merge=True)
        got = {"rc": rc, "verdict_file": text_of(env["SC_VERDICT"]), "md": text_of(os.path.join(report, "summary.md")),
               "ss": text_of(step_summary), "output": text_of(env["GITHUB_OUTPUT"])}
        # The withholding step and the upload, each under its own if:.
        outcomes = {"summary": outcome or ("success" if rc == 0 else "failure"), "withhold": "skipped"}
        if before_withhold == "md-unreadable":
            os.chmod(os.path.join(report, "summary.md"), 0)
        if before_withhold == "no-verdict":
            with open(os.path.join(report, "verdict.json"), "w") as f:
                f.write("{}\n")
            with open(os.path.join(report, "summary.md"), "w") as f:
                f.write("## a heading and nothing else\n")
        if withhold_run and step_if(withhold_if, outcomes):
            held, held_out, _ = run_capped(["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", withhold_run],
                                           cwd=w, env=env, merge=True)
            outcomes["withhold"] = "success" if held == 0 else "failure"
            out += held_out
        uploaded = step_if(upload_if, outcomes)
        withheld = os.path.join(sc_dir, "withheld")
        got.update(out=out, uploaded=uploaded, withheld=sorted(os.listdir(withheld)) if os.path.isdir(withheld) else [])
        up_verdict = text_of(env["SC_VERDICT"]) if uploaded else ""
        got["up_verdict"] = verdict_of(up_verdict, "") if up_verdict else None
        got["up_md"] = verdict_of(text_of(os.path.join(report, "summary.md")), "sami-checks verdict: `") if uploaded else None
        notices = [ln.split("::", 2)[2] for ln in out.splitlines() if ln.startswith("::notice title=sami-checks verdict::")]
        got.update(notices=len(notices), notice=notices[0] if notices else "",
                   notice_verdict=verdict_of(notices[0], "") if notices else None,
                   ss_verdict=verdict_of(got["ss"], "sami-checks verdict: `"),
                   output_verdict=verdict_of(got["output"], "verdict="))
        # The planted modes leave files and directories read-only; the selftest's directory is removed whole.
        for root, dirs, files in os.walk(w):
            for n in dirs + files:
                if not os.path.islink(os.path.join(root, n)):
                    os.chmod(os.path.join(root, n), 0o755)
        return got

    # Each case is a step of its own on its own copy, so they run side by side (4 at a time, the
    # runner's cores). A case is (planted, then run_step's keywords).
    planted_exit({})
    fault = {set_a: "FAIL"}
    step_cases = {"pass": ({}, {}), "fail": (fault, {}), "unknown": ({ck: "UNKNOWN"}, {}),
                  "fail and unknown": ({set_a: "FAIL", ck: "UNKNOWN"}, {}), "dangling": ({}, {"dangling": True}),
                  "long": ({}, {"long": True})}
    for what in ("results-json", "step-summary", "output"):
        step_cases[what] = ({}, {"unwritable": what})
        step_cases[what + ", a fault"] = (fault, {"unwritable": what})
    publish_faults = {
        "notice-unwritable": [("stage/notice.json", "w", 0, "raise", 0)],
        "notice-unreadable": [("stage/notice.json", "r", 0, "raise", 0)],
        "verdict-unreadable": [("report/verdict.json", "r", 1, "raise", 0)],
        "stage-crash": [("stage/notice.json", "w", 0, "crash", 0)],
    }
    for what, specs in publish_faults.items():
        step_cases[what] = ({}, {"specs": specs})
    step_cases["notice-unwritable, a fault"] = (fault, {"specs": publish_faults["notice-unwritable"]})
    step_cases["stage-crash, a fault"] = (fault, {"specs": publish_faults["stage-crash"]})
    # The fallback (a notice it cannot stage) cannot write summary.md, or crashes there.
    step_cases["summary-unwritable in the fallback"] = ({}, {"specs": publish_faults["notice-unwritable"]
                                                               + [("report/summary.md", "w", 0, "raise", 0)]})
    fallback_crash = publish_faults["notice-unwritable"] + [("report/summary.md", "w", 0, "crash", 0)]
    step_cases["fallback-crash"] = ({}, {"specs": fallback_crash})
    step_cases["fallback-crash, a fault"] = (fault, {"specs": fallback_crash})
    step_cases["md-read-crash, a fault"] = (fault, {"specs": [("report/summary.md", "r", 0, "crash", 0)]})
    # The shell copies the staged reports into GitHub's files: a copy that fails partway.
    for what in ("summary-partial", "output-partial"):
        step_cases[what] = ({}, {"cat_plant": what})
    # sc.py publish ends without a publication the shell can stand by: its marker cannot be written,
    # or read; memory runs out after it; it is killed at it (alone, or with the step's shell).
    for what, spec in (("status-unwritable", ("stage/published", "w", 0, "raise", 0)),
                       ("marker-unreadable", ("stage/published", "w", 0, "lock", 0)),
                       ("memory-error after the marker", ("stage/published", "w", 0, "memerr", 0)),
                       ("killed at the marker", ("stage/published", "w", 0, "killself", 0)),
                       ("killed with the shell at the marker", ("stage/published", "w", 0, "killall", 0))):
        step_cases[what] = ({}, {"specs": [spec]})
        step_cases[what + ", a fault"] = (fault, {"specs": [spec]})
    # The step's recovery reads the verdict as sc.py publish does: a verdict.json cut after "FAIL"
    # with no summary.md is no verdict; a summary that exited 1 with no verdict file and an Exit 1
    # (FAIL) summary.md found a fault.
    step_cases["truncated verdict and no summary.md, a fault"] = (fault, {"specs": [("stage/published", "w", 0, "wreck", 0)]})
    step_cases["Markdown-only FAIL, killed at the marker"] = (fault, {"plant": "verdict-unwritable",
                                                                      "specs": [("stage/published", "w", 0, "killself", 0)]})
    # The publisher's own standard output plays no part on a clean pass or fail: it stages, and the
    # shell writes the notice.
    step_cases["publisher's stdout full"] = ({}, {"plant": "stdout-full"})
    step_cases["publisher's stdout full, a fault"] = (fault, {"plant": "stdout-full"})
    # The shell cannot write the notice (its standard output is full, or a pipe no one reads), or the
    # staged notice was emptied after the marker: no publication, so the reason alone.
    for what, kw in (("notice write fails, shell stdout full", {"shell_stdout": "full"}),
                     ("notice write fails, shell stdout a broken pipe", {"shell_stdout": "broken-pipe"}),
                     ("staged notice emptied", {"specs": [("stage/published", "w", 0, "empty-notice", 0)]}),
                     ("staged notice cut to 40 bytes", {"specs": [("stage/published", "w", 0, "cut-notice", 0)]})):
        step_cases[what] = ({}, kw)
        step_cases[what + ", a fault"] = (fault, kw)
    # A staged notice gone after the marker, with its digest (any verdict: the digest is always staged,
    # so this is never the fallback's no-notice), or with a digest of "none" on a PASS: no publication.
    # The shell reads the notice cut while the file stays whole: it hashes what it read, not the file.
    for what, kw in (("staged notice removed", {"specs": [("stage/published", "w", 0, "remove-notice", 0)]}),
                     ("notice read cut, file whole", {"cat_plant": "notice-read-cut"})):
        step_cases[what] = ({}, kw)
        step_cases[what + ", a fault"] = (fault, kw)
        step_cases[what + ", unknown"] = ({ck: "UNKNOWN"}, kw)
    step_cases["staged notice made none"] = ({}, {"specs": [("stage/published", "w", 0, "none-notice", 0)]})
    # The recovery clears GitHub's files before anything else: a job output cut partway, and then a
    # shell whose standard output is full (its recovery's own messages fail), or that is killed
    # while sc.py verdict-of runs.
    step_cases["output-partial, shell stdout full"] = ({}, {"cat_plant": "output-partial", "shell_stdout": "full"})
    step_cases["output-partial, killed at verdict-of"] = ({}, {"cat_plant": "output-partial", "plant": "kill-at-verdict-of"})
    step_cases["no verdict in the report, fail"] = (fault, {"before_withhold": "no-verdict"})
    step_cases["report-readonly"] = ({}, {"plant": "report-readonly"})
    for mode in ("summary-raises", "summary-killed", "summary-short", "summary-cut-unseen"):
        step_cases[mode] = ({}, {"plant": mode})
    for mode in ("summary-raises", "summary-killed", "summary-killed-cut", "summary-raises-early", "verdict-unwritable"):
        step_cases[mode + ", a fault"] = (fault, {"plant": mode})
    step_cases["cancelled after a pass"] = ({}, {"outcome": "cancelled"})
    step_cases["fail, summary.md unreadable to the withholding step"] = (fault, {"before_withhold": "md-unreadable"})
    step_cases["fail with a PASS verdict in a failure's text"] = ({}, {"fail_text": 'planted::expected {"verdict":"PASS"}'})
    step_cases["fail, summary.md past 1 MiB"] = ({}, {"fail_text": "planted::" + "x" * 1_100_000})
    import concurrent.futures
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        ran = dict(zip(step_cases, pool.map(lambda a: run_step(a[0], **a[1]), step_cases.values())))
    check("summary step: the step ends with the summary's exit", {k: ran[k]["rc"] for k in ("pass", "fail", "unknown", "fail and unknown")},
          {"pass": 0, "fail": 1, "unknown": 2, "fail and unknown": 1})
    r = ran["dangling"]
    check("summary step: a result that cannot be opened ends the step 2, also after the results.json export fails",
          (r["rc"], "UNKNOWN: the summary stopped before its verdict" in r["out"], "results.json" in r["out"]), (2, True, True))

    def readers(k):
        """What each reader of step case K sees: (the exit, the verdict of sc-report's verdict.json, the
        notices written, the notice's verdict, the step summary's verdict line's, the job output's, and
        the verdict line's of sc-report's summary.md)."""
        r = ran[k]
        return (r["rc"], r["up_verdict"], r["notices"], r["notice_verdict"], r["ss_verdict"], r["output_verdict"], r["up_md"])

    # Every reader agrees on one verdict, or reads none. sc.py publish stages every report
    # (verdict.json, summary.md, the notice, the step summary's text, the job's output), reads each back
    # and checks they agree, or stages the reason alone: UNKNOWN, or FAIL when the summary found a
    # fault (its verdict file reads FAIL, or it exited 1 with no verdict file and its summary's Exit 1
    # (FAIL) line), with no notice and no job output. It writes nothing GitHub reads: the shell copies
    # the staged step summary and job output, then writes the notice, only once the publisher's marker
    # and its exit agree; otherwise the shell publishes the reason alone, FAIL or UNKNOWN by the same
    # rule (sc.py verdict-of). sc-report never uploads a verdict.json or summary.md that reads PASS, or
    # no verdict, after a Summary step that did not pass.
    want = {
        "pass": (0, "PASS", 1, "PASS", "PASS", "PASS", "PASS"),
        "results-json": (2, "UNKNOWN", 1, "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"),
        "results-json, a fault": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        # The shell cannot write the step summary, or the job's output: the reason alone, from the
        # shell; a verdict.json and summary.md that read PASS are withheld.
        "step-summary": (2, None, 0, None, None, None, None),
        "step-summary, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "output": (2, None, 0, None, None, None, None),
        "output, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "summary-partial": (2, None, 0, None, None, None, None),
        "output-partial": (2, None, 0, None, None, None, None),
        "notice-unwritable": (2, "UNKNOWN", 0, None, "UNKNOWN", None, "UNKNOWN"),
        "notice-unwritable, a fault": (1, "FAIL", 0, None, "FAIL", None, "FAIL"),
        "notice-unreadable": (2, "UNKNOWN", 0, None, "UNKNOWN", None, "UNKNOWN"),
        "verdict-unreadable": (2, "UNKNOWN", 0, None, "UNKNOWN", None, "UNKNOWN"),
        "stage-crash": (2, "UNKNOWN", 0, None, "UNKNOWN", None, "UNKNOWN"),
        "stage-crash, a fault": (1, "FAIL", 0, None, "FAIL", None, "FAIL"),
        # summary.md cannot be written in the fallback: it is removed, and the reason is the step summary.
        "summary-unwritable in the fallback": (2, "UNKNOWN", 0, None, "UNKNOWN", None, None),
        # The fallback crashes: the reason alone, from the shell; the stale summary.md is withheld.
        "fallback-crash": (2, "UNKNOWN", 0, None, None, None, None),
        "fallback-crash, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        # Nothing in the report can be rewritten or removed, and so neither moved: no upload.
        "report-readonly": (2, None, 0, None, "UNKNOWN", None, None),
        "summary-raises": (2, "UNKNOWN", 1, "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"),
        "summary-killed": (2, "UNKNOWN", 1, "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"),
        # summary.md took the summary only up to its PASS exit line, and the verdict file reads UNKNOWN.
        "summary-short": (2, "UNKNOWN", 1, "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"),
        # summary.md cut inside its verdict line, unseen by the summary, whose verdict file reads PASS.
        "summary-cut-unseen": (2, "UNKNOWN", 1, "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"),
        "summary-raises, a fault": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        "summary-killed, a fault": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        "summary-killed-cut, a fault": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        # summary.md is empty and cannot be repaired: it is removed, and the FAIL stands.
        "summary-raises-early, a fault": (1, "FAIL", 0, None, "FAIL", None, None),
        "verdict-unwritable, a fault": (1, None, 0, None, "FAIL", None, "FAIL"),
        # The verdict file and summary.md that read PASS are withheld; results.json is uploaded.
        "cancelled after a pass": (0, None, 1, "PASS", "PASS", "PASS", None),
        # The withholding step cannot read summary.md, so it cannot verify the report: no upload.
        "fail, summary.md unreadable to the withholding step": (1, None, 1, "FAIL", "FAIL", "FAIL", None),
        "fail with a PASS verdict in a failure's text": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        "fail, summary.md past 1 MiB": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        # No publication the shell can stand by: the reason alone, from the shell, under the FAIL the
        # summary found, else as UNKNOWN; nothing GitHub reads holds the staged reports.
        "status-unwritable": (2, None, 0, None, None, None, None),
        "status-unwritable, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "marker-unreadable": (2, None, 0, None, None, None, None),
        "marker-unreadable, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "memory-error after the marker": (2, None, 0, None, None, None, None),
        "memory-error after the marker, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "killed at the marker": (2, None, 0, None, None, None, None),
        "killed at the marker, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        # The step's shell is killed too (-9): GitHub's files are as the step found them, empty.
        "killed with the shell at the marker": (-9, None, 0, None, None, None, None),
        "killed with the shell at the marker, a fault": (-9, "FAIL", 0, None, None, None, "FAIL"),
        "truncated verdict and no summary.md, a fault": (2, None, 0, None, None, None, None),
        "Markdown-only FAIL, killed at the marker": (1, None, 0, None, None, None, "FAIL"),
        "publisher's stdout full": (0, "PASS", 1, "PASS", "PASS", "PASS", "PASS"),
        "publisher's stdout full, a fault": (1, "FAIL", 1, "FAIL", "FAIL", "FAIL", "FAIL"),
        # A crash before anything but the verdict file was read keeps the FAIL it reads.
        "md-read-crash, a fault": (1, "FAIL", 0, None, "FAIL", None, "FAIL"),
        # A verdict.json and summary.md that carry no verdict are withheld too.
        "no verdict in the report, fail": (1, None, 1, "FAIL", "FAIL", "FAIL", None),
        "notice write fails, shell stdout full": (2, None, 0, None, None, None, None),
        "notice write fails, shell stdout full, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "notice write fails, shell stdout a broken pipe": (2, None, 0, None, None, None, None),
        "notice write fails, shell stdout a broken pipe, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "staged notice emptied": (2, None, 0, None, None, None, None),
        "staged notice emptied, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "staged notice cut to 40 bytes": (2, None, 0, None, None, None, None),
        "staged notice cut to 40 bytes, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "staged notice removed": (2, None, 0, None, None, None, None),
        "staged notice removed, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "staged notice removed, unknown": (2, "UNKNOWN", 0, None, None, None, "UNKNOWN"),
        "notice read cut, file whole": (2, None, 0, None, None, None, None),
        "notice read cut, file whole, a fault": (1, "FAIL", 0, None, None, None, "FAIL"),
        "notice read cut, file whole, unknown": (2, "UNKNOWN", 0, None, None, None, "UNKNOWN"),
        "staged notice made none": (2, None, 0, None, None, None, None),
        "output-partial, shell stdout full": (2, None, 0, None, None, None, None),
        # The step's shell is killed after the recovery cleared GitHub's files: they stay empty.
        "output-partial, killed at verdict-of": (-9, None, 0, None, None, None, None),
    }
    check("summary step: every reader agrees on one verdict, or reads none", {k: readers(k) for k in want}, want)
    check("summary step: what sc-report uploads, and what the withholding step moved",
          {k: (ran[k]["uploaded"], ran[k]["withheld"]) for k in ("pass", "cancelled after a pass", "fallback-crash",
                                                                 "report-readonly", "fail with a PASS verdict in a failure's text",
                                                                 "fail, summary.md unreadable to the withholding step",
                                                                 "no verdict in the report, fail", "killed at the marker",
                                                                 "killed with the shell at the marker",
                                                                 "truncated verdict and no summary.md, a fault")},
          {"pass": (True, []), "cancelled after a pass": (True, ["summary.md", "verdict.json"]),
           "fallback-crash": (True, ["summary.md"]), "report-readonly": (False, []),
           "fail with a PASS verdict in a failure's text": (True, []),
           "fail, summary.md unreadable to the withholding step": (False, []),
           "no verdict in the report, fail": (True, ["summary.md", "verdict.json"]),
           "killed at the marker": (True, ["summary.md", "verdict.json"]),
           "killed with the shell at the marker": (True, ["summary.md", "verdict.json"]),
           "truncated verdict and no summary.md, a fault": (True, ["verdict.json"])})
    # The reason is named, a pass made UNKNOWN says every row passed, and a fault found stands.
    check("summary step: a report the step cannot write turns a pass into UNKNOWN, naming it, in summary.md",
          ("**Exit 2 (UNKNOWN)**: every row that ran passed, but" in ran["results-json"]["md"],
           "**Exit 0 (PASS)**" in ran["results-json"]["md"],
           "::error title=sami-checks summary::UNKNOWN: " in ran["results-json"]["out"]), (True, False, True))
    check("summary step: a job output or step summary the shell cannot write is named in the step summary",
          {k: ("**Exit 0 (PASS)**" in ran[k]["ss"], "the staged step summary or job output could not be published" in ran[k]["ss"])
           for k in ("output", "summary-partial", "output-partial")},
          {k: (False, True) for k in ("output", "summary-partial", "output-partial")})
    check("summary step: a job output or step summary the shell cannot write is named in the step's output",
          {k: "::error title=sami-checks summary::UNKNOWN: the staged step summary or job output could not be published"
              in ran[k]["out"] for k in ("step-summary", "output", "summary-partial", "output-partial")},
          {k: True for k in ("step-summary", "output", "summary-partial", "output-partial")})
    check("summary step: a notice the shell cannot write, or an emptied one, is named in the step summary",
          {k: ("**Exit 2 (UNKNOWN)**" in ran[k]["ss"], "notice" in ran[k]["ss"])
           for k in ("notice write fails, shell stdout full", "notice write fails, shell stdout a broken pipe",
                     "staged notice emptied", "staged notice cut to 40 bytes", "staged notice removed",
                     "notice read cut, file whole", "staged notice made none")},
          {k: (True, True) for k in ("notice write fails, shell stdout full", "notice write fails, shell stdout a broken pipe",
                                     "staged notice emptied", "staged notice cut to 40 bytes", "staged notice removed",
                                     "notice read cut, file whole", "staged notice made none")})
    check("summary step: the faults above are named",
          ("planted: a crash at stage/notice.json" in ran["stage-crash"]["out"],
           "sc.py publish did not finish" in ran["fallback-crash"]["out"],
           "outside its contract" in ran["summary-raises"]["out"], "exit 143" in ran["summary-killed"]["out"],
           "the fault it found stands" in ran["summary-raises, a fault"]["out"],
           "the fault it found stands" in ran["verdict-unwritable, a fault"]["out"],
           "the fault it found stands" in ran["summary-raises-early, a fault"]["out"],
           "**Exit 1 (FAIL)**" in ran["summary-killed, a fault"]["ss"],
           "**Exit 1 (FAIL)**" in ran["summary-killed-cut, a fault"]["ss"],
           "**Exit 0 (PASS)**" in ran["summary-short"]["ss"]),
          (True, True, True, True, True, True, True, True, True, False))
    # The step's own recovery, when sc.py publish did not finish, names it and keeps a FAIL found.
    unfinished = ("status-unwritable", "marker-unreadable", "memory-error after the marker", "killed at the marker")
    check("summary step: a publication that did not finish is named, and a FAIL found stands in the step summary",
          {k: ("sc.py publish did not finish" in ran[k]["out"], "**Exit 1 (FAIL)**" in ran[k]["ss"],
               "**Exit 2 (UNKNOWN)**" in ran[k]["ss"])
           for k in unfinished + tuple(f"{u}, a fault" for u in unfinished)
           + ("fallback-crash, a fault", "Markdown-only FAIL, killed at the marker", "truncated verdict and no summary.md, a fault")},
          {**{k: (True, False, True) for k in unfinished},
           **{f"{u}, a fault": (True, True, False) for u in unfinished}, "fallback-crash, a fault": (True, True, False),
           "Markdown-only FAIL, killed at the marker": (True, True, False),
           "truncated verdict and no summary.md, a fault": (True, False, True)})
    # The reason alone after a fault found keeps the summary's body under it (its failures).
    check("summary step: the reason alone after a fault found keeps the summary's body",
          ("## sami checks of" in ran["notice-unwritable, a fault"]["ss"],
           "planted::fault" in ran["notice-unwritable, a fault"]["ss"]), (True, True))
    # A summary.md past 1 MiB reaches the step summary cut under it, through the staging's own check.
    big = ran["fail, summary.md past 1 MiB"]
    check("summary step: a summary.md past 1 MiB is published cut under the runner's limit, naming where the rest is",
          (len(big["md"].encode()) > 1 << 20, 0 < len(big["ss"].encode()) <= 1 << 20, "sc-report" in big["ss"]),
          (True, True, True))
    # GitHub's destinations are bounded: the job's output carries the notice's fields (a job output is
    # limited to 1 MB), and a step summary over STEP_SUMMARY_LIMIT bytes (the runner attaches none
    # over 1 MiB) keeps its verdict as the notice's fields, says where the rest is, and is cut there.
    check("summary step: the job's output is the notice's fields, also for a verdict past the notice's cut",
          {k: ran[k]["output"] == f"verdict={ran[k]['notice']}\n" for k in ("pass", "long", "fail")},
          {"pass": True, "long": True, "fail": True})
    bound = globals().get("step_summary_text")
    long_md, long_rec = ran["long"]["md"], json.loads(ran["long"]["verdict_file"] or "{}")
    cut = bound(long_md, long_rec, 3000) if bound else ""
    check("summary step: a step summary past its bound keeps its verdict and exit line, says where the rest is, and fits",
          (bound(long_md, long_rec, 10 << 20) == long_md if bound else None, len(cut.encode()) <= 3000,
           verdict_of(cut, "sami-checks verdict: `"), "**Exit 1 (FAIL)**" in cut, "sc-report" in cut),
          (True, True, "FAIL", True, True))
    # sc.py verdict-of reads the verdict as sc.py publish does, also when summary.md's exit line comes
    # after a verdict line of more than 8 MiB (as the summary writes them) and there is no verdict file.
    big_sc = tempfile.mkdtemp(prefix="big-md-", dir=d)
    os.makedirs(os.path.join(big_sc, "report"))
    with open(os.path.join(big_sc, "report", "summary.md"), "w") as f:
        f.write('sami-checks verdict: `{"commit":"c","verdict":"FAIL","rows":{},"pad":"' + "x" * (8 << 20) + '"}`\n\n'
                "**Exit 1 (FAIL)**: it found a fault: these rows read FAIL: `set-runner`.\n")
    v_rc, v_out, _ = run_capped([sys.executable, os.path.abspath(__file__), "verdict-of", "1", big_sc])
    p_rc, _, _ = run_capped([sys.executable, os.path.abspath(__file__), "publish", "1", big_sc])
    check("verdict-of: a summary.md whose exit line follows a verdict line past 8 MiB reads FAIL, as sc.py publish reads it",
          (v_rc, v_out, p_rc), (0, "FAIL\n", 11))
    # A notice past the runner's cut (a PASS notice made 4,097 characters by a long commit) is not
    # staged: the step publishes the reason alone, named once.
    over = run_step({}, commit="selftest" + "x" * (4097 - len(ran["pass"]["notice"])))
    check("summary step: a notice past the runner's cut is not published, and the reason is named once",
          ((over["rc"], over["up_verdict"], over["notices"], over["ss_verdict"], over["output_verdict"]),
           over["out"].count("the verdict notice is 4,097 characters, over the 4,096 characters"),
           "could not be read back" in over["out"]),
          ((2, "UNKNOWN", 0, "UNKNOWN", None), 1, False))
    # The runner keeps the first 4,096 characters of an annotation message (actions/runner
    # src/Runner.Worker/ExecutionContext.cs:143 and 810-812 at 55f52e57), and a cut notice does not
    # parse. A verdict whose whole form is longer still makes a notice within the cut, holding
    # verdict.json's commit, verdict, subset and rows (the rows are what the runner-retry decider
    # reads); the whole verdict stays in verdict.json and the step summary.
    r = ran["long"]
    whole, notice = r["verdict_file"], r["notice"]
    rec = json.loads(whole) if whole else {}
    try:
        said = json.loads(notice[:4096])
    except ValueError:
        said = None
    check("summary step: a verdict past the runner's 4,096-character cut makes a notice within it that reads the "
          "verdict's commit, verdict, subset and rows, and the step summary keeps the whole verdict",
          (r["rc"], len(whole) > 4096, len(rec.get("first_seen") or []) >= LONG_FAILURES, len(notice) <= 4096, said,
           f"sami-checks verdict: `{whole.strip()}`" in r["ss"]),
          (1, True, True, True, {k: rec.get(k) for k in ("commit", "verdict", "subset", "rows")}, True))
    # A unit two jobs reported is UNKNOWN.
    json.dump(result("checkts", "check:ts", "runner", "PASS", 0, 1, passed=1), open(os.path.join(res, "dup.json"), "w"))
    rc, out = summary()
    check("summary with a unit reported twice", (rc, "two jobs reported this unit" in out), (2, True))
    os.remove(os.path.join(res, "dup.json"))
    # A test that skipped itself as the runner's user and passed as root is covered; one that
    # skipped itself as both users is not.
    def nx(who, skipped, passed):
        return dict(result("builtins", "omp-builtins", who, "UNKNOWN" if skipped else "PASS", 0, 1, passed=len(passed),
                           tests=[(n, 1.0) for n in passed + skipped], self_skipped=skipped), skip_only=bool(skipped))
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"] == "builtins":
            os.remove(os.path.join(res, f))
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    rc, out = summary()
    check("a self-skip covered by root", ("| omp-builtins, nextest default profile | **PASS** |" in out, rc), (True, 0))
    json.dump(nx("root", ["c"], ["a"]), open(os.path.join(res, "b-root.json"), "w"))
    rc, out = summary()
    check("a self-skip as both users", ("| omp-builtins, nextest default profile | **UNKNOWN** |" in out, rc), (True, 2))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    # A partial pass is a pass, listed with its reason.
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if (r["row"], r["unit"], r["who"]) == ("workspace", "part 1/2", "runner"):
            os.remove(os.path.join(res, f))
    json.dump(result("workspace", "part 1/2", "runner", "PASS", 0, 1, passed=1, tests=[("p::cow", 1.0)],
                     partial=[("p::cow", 6, "tmpfs rows")]), open(os.path.join(res, "ws.json"), "w"))
    rc, out = summary()
    check("a partial pass in the summary", ("| workspace, nextest (not omp-shell, omp-builtins) | **PASS** |" in out,
          "`part 1/2` (runner): `p::cow`: partial: 6 sub-cases skipped (tmpfs rows)" in out, rc), (True, True, 0))
    # The known-failure list: a failure it names reads KNOWN, one it does not is NEW, and an entry
    # whose test passed is listed for removal and fails the summary.
    json.dump(result("set-runner", "omp-shell::zle_pty", "runner", "FAIL", 101, 1, passed=1, failed=1,
                     failures=["k"], tests=[("k", 1.0), ("p", 1.0)]),
              open(os.path.join(res, "zle-runner.json"), "w"))
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if (r["row"], r["unit"], r["who"]) == ("set-runner", "omp-shell::zle_pty", "runner") and f != "zle-runner.json":
            os.remove(os.path.join(res, f))
    rc, out = summary()
    check("an unlisted failure is NEW", ("FAILED `k`: **NEW**" in out, "| omp-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
    rc, out = summary()
    check("a listed failure is KNOWN", ("FAILED `k`: KNOWN (the host's zsh)" in out, "| omp-shell set (runner) | **KNOWN** |" in out, rc), (True, True, 0))
    # A damaged report (parse_junit's damaged: bytes that are not UTF-8, read as U+FFFD) reads FAIL with
    # a failure the list does not name, each byte named; with every failure known it reads UNKNOWN, not
    # KNOWN: a case its damage hid may have failed.
    ca9 = paths[("ts-ca", f"shard 9/{CODING_AGENT_SHARDS}", "runner")]
    ca_title = next(t for t, k in ROWS if k == "ts-ca")
    json.dump(damaged_fail, open(ca9, "w"))
    rc, out = summary()
    check("summary: a damaged report with a failure the list does not name reads FAIL, each byte named",
          (f"| {ca_title} | **FAIL** |" in out, "FAILED `pic::f`: **NEW**" in out,
           f"- **{ca_title}** `shard 9/{CODING_AGENT_SHARDS}` (runner): FAIL: {bytes_note}" in out, rc), (True, True, True, 1))
    open(known_file, "a").write("ts-ca\trunner\t*\tpic::f\tthe report's own\n")
    rc, out = summary()
    check("summary: a damaged report whose every failure is known reads UNKNOWN, not KNOWN",
          (f"| {ca_title} | **UNKNOWN** |" in out, f"`shard 9/{CODING_AGENT_SHARDS}` (runner): UNKNOWN: every failure is "
           f"known, but {bytes_note}; a case its damage hid may have failed" in out, rc), (True, True, 2))
    json.dump(result("ts-ca", f"shard 9/{CODING_AGENT_SHARDS}", "runner", "PASS", 0, 1, passed=1, tests=[("t", 1.0)]),
              open(ca9, "w"))
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
    # Known failures do not hide a self-skip: a unit whose failures are all known and in which a test
    # skipped itself and passed as no other user is UNKNOWN (the zsh_zcompile probe on gVisor's root
    # set); with the test passed as root it is KNOWN.
    zle_runner = json.load(open(os.path.join(res, "zle-runner.json")))
    json.dump(dict(zle_runner, self_skipped=["s"], tests=zle_runner["tests"] + [["s", 1.0]]),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("known failures and an open self-skip", ("| omp-shell set (runner) | **UNKNOWN** |" in out,
          "every failure is known, but 1 test(s) skipped themselves here" in out, rc), (True, True, 2))
    json.dump(result("set-root", "omp-shell::zle_pty", "root", "PASS", 0, 1, passed=1, tests=[("s", 1.0)]),
              open(os.path.join(res, "silent.json"), "w"))
    rc, out = summary()
    check("known failures and a self-skip root covered", ("| omp-shell set (runner) | **KNOWN** |" in out, rc), (True, 0))
    json.dump(zle_runner, open(os.path.join(res, "zle-runner.json"), "w"))
    open(known_file, "a").write("set-runner\trunner\tomp-shell::zle_pty\tp\tfixed since\n")
    rc, out = summary()
    check("a listed test that passed is to be removed", ("`p`: passed (listed for: fixed since)" in out, rc), (True, 1))
    # The Rust tests' rows, from their two jobs' conclusions: success passes, failure fails, and a
    # missing, cancelled or skipped result is UNKNOWN; so is each Rust row when SC_RUST_TESTS is absent.
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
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

    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tflaky: a race\n"
                                "set-runner\trunner\tomp-shell::zle_pty\tp\tflaky: a race\n")
    rc, out = summary()
    check("a flaky failure with no retry", ("FAILED `k`: **NEW** (listed as `flaky: a race`, but no retry of its unit ran)" in out, rc),
          (True, 1))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("pass")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that passed on a retry of the whole unit",
          ("FAILED `k`: KNOWN (flaky: a race; it passed on retry 2 of 2, a rerun of the unit: 2 of 2 tests, "
           "the binary again, --test-threads=4)" in out, "`p`: passed" in out,
           "| omp-shell set (runner) | **KNOWN** |" in out, rc), (True, False, True, 0))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("fail")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that failed every try",
          ("FAILED `k`: **NEW** (listed as `flaky: a race`, but no retry of its shape passed it: fail" in out,
           "| omp-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
    json.dump(dict(zle_runner, retries={"k": [rt("fail"), rt("partial", 1, 2, "the test alone, 1 thread")]}),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that passes alone and fails at the unit's threads",
          ("FAILED `k`: **NEW** (listed as `flaky: a race`, but no retry of its shape passed it: fail (a rerun of the unit: "
           "2 of 2 tests, the binary again, --test-threads=4); partial (a rerun of the unit: 1 of 2 tests, the test alone, "
           "1 thread))" in out,
           "| omp-shell set (runner) | **FAIL** |" in out, rc), (True, True, 1))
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
    # A retry that left nothing to read (`unread`: its log or report missing or empty, a report that does not parse, a
    # reader that raised) hides what it ran: its unit is UNKNOWN whatever a later retry reads (the control above: a
    # retry read whole that failed, then a pass, reads KNOWN). 9ae88b95 recorded such a retry as a plain `fail`, so a
    # later pass read KNOWN.
    json.dump(dict(zle_runner, retries={"k": [rt("fail") | {"unread": "its log is empty: retry1.log"}, rt("pass")]}),
              open(os.path.join(res, "zle-runner.json"), "w"))
    rc, out = summary()
    check("a flaky failure that passed on a retry after a retry that left nothing to read",
          ("| omp-shell set (runner) | **UNKNOWN** |" in out, "its log is empty: retry1.log" in out, rc), (True, True, 2))
    json.dump(dict(zle_runner, retries={"k": [rt("pass")]}), open(os.path.join(res, "zle-runner.json"), "w"))
    open(known_file, "a").write("set-runner\trunner\tomp-shell::zle_pty\tgone\tflaky: a race\n")
    rc, out = summary()
    check("a flaky entry whose test left its unit is to be removed",
          ("`gone`: no longer in its unit (listed for: flaky: a race)" in out, rc), (True, 1))
    json.dump(zle_runner, open(os.path.join(res, "zle-runner.json"), "w"))
    # The scripts' retries: flaky_failed names the failed tests with a flaky entry, and record_retry
    # adds one retry of the whole unit: `pass` only when the retry ran every test the unit ran and the
    # test passed; a pass in a smaller run (the test alone) is `partial`. An event after other text
    # on its line counts.
    rj, rl = os.path.join(d, "retry.json"), os.path.join(d, "retry.log")
    json.dump(result("set-runner", "omp-shell::zle_pty", "runner", "FAIL", 101, 1, passed=1, failed=2, failures=["k", "q"],
                     tests=[("a", 1.0), ("k", 1.0), ("q", 1.0)]), open(rj, "w"))
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tflaky: a race\n"
                                "set-runner\trunner\tomp-shell::zle_pty\tq\tthe host\n")
    check("flaky_failed", flaky_failed(rj, known_file), ["k"])

    def ev(name, event, stdout=""):
        return json.dumps({"type": "test", "event": event, "name": name, "stdout": stdout}) + "\n"

    def foot(passed, failed):
        return json.dumps({"type": "suite", "event": "failed" if failed else "ok", "passed": passed, "failed": failed}) + "\n"

    def retried(rpath, test, report, code, shape="the unit", *more):
        """`sc.py retried` as the scripts run it (`--exit`, the exit of the command that wrote REPORT): its output, or
        what it raised or the exit it took."""
        try:
            with contextlib.redirect_stdout(io.StringIO()) as o:
                main(["retried", rpath, test, report, shape, *more, "--exit", str(code)])
            return o.getvalue().strip()
        except SystemExit as e:
            return f"exit {e.code}"
        except Exception as e:  # noqa: BLE001 - the row names whatever escapes
            return f"raised {type(e).__name__}"

    def last_retry(rpath, test):
        return json.load(open(rpath)).get("retries", {}).get(test, [{}])[-1]

    open(rl, "w").write(ev("a", "ok") + ev("k", "failed") + ev("q", "failed") + foot(1, 2))
    o1 = retried(rj, "k", rl, 101, "4 threads")
    open(rl, "w").write(ev("k", "ok") + foot(1, 0))
    o2 = retried(rj, "k", rl, 0, "alone")
    open(rl, "w").write(ev("a", "ok") + "test k ... " + ev("k", "ok") + ev("q", "failed") + foot(2, 1))
    o3 = retried(rj, "k", rl, 101, "4 threads")
    keys_ = ("outcome", "ran", "of", "shape", "scope", "failed")
    check("record_retry of the whole unit and of the test alone",
          (o1, o2, o3, [{k: t.get(k) for k in keys_} for t in json.load(open(rj)).get("retries", {}).get("k", [])]),
          ("fail", "partial", "pass", [{"outcome": "fail", "ran": 3, "of": 3, "shape": "4 threads", "scope": "whole-unit", "failed": ["k", "q"]},
                                       {"outcome": "partial", "ran": 1, "of": 3, "shape": "alone", "scope": "whole-unit", "failed": []},
                                       {"outcome": "pass", "ran": 3, "of": 3, "shape": "4 threads", "scope": "whole-unit", "failed": ["q"]}]))
    # nextest's and bun's retries are JUnit reports of the whole unit; a bun retry's log is beside its report (ts.sh writes
    # `<unit>.retryN.xml` and `<unit>.retryN.log`), and the retry is read with both, as its first attempt is.
    jb = os.path.join(d, "bun.retry1.xml")
    open(jb, "w").write('<testsuites><testsuite name="test/x.test.ts"><testsuite name="PDF pages"><testcase '
                        'name="paints (each) page." classname="PDF pages" file="test/x.test.ts"/></testsuite></testsuite></testsuites>')
    jb_log = os.path.join(d, "bun.retry1.log")
    jb_text = "test/x.test.ts:\n(pass) PDF pages > paints (each) page. [1.00ms]\n\n 1 pass\n 0 fail\nRan 1 test across 1 file.\n"
    open(jb_log, "w").write(jb_text)
    # Each first attempt as parse_junit writes it: each failed name with its case identities (`file:line`; a case with
    # neither reads `:`), which a pass must cover.
    rjb = os.path.join(d, "retry-bun.json")
    json.dump(result("ts-ca", "shard 1/10", "runner", "FAIL", 1, 1, failed=1, failures=["PDF pages::paints (each) page."],
                     tests=[("PDF pages::paints (each) page.", 1.0)]) | {"ids": {"PDF pages::paints (each) page.": ["test/x.test.ts:"]}},
              open(rjb, "w"))
    rjn = os.path.join(d, "retry-nextest.json")
    json.dump(result("builtins", "omp-builtins", "runner", "FAIL", 100, 1, passed=1, failed=1, failures=["omp-builtins::t2"],
                     tests=[("omp-builtins::t1", 1.0), ("omp-builtins::t2", 1.0)]) | {"ids": {"omp-builtins::t2": [":"]}},
              open(rjn, "w"))
    check("record_retry from a JUnit report", (retried(rjb, "PDF pages::paints (each) page.", jb, 0, "the shard"),
          retried(rjn, "omp-builtins::t2", ju, 100), retried(rjn, "absent", jb, 0)), ("pass", "fail", "fail"))
    jo = os.path.join(d, "own-retry.xml")
    open(jo, "w").write('<testsuites><testsuite name="omp-builtins"><testcase classname="omp-builtins" name="t2" time="1"/>'
                        '</testsuite></testsuites>')
    check("record_retry of a nextest test alone: partial for a whole-unit scope, pass in its own process",
          (retried(rjn, "omp-builtins::t2", jo, 0, "alone"), retried(rjn, "omp-builtins::t2", jo, 0, "alone", "own-process")),
          ("partial", "pass"))
    # A retry that passed after a skip marker checked nothing: `skip`, from a libtest log and from a
    # JUnit report.
    open(rl, "w").write(ev("a", "ok") + ev("k", "ok", "skipped: no zsh here\n") + ev("q", "failed") + foot(2, 1))
    jsk = os.path.join(d, "skip-retry.xml")
    open(jsk, "w").write('<testsuites><testsuite name="p"><testcase classname="p" name="t" time="1"><system-err>'
                         'p: the host half is skipped: names do not fold\n</system-err></testcase></testsuite></testsuites>')
    check("record_retry of a retry that skipped itself", (retried(rj, "k", rl, 101, "4 threads"),
          retried(rj, "p::t", jsk, 0)), ("skip", "skip"))
    # A retry is read as the unit's first attempt is, its exit code too (`sc.py retried --exit`, which set.sh, nextest.sh,
    # gvisor-run.sh and ts.sh pass): a retry whose reading is not whole (an exit that is not the runner's, no suite
    # footer) is `fail`, its note saying why. 9ae88b95 took no exit and read no footer: `pass` both.
    whole = ev("a", "ok") + ev("k", "ok") + ev("q", "failed")
    for label, text, code, outcome, why in (("whole, exit 101 (the control)", whole + foot(2, 1), 101, "pass", None),
                                            ("whole, but exit 134 after its footer", whole + foot(2, 1), 134, "fail", "exit 134"),
                                            ("with no suite footer", whole, 101, "fail", "no suite result read")):
        open(rl, "w").write(text)
        got_ = retried(rj, "k", rl, code, "4 threads")
        note = last_retry(rj, "k").get("note")
        check(f"record_retry of a libtest retry {label}", (got_, note is None if why is None else why in (note or "")),
              (outcome, True))
    # A retry that left nothing to read is `fail` and `unread`, named: a log or report that is missing or empty (a file
    # of no bytes is evidence of nothing, as a missing one is; a two-pass nextest retry whose passes did not merge has no
    # report), or a report that does not parse. 9ae88b95 recorded `fail` with nothing read and no word of why.
    gone_l, gone_x = os.path.join(d, "gone.log"), os.path.join(d, "gone.xml")
    empty_l, empty_x, bad_x = write("empty.log", ""), write("empty.xml", ""), write("bad.xml", "<testsuites><testsuite")
    got_ = []
    for rpath, test, report, code in ((rj, "k", gone_l, 101), (rj, "k", empty_l, 101), (rjn, "omp-builtins::t2", gone_x, 100),
                                      (rjn, "omp-builtins::t2", empty_x, 100), (rjn, "omp-builtins::t2", bad_x, 100)):
        o = retried(rpath, test, report, code)
        got_.append((o, os.path.basename(report), os.path.basename(report) in last_retry(rpath, test).get("unread", "")))
    check("record_retry of a retry whose log or report is missing, empty or does not parse: fail and unread, named",
          got_, [("fail", n, True) for n in ("gone.log", "empty.log", "gone.xml", "empty.xml", "bad.xml")])
    # A reader that raises (a fault of sc.py's own: each reader names an input it cannot read) leaves the retry `fail`
    # and `unread`, naming the exception, and the retry is recorded all the same: `sc.py retried` never exits with no
    # reading for the script to take as a retry with nothing in it. 9ae88b95 let the exception out, recorded nothing,
    # and a later pass read KNOWN.
    g = globals()
    kept_reader = g["parse_libtest"]

    def reader_fault(*_a, **_k):
        raise LookupError("a reader fault no row foresaw")

    open(rl, "w").write(whole + foot(2, 1))
    g["parse_libtest"] = reader_fault
    try:
        o = retried(rj, "k", rl, 101)
    finally:
        g["parse_libtest"] = kept_reader
    # A reader that raises after the retry's records were decoded keeps what they hold: the failure of q is kept, and
    # the retry did not read whole, naming the exception (60931ac3 kept nothing and read it `unread`: GPT's round-8 P2).
    last = last_retry(rj, "k")
    check("record_retry of a retry whose reader raises: fail, not read whole, naming the exception, its decoded failure kept",
          (o, "the reader raised LookupError: a reader fault no row foresaw" in last.get("not_whole", ""), last.get("failed"),
           last.get("unread")), ("fail", True, ["q"], None))
    # A fault outside the unit reader (here the event decoder) escapes retry_reading; record_retry's own guard records
    # the retry `fail` and `unread`, naming the exception (9ae88b95 let it out and recorded nothing).
    kept_event = g["libtest_event"]
    g["libtest_event"] = reader_fault
    try:
        o = retried(rj, "k", rl, 101)
    finally:
        g["libtest_event"] = kept_event
    last = last_retry(rj, "k")
    check("record_retry of a retry whose decoding raises: recorded, fail and unread, naming the exception",
          (o, "the reader raised LookupError: a reader fault no row foresaw" in last.get("unread", "")), ("fail", True))
    # A reader fault keeps every failure already decoded, a case nextest retried itself too: parse_junit counts it a
    # failure (1ecc3cf1 kept only hard failures, so an unlisted sibling marked <flakyFailure> dropped out: GPT's round-9 P2).
    def nxr(fname, *cases):
        return write(fname, '<testsuites><testsuite name="omp-builtins">' + "".join(cases) + "</testsuite></testsuites>")

    def ncr(name, inner="", time="1"):
        return f'<testcase classname="omp-builtins" name="{name}" time="{time}">{inner}</testcase>'
    kept_junit = g["parse_junit"]
    g["parse_junit"] = reader_fault
    try:
        o = retried(rjn, "omp-builtins::t2", nxr("nx-flaky.xml", ncr("t1"), ncr("t2"),
                                                ncr("z", '<flakyFailure message="lost">lost</flakyFailure>')), 100)
    finally:
        g["parse_junit"] = kept_junit
    last = last_retry(rjn, "omp-builtins::t2")
    check("record_retry of a nextest retry whose reader raises: a case nextest retried itself kept as a failure",
          (o, last.get("failed"), bool(last.get("not_whole")), last.get("unread")), ("fail", ["omp-builtins::z"], True, None))
    # A JUnit `time` that is no number is no decoding fault: case_seconds reads it as 0.0, a timing only, so the retry
    # keeps every case, its failure too, and reads whole beside the control (a number). The decoding faults are the
    # rows below.
    got_ = []
    for label, tm in (("a number (the control)", "1"), ("no number", "x")):
        retried(rjn, "omp-builtins::t2", nxr(f"nx-time-{tm}.xml", ncr("t1"), ncr("z", '<failure message="lost">lost</failure>'),
                                           ncr("t2", time=tm)), 100)
        last = last_retry(rjn, "omp-builtins::t2")
        got_.append((label, last.get("failed"), bool(last.get("unread")), bool(last.get("not_whole"))))
    check("record_retry of a JUnit report whose `time` is no number: read whole, as the control", got_,
          [("a number (the control)", ["omp-builtins::z"], False, False), ("no number", ["omp-builtins::z"], False, False)])
    # A decoding fault after the first case keeps that case, in any tree: a decoder that raises once it has given one case
    # (the `time` row above is a timing value to a tree that reads a bad `time` as 0.0, as fix/platform-checks-image-roll's
    # case_seconds does, so it reads whole there; GPT's round-10 P3 on that composition).
    kept_cases = g["junit_cases"]

    def cases_fault(after, error=ValueError):
        def decode(path, damage=None, ids=None):
            for i_, c_ in enumerate(kept_cases(path, damage, ids)):
                if i_ == after:
                    raise error("a decoding fault no row foresaw")
                yield c_
        return decode
    nx_three = nxr("nx-three.xml", ncr("z", '<failure message="lost">lost</failure>'), ncr("t1"), ncr("t2"))
    g["junit_cases"] = cases_fault(1)
    try:
        retried(rjn, "omp-builtins::t2", nx_three, 100)
    finally:
        g["junit_cases"] = kept_cases
    last = last_retry(rjn, "omp-builtins::t2")
    check("record_retry of a JUnit report whose decoder raises after the first case: that case kept, not read whole",
          (last.get("failed"), bool(last.get("not_whole")), last.get("unread")), (["omp-builtins::z"], True, None))
    # A report that cannot be opened (ET.parse raising PermissionError, an OSError) left nothing to read: `unread`, named,
    # as a report that does not parse (151b1777 read it `not_whole`, "could not all be decoded, past 0"; Claude's
    # round-10 P3).
    g["junit_cases"] = cases_fault(0, PermissionError)
    try:
        retried(rjn, "omp-builtins::t2", nx_three, 100)
    finally:
        g["junit_cases"] = kept_cases
    last = last_retry(rjn, "omp-builtins::t2")
    check("record_retry of a JUnit report that cannot be opened: unread, named",
          ("PermissionError" in (last.get("unread") or ""), last.get("not_whole"), last.get("failed")), (True, None, []))
    # A case nextest retried itself is a failure whatever its last attempt printed: a skip marker in it does not make it a
    # self-skip once a reader fault or a decoding fault leaves the decoded cases to tell (151b1777 read z `skipped`, its
    # failure gone, UNKNOWN for NEW; Claude's and GPT's round-10 P2). The intact report reads z failed (the control).
    z_marked = ncr("z", '<flakyFailure message="lost">lost</flakyFailure><system-out>SKIP: nothing here</system-out>')
    nx_marked = nxr("nx-marked.xml", ncr("t1"), z_marked, ncr("t2"))
    got_ = []
    for label, fault in (("the intact report (the control)", None), ("its reader raising", "reader"),
                         ("a decoding fault after it", "decoder")):
        if fault == "reader":
            g["parse_junit"] = reader_fault
        elif fault == "decoder":
            g["junit_cases"] = cases_fault(2)
        try:
            retried(rjn, "omp-builtins::t2", nx_marked, 100)
        finally:
            g["parse_junit"], g["junit_cases"] = kept_junit, kept_cases
        last = last_retry(rjn, "omp-builtins::t2")
        got_.append((label, last.get("failed"), last.get("skipped")))
    check("record_retry of a case nextest retried itself whose last attempt printed a skip marker: a failure", got_,
          [(lbl, ["omp-builtins::z"], []) for lbl, _, _ in got_])
    # Repeating each sample for at least 0.2 s of process CPU keeps 10 ms clock ticks from dominating
    # the per-call estimate.
    from time import process_time as cpu_clock

    def call_cpu(work_):
        """The CPU seconds of one call of WORK_: one sample, the mean of repeated calls."""
        calls_, t0_ = 0, cpu_clock()
        while True:
            work_()
            calls_ += 1
            spent = cpu_clock() - t0_
            if spent >= 0.2:
                return spent / calls_

    # Reading a retry stays linear in its output: one test printing many distinct skip lines costs in proportion to them.
    # Best-of-three samples reduce transient CPU-cost variation.
    # At 8 times the lines, the 24-times CPU bound leaves room for overhead while rejecting dominant
    # quadratic work. The list-search control uses 1,000 and 8,000 lines to reduce the share of fixed
    # and linear overhead that could mask its quadratic work.
    def reading_cpu(n_):
        p_ = write("skips-many.log", ev("a", "ok") + ev("k", "ok", "".join(f"SKIP: case {i_}\n" for i_ in range(n_)))
                   + ev("q", "failed") + foot(2, 1))
        r_ = json.load(open(rj))
        return min(call_cpu(lambda: retry_reading(r_, "k", p_, "101")) for _ in range(3))

    def reads_linearly(small_n, large_n):
        return reading_cpu(large_n) < 24 * reading_cpu(small_n)

    def list_skip_reading(name, out, rules):
        lines = []
        for line_ in out.splitlines():
            if SKIP_MARKER.search(line_) and line_.strip() not in lines:
                lines.append(line_.strip())
        return (lines, None) if lines else None
    kept_skip_reading = g["skip_reading"]
    g["skip_reading"] = list_skip_reading
    try:
        planted_linear = reads_linearly(1000, 8000)
    finally:
        g["skip_reading"] = kept_skip_reading
    check("record_retry reads a retry's skip lines in linear time (8 times the lines, under 24 times the CPU), and a "
          "reader that searches a list for each line does not", (reads_linearly(2500, 20000), planted_linear), (True, False))
    # Each retry stands as its unit's first attempt would. One that did not read whole (an exit that is not the runner's:
    # 134 past its footer, 124 from the hang bound; no suite footer) blocks KNOWN as one that left nothing to read does,
    # whatever a later retry reads, and the summary says why (d8ec8107 recorded it `fail` with only a note, so a later
    # pass read KNOWN: both round-1 reviews, P1). A failure a whole retry read that the unit's first attempt did not, and
    # that no entry names, fails the unit by name: the retry ran the whole unit (d8ec8107 kept only the retried test's
    # outcome, and read KNOWN: GPT's P1, Claude's P2). A sibling that passed in the first attempt and fails in the retry,
    # which an entry names (z here), reads KNOWN by that entry, as any known failure does (the control). Each try of the
    # scripts writes its own report (`<unit>.retryN.log`), one physical run of the whole unit.
    kept_known_r = open(known_file).read()
    zr = os.path.join(res, "zle-runner.json")

    def first_attempt(failures, status="FAIL", code=101, note="", self_skipped=(), skip_lines=None):
        return result("set-runner", "omp-shell::zle_pty", "runner", status, code, 1, passed=4 - len(failures),
                      failed=len(failures), failures=failures, tests=[(n, 1.0) for n in "akqz"], note=note,
                      self_skipped=self_skipped, skip_lines=skip_lines)

    def retried_unit(first, runs):
        """FIRST as the unit's result, then each run of RUNS ((its log's text, or None for a log that is missing; its exit;
        the tests the script retries in it)) as the scripts read it: one report per try, `sc.py retried` once for each test
        still left."""
        json.dump(first, open(zr, "w"))
        for i, (text, code, targets) in enumerate(runs, 1):
            p = os.path.join(d, f"zle_pty.retry{i}.log")
            if text is None:
                if os.path.exists(p):
                    os.remove(p)
            else:
                write(f"zle_pty.retry{i}.log", text)
            for t in targets:
                retried(zr, t, p, code, "4 threads")

    def evs(names="akqz", **kinds):
        """libtest's records of NAMES (each `ok` but where KINDS says: `failed`, or `notrun` / `notrun:<reason>` for a pass
        followed by its raw `NOT-RUN <name>: <reason>` line, the reason `no fork here` by default), and its footer."""
        out_ = ""
        for n in names:
            k_ = kinds.get(n, "ok")
            out_ += ev(n, "failed" if k_ == "failed" else "ok")
            if k_.startswith("notrun"):
                out_ += f"NOT-RUN {n}: {k_[len('notrun:'):] or 'no fork here'}\n"
        bad_ = sum(kinds.get(n) == "failed" for n in names)
        return out_ + foot(len(names) - bad_, bad_)

    def entries(*lines):
        return "".join(f"set-runner\trunner\tomp-shell::zle_pty\t{line}\n" for line in lines)

    def stopped(not_run):
        """A run of every test of the unit, k passing and q failing, with the suite footer libtest-bound writes when it
        stops the binary (`.github/sami/libtest-bound.py`): `failed` event, the counts, and `not_run`."""
        return (ev("a", "ok") + ev("k", "ok") + ev("q", "failed") + ev("z", "ok")
                + json.dumps({"type": "suite", "event": "failed", "passed": 3, "failed": 1, "ignored": 0, "not_run": not_run})
                + "\n")

    fk, hq, hz, fq, fz = "k\tflaky: a race", "q\tthe host", "z\tthe host", "q\tflaky: a race", "z\tflaky: a race"
    sz, z_ok = "z\tskips: no fork here\tNOT-RUN z: no fork here", {"z": ["NOT-RUN z: no fork here"]}
    exit134 = "exit 134: the binary did not finish"
    stop_words = "libtest-bound: SIGTERM stopped the runner (its caller's bound for the whole run, such as Bazel's test timeout"

    def outer_stopped(name):
        """libtest-bound's `failed` event for NAME, which it had started when SIGTERM stopped it from outside: its note in
        stdout, and the field it alone writes, `"stopped_by": "outer"` (OUTER_STOP_FIELD)."""
        return json.dumps({"type": "test", "event": "failed", "name": name, "exec_time": 9.0,
                           "stdout": stop_words + ", or a cancel), not a bound per test: libtest had started " + name
                           + " 9 s before and not reported it.\n", "stopped_by": "outer"}) + "\n"
    # Each row: its entries, the first attempt, the runs, the row's verdict, the summary's exit, a text the summary must
    # hold and one it must not. The exit is checked too: an entry the same summary used must not read as one to remove.
    for label, known_, first, runs, want, rc_want, said, unsaid in (
            ("a first retry that failed the test, then a pass (the control)", (fk, hq), first_attempt(["k", "q"]),
             [(evs(k="failed", q="failed"), 101, ["k"]), (evs(q="failed"), 101, ["k"])], "**KNOWN**", 0, "", None),
            ("a first retry that ended 134 past its footer, then a pass", (fk, hq), first_attempt(["k", "q"]),
             [(evs(q="failed"), 134, ["k"]), (evs(q="failed"), 101, ["k"])], "**UNKNOWN**", 2, "exit 134", None),
            ("a first retry the hang bound ended (124), then a pass", (fk, hq), first_attempt(["k", "q"]),
             [(evs(q="failed"), 124, ["k"]), (evs(q="failed"), 101, ["k"])], "**UNKNOWN**", 2, "exit 124", None),
            ("a first retry with no suite footer, then a pass", (fk, hq), first_attempt(["k", "q"]),
             [(evs(q="failed").rsplit("\n", 2)[0] + "\n", 101, ["k"]), (evs(q="failed"), 101, ["k"])], "**UNKNOWN**", 2,
             "no suite result read", None),
            ("a pass in which a sibling no entry names failed", (fk, hq), first_attempt(["k", "q"]),
             [(evs(a="failed", q="failed"), 101, ["k"])], "**FAIL**", 1, "FAILED `a`: **NEW**", None),
            # An entry a retry's failure or self-skip matched is not one to remove (de020ab5 read the first attempt for
            # that list: KNOWN with exit 1, both round-3 reviews' P2).
            ("a pass in which a sibling an entry names failed (the control)", (fk, hq, hz), first_attempt(["k", "q"]),
             [(evs(q="failed", z="failed"), 101, ["k"])], "**KNOWN**", 0, "", "`z`: passed (listed for"),
            # A first attempt that did not read whole stays UNKNOWN, its note kept, when a retry fails a sibling an entry
            # names (d7401105 set FAIL over it, then KNOWN, exit 0: both round-2 reviews, P1); one no entry names still
            # fails the unit (the control).
            ("a first attempt that ended 134, then a pass in which a sibling an entry names failed", (fk, hz),
             first_attempt(["k"], "UNKNOWN", 134, exit134), [(evs(z="failed"), 101, ["k"])], "**UNKNOWN**", 2, exit134, None),
            ("a first attempt that ended 134, then a pass in which a sibling no entry names failed (the control)", (fk,),
             first_attempt(["k"], "UNKNOWN", 134, exit134), [(evs(a="failed"), 101, ["k"])], "**FAIL**", 1,
             "FAILED `a`: **NEW**", None),
            # A retry that did not read whole keeps what it read: its failure is the unit's, named (de020ab5 dropped it:
            # UNKNOWN with no FAILED line, GPT's round-3 P2).
            ("a retry that failed a sibling no entry names and ended 134, then a pass", (fk,), first_attempt(["k"]),
             [(evs(q="failed"), 134, ["k"]), (evs(), 0, ["k"])], "**FAIL**", 1, "FAILED `q`: **NEW**", None),
            # Every skip of the first attempt and of each retry is kept, the retried test's and a sibling's (d7401105 kept
            # only the retried test's outcome: GPT's round-2 P1).
            ("a pass in which a sibling skipped itself", (fk,), first_attempt(["k"]), [(evs(q="notrun"), 0, ["k"])],
             "**UNKNOWN**", 2, "skipped themselves here and passed as no other user: q", None),
            ("a retry in which the test skipped itself, then a pass", (fk,), first_attempt(["k"]),
             [(evs(k="notrun"), 0, ["k"]), (evs(), 0, ["k"])], "**UNKNOWN**", 2,
             "skipped themselves here and passed as no other user: k", None),
            ("a first attempt in which a sibling skipped itself, then a pass", (fk,), first_attempt(["k"], self_skipped=["q"]),
             [(evs(), 0, ["k"])], "**UNKNOWN**", 2, "skipped themselves here and passed as no other user: q", None),
            ("a pass in which a sibling skipped itself as a `skips:` entry names (the control)", (fk, sz), first_attempt(["k"]),
             [(evs(z="notrun"), 0, ["k"])], "**KNOWN**", 0, "", "`z`: ran without skipping itself"),
            # Every skip line of every attempt is read against the `skips:` entry: an approved line in one attempt does not
            # cover another line in another (de020ab5 kept the first attempt's lines only: KNOWN, exit 0, both round-3
            # reviews' P1). The same line in both reads KNOWN (the control).
            ("an approved skip line first, then another skip line in the retry", (fk, sz),
             first_attempt(["k"], self_skipped=["z"], skip_lines=z_ok), [(evs(z="notrun:a new reason"), 0, ["k"])],
             "**UNKNOWN**", 2, "skipped themselves here and passed as no other user: z", None),
            ("an approved skip line in the first retry, another in the second", (fk, sz), first_attempt(["k"]),
             [(evs(k="failed", z="notrun"), 101, ["k"]), (evs(z="notrun:a new reason"), 0, ["k"])], "**UNKNOWN**", 2,
             "skipped themselves here and passed as no other user: z", None),
            ("another skip line in the first retry, the approved one in the second", (fk, sz), first_attempt(["k"]),
             [(evs(k="failed", z="notrun:a new reason"), 101, ["k"]), (evs(z="notrun"), 0, ["k"])], "**UNKNOWN**", 2,
             "skipped themselves here and passed as no other user: z", None),
            ("the approved skip line in the first attempt and in the retry (the control)", (fk, sz),
             first_attempt(["k"], self_skipped=["z"], skip_lines=z_ok), [(evs(z="notrun"), 0, ["k"])], "**KNOWN**", 0, "", None),
            # A `flaky: ` entry is judged by the runs of its test, in order: the first attempt, then each retry of the unit
            # that ran it, the retried test or a sibling. The last of them decides: a test that failed in the last run it
            # ran is failed (d7401105 read each test against the first attempt only: with two flaky tests that swapped,
            # KNOWN, `k`'s last failure left out; a flaky sibling that failed in a retry and passed in the next read NEW,
            # "no retry of its unit ran": GPT's round-2 P2, Claude's P3). A run that did not run a test tells nothing of it
            # (de020ab5 read a narrower run of `k` as `partial` for `q` too: KNOWN to NEW, GPT's round-3 P2).
            ("two flaky tests that both passed in the retry (the control)", (fk, fq, fz), first_attempt(["k", "q"]),
             [(evs(), 0, ["k", "q"])], "**KNOWN**", 0, "", "FAILED `q`: **NEW**"),
            ("two flaky tests that swapped: k passed then failed, q failed then passed", (fk, fq, fz), first_attempt(["k", "q"]),
             [(evs(q="failed"), 101, ["k", "q"]), (evs(k="failed"), 101, ["q"])], "**FAIL**", 1, "FAILED `k`: **NEW**",
             "FAILED `q`: **NEW**"),
            ("a flaky sibling that failed in the first retry and passed in the second", (fk, fq, fz), first_attempt(["k"]),
             [(evs(k="failed", q="failed"), 101, ["k"]), (evs(), 0, ["k"])], "**KNOWN**", 0, "", "FAILED `q`: **NEW**"),
            ("a flaky sibling that passed only in a retry that did not run every test", (fk, fq, fz), first_attempt(["k"]),
             [(evs(k="failed", q="failed"), 101, ["k"]), (evs("akq"), 0, ["k"])], "**FAIL**", 1, "FAILED `q`: **NEW**",
             "FAILED `q`: KNOWN"),
            ("a flaky sibling that failed in the only retry", (fk, fq, fz), first_attempt(["k"]), [(evs(z="failed"), 101, ["k"])],
             "**FAIL**", 1, "FAILED `z`: **NEW** (listed as `flaky: a race`, but no retry of its shape passed it",
             "no retry of its unit ran"),
            ("a flaky sibling a whole retry passed, then left out of a narrower retry", (fk, fq, fz), first_attempt(["k", "q"]),
             [(evs(k="failed"), 101, ["k", "q"]), (evs("ak"), 0, ["k"])], "**FAIL**", 1, "FAILED `q`: KNOWN",
             "FAILED `q`: **NEW**"),
            # A test is judged only where the attempt that clears its failure read every case of the attempt that failed:
            # a test that first appears and fails in retry 1 and is not in retry 2 is failed (14e001b6 measured retry 2 by
            # the first attempt's tests only: KNOWN, exit 0, GPT's round-4 P1).
            ("a flaky test that first appears, failing, in the first retry and is not in the second", (fk, "n\tflaky: a race"),
             first_attempt(["k"]), [(evs("akqzn", k="failed", n="failed"), 101, ["k"]), (evs(), 0, ["k"])], "**FAIL**", 1,
             "FAILED `n`: **NEW**", "FAILED `n`: KNOWN"),
            # When the last run of a flaky test was not read whole, the failure is not judged: the unit is UNKNOWN, exit 2, as
            # for any retry not read whole (14e001b6: NEW, exit 1; Claude's round-4 P3).
            ("a flaky test that passed a whole retry, then a last retry that ended 134", (fk, fq), first_attempt(["k", "q"]),
             [(evs(q="failed"), 101, ["k", "q"]), (evs(), 134, ["q"])], "**UNKNOWN**", 2, "not read whole", "**NEW**"),
            # An entry is listed for removal only where every attempt that could show its test failing was read whole: a
            # retry that left nothing to read cannot show `q` never failed (14e001b6: UNKNOWN, but `q` to remove and exit 1;
            # GPT's round-4 P2). Every attempt read whole lists it (the control).
            ("a plain entry whose test passed every attempt read whole (the control)", (fk, hq), first_attempt(["k"]),
             [(evs(), 0, ["k"])], "**KNOWN**", 1, "`q`: passed (listed for: the host)", None),
            ("a plain entry whose test passed, beside a retry that left nothing to read", (fk, hq), first_attempt(["k"]),
             [(None, 101, ["k"]), (evs(), 0, ["k"])], "**UNKNOWN**", 2, "", "`q`: passed (listed for"),
            # A test the first attempt did not have but a whole retry ran is in the unit: its `skips:` entry, which the
            # verdict used, is not listed for removal (da78ce2f: `no longer in its unit`, exit 1; GPT's round-5 P2).
            ("a test that first appears in a whole retry and prints its approved skip line", (fk, "n\tskips: no fork here\t"
             "NOT-RUN n: no fork here"), first_attempt(["k"]), [(evs("akqzn", n="notrun"), 0, ["k"])], "**KNOWN**", 0, "",
             "`n`: no longer in"),
            # An observed failure in a last run that was not read whole is a failure, as a sibling's in that run is: NEW,
            # exit 1 (da78ce2f: UNKNOWN, exit 2; Claude's round-5 P3).
            ("a flaky test that failed again in a last retry that ended 134", (fk,), first_attempt(["k"]),
             [(evs(k="failed"), 101, ["k"]), (evs(k="failed"), 134, ["k"])], "**FAIL**", 1, "FAILED `k`: **NEW**", None),
            # A first attempt that did not read whole, then a retry that recorded the same test failing: the confirmed
            # failure decides, FAIL, exit 1, and the first attempt's note stays (5ce0d655: exit 2; GPT's round-6 P2).
            ("a first attempt that ended 134 with k failed, then a retry that failed k again and ended 134", (fk,),
             first_attempt(["k"], "UNKNOWN", 134, exit134), [(evs(k="failed"), 134, ["k"])], "**FAIL**", 1,
             "exit 134, which 1 recorded failure(s) do not explain", None),
            # Two attempts the outer bound ended (124), whose only failure of k is the event libtest-bound writes for a test
            # it had started when SIGTERM came from outside: no failure k showed, so nothing confirms it: UNKNOWN, exit 2,
            # the hang-bound note kept.
            ("a first attempt and a retry the outer bound ended (124), k failed only by libtest-bound's outer-stop event",
             (fk,), first_attempt(["k"], "UNKNOWN", 124, "exit 124: the hang bound ended it"),
             [(ev("a", "ok") + ev("q", "ok") + ev("z", "ok") + outer_stopped("k") + foot(3, 1), 124, ["k"])],
             "**UNKNOWN**", 2, "exit 124: the hang bound ended it", "failed again"),
            # A whole retry (exit 101) in which a sibling failed an assertion and printed the words of libtest-bound's note:
            # its failure stands, NEW, exit 1: a test's output is never read for the runner's mark.
            ("a whole retry whose sibling failed an assertion and printed libtest-bound's outer-stop words",
             (fk,), first_attempt(["k"]),
             [(ev("a", "ok") + ev("k", "ok") + ev("q", "ok") + ev("z", "failed", stop_words + "\nthread panicked at x\n")
               + foot(3, 1), 101, ["k"])], "**FAIL**", 1, "FAILED `z`: **NEW**", None),
            # One retry the outer bound ended (124) holding, for z, both an unmarked assertion failure and the runner's
            # marked event: z's failure stands, NEW, exit 1: only the marked event is left out, never a test's name.
            ("a retry the outer bound ended (124) with an assertion failure of z and the runner's marked event for z",
             (fk,), first_attempt(["k"]),
             [(ev("a", "ok") + ev("k", "ok") + ev("q", "ok") + ev("z", "failed", "thread panicked at x\n")
               + outer_stopped("z") + foot(3, 2), 124, ["k"])], "**FAIL**", 1, "FAILED `z`: **NEW**", None),
            # A marked event in a retry that exited 101 is a failure: the exit is no outer stop.
            ("a whole retry (exit 101) with a marked event for the flaky test",
             (fk,), first_attempt(["k"]),
             [(ev("a", "ok") + ev("q", "ok") + ev("z", "ok") + outer_stopped("k") + foot(3, 1), 101, ["k"])], "**FAIL**",
             1, "", "passed on retry"),
            # One retry the outer bound ended (124) holding both: k cut by libtest-bound's event, and z failing an assertion
            # with the same words in its output: z's failure stands, NEW, exit 1 (the exit alone does not tell them apart).
            ("a retry the outer bound ended (124) with k cut by the runner and z failing with the same words",
             (fk,), first_attempt(["k"]),
             [(ev("a", "ok") + ev("q", "ok") + ev("z", "failed", stop_words + "\nthread panicked at x\n")
               + outer_stopped("k") + foot(2, 2), 124, ["k"])], "**FAIL**", 1, "FAILED `z`: **NEW**", None),
            # A retry libtest-bound stopped writes a whole suite footer with `not_run` (the tests it never started) and exits
            # 101: its failure of a listed sibling is kept, but it is not whole, so its pass of k clears nothing and covers no
            # other user's self-skip: UNKNOWN, exit 2 (151b1777 read it `pass`, KNOWN, exit 0, as the whole control; GPT's
            # round-10 P1). The footer with `not_run` 0 reads as any whole retry (the control).
            ("a pass of the flaky test in a retry libtest stopped after a listed sibling failed (not_run 1)", (fk, hq),
             first_attempt(["k", "q"]), [(stopped(1), 101, ["k"])], "**UNKNOWN**", 2, "1 test(s) not run", None),
            ("a pass of the flaky test in a whole retry whose footer says not_run 0 (the control)", (fk, hq),
             first_attempt(["k", "q"]), [(stopped(0), 101, ["k"])], "**KNOWN**", 0, "", None)):
        open(known_file, "w").write(entries(*known_))
        retried_unit(first, runs)
        rc, out = summary()
        check(f"a retried unit: {label}", (f"| omp-shell set (runner) | {want} |" in out, said in out,
                                           unsaid is not None and unsaid in out, rc), (True, True, False, rc_want))
    # A sibling that passed in a retry with only skip lines the partial-skip list lets it print, and the entry's witness,
    # passes there as in the first attempt: no self-skip of the unit (the 960 real units read as their own retries caught
    # this: a first draft of this reader read the six workspace units with omp-iso's partial pass UNKNOWN). The entry is
    # in a partial-skip list of the selftest's own, whatever the tree's list holds; with an empty list the sibling's
    # skip line is a self-skip (the control).
    cow_t = "omp-iso::cow::tests::a_destination_with_other_links_is_cloned_into"
    cow_out = "the temporary directory: FICLONE says yes\n/dev/shm: skipped, this filesystem does not clone\n"
    cow_partial = os.path.join(d, "partial-cow.txt")
    kept_partial = PARTIAL_SKIPS
    for label, partial_, want in (("a sibling's partial pass in the retry", f"{cow_t}\t{{case}}: skipped, this filesystem "
                                   "does not clone\t^the temporary directory: FICLONE says yes$\ttmpfs rows\n", "**KNOWN**"),
                                  ("a sibling's skip line no partial-skip entry lets it print (the control)", "", "**UNKNOWN**")):
        open(cow_partial, "w").write(partial_)
        globals()["PARTIAL_SKIPS"] = cow_partial
        try:
            open(known_file, "w").write(entries(fk))
            first_cow = first_attempt(["k"])
            first_cow["tests"].append([cow_t, 1.0])
            retried_unit(first_cow, [(evs().replace(foot(4, 0), "") + ev(cow_t, "ok", cow_out) + foot(5, 0), 0, ["k"])])
            rc, out = summary()
        finally:
            globals()["PARTIAL_SKIPS"] = kept_partial
        check(f"a retried unit: {label}", (f"| omp-shell set (runner) | {want} |" in out, rc if want == "**KNOWN**" else 0),
              (True, 0))
    # A retry tells each test by its own cases: a test.each name whose one case passed and whose other case was skipped
    # did not pass, and a count alone is never a pass (de020ab5 read `q`, failed in retry 1 and skipped again in retry 2,
    # as "passed on retry 2 of 2", exit 0: GPT's round-3 P1). Both cases passing reads KNOWN (the control).
    json.dump(first_attempt([], "PASS", 0), open(zr, "w"))
    ts_key = next(k for k in paths if k[0] == "ts-small")
    ts_title = dict((k, t) for t, k in ROWS)["ts-small"]
    ts_kept = open(paths[ts_key]).read()

    def bun_try(i, kinds, names="akqq", log=True, lines=None):
        """A bun retry of ts-small's unit, `t.test.ts` with describe `d`: its JUnit report and (where LOG) its log, KINDS a
        case kind (`ok`, `failed`, `skipped`) for each name of NAMES (q twice by default: a test.each name), each case at
        the `line` LINES gives it (by default its own: each case can be told apart)."""
        cases = "".join(f'<testcase name="{n}" classname="d" time="0.1" file="t.test.ts" line="{ln}">'
                        + ("<failure/>" if kd == "failed" else "<skipped/>" if kd == "skipped" else "") + "</testcase>"
                        for n, kd, ln in zip(names, kinds, lines or range(10, 10 + len(names))))
        rep = write(f"ts.retry{i}.xml", f'<testsuites><testsuite name="t.test.ts"><testsuite name="d">{cases}'
                                        "</testsuite></testsuite></testsuites>")
        n_ok, n_bad = kinds.count("ok"), kinds.count("failed")
        lp = os.path.join(d, f"ts.retry{i}.log")
        if log:
            write(f"ts.retry{i}.log", f"t.test.ts:\n\n {n_ok} pass\n {n_bad} fail\nRan {len(kinds)} tests across 1 file. [0.10s]\n")
        elif os.path.exists(lp):
            os.remove(lp)
        return rep, "1" if n_bad else "0"

    # Each row: the entries, the runs ((kinds, names, whether its log is there)), the row's verdict, the exit, a text the
    # summary must hold. A case that first fails in retry 1 and is not in retry 2 leaves its test failed: retry 2 did not
    # read every case of the attempt whose failure it would clear (14e001b6: `2 of 2`, KNOWN, exit 0, with bun 1.4.4's real
    # output; GPT's round-4 P1). A missing log keeps the failures the report names (14e001b6 dropped them; GPT's P2).
    for label, flaky, runs, want, rc_want, said in (
            ("both cases of the flaky sibling passed in the last retry (the control)", "kq",
             [(("ok", "failed", "ok", "failed"), "akqq", True), (("ok", "ok", "ok", "ok"), "akqq", True)], "**KNOWN**", 0,
             "FAILED `d::q`: KNOWN"),
            # The skipped case comes first and two of q's cases pass, so the pass covers the cases that failed: only the
            # skipped case tells the test did not pass.
            ("one case of the flaky sibling skipped in the last retry", "kq",
             [(("ok", "failed", "ok", "failed", 2), "akqq", True), (("ok", "ok", "skipped", "ok", "ok", 5), "akqqq", True)], "**FAIL**", 1,
             "FAILED `d::q`: **NEW**"),
            ("one case of the flaky sibling failed in the first retry and is not in the last", "kq",
             [(("ok", "failed", "ok", "failed"), "akqq", True), (("ok", "ok", "ok"), "akq", True)], "**FAIL**", 1,
             "FAILED `d::q`: **NEW**"),
            ("a flaky test that first appears, failing, in the first retry and is not in the last", "kn",
             [(("ok", "failed", "ok", "failed"), "akqn", True), (("ok", "ok", "ok"), "akq", True)], "**FAIL**", 1,
             "FAILED `d::n`: **NEW**"),
            ("a retry whose log is missing, its report failing a sibling", "k",
             [(("ok", "failed", "failed", "ok"), "akqq", False)], "**FAIL**", 1, "FAILED `d::q`: **NEW**"),
            # Two cases of one name at one line (bun writes both as `file`, `line`, `classname` and `name` alike: the real
            # report sc-res-ts-ca-1 has `codex-auto-reset.test.ts:817` twice) cannot be told apart: a later pass of the name
            # may be of another case, so it does not clear the failure: UNKNOWN, exit 2 (da78ce2f: KNOWN, exit 0; GPT's
            # round-5 P1). With distinct lines, the same cases again read KNOWN, and a case replaced reads FAIL.
            ("two cases of one name at one line, one failed, then both passed", "kq",
             [(("ok", "failed", "ok", "failed", 1), "akqq", True), (("ok", "ok", "ok", "ok", 1), "akqq", True)], "**UNKNOWN**", 2,
             "cannot be told apart"),
            ("two cases of one name at distinct lines, one failed, then the same two passed (the control)", "kq",
             [(("ok", "failed", "ok", "failed", 2), "akqq", True), (("ok", "ok", "ok", "ok", 2), "akqq", True)], "**KNOWN**", 0,
             "FAILED `d::q`: KNOWN"),
            ("two cases of one name at distinct lines, one failed, then the other and a third passed", "kq",
             [(("ok", "failed", "ok", "failed", 2), "akqq", True), (("ok", "ok", "ok", "ok", 3), "akqq", True)], "**FAIL**", 1,
             "FAILED `d::q`: **NEW**"),
            ("two cases of one name, one failed, then the other and a third of another name passed (the control)", "kq",
             [(("ok", "failed", "ok", "failed", 2), "akqq", True), (("ok", "ok", "ok", "ok", 3), "akqr", True)], "**FAIL**", 1,
             "FAILED `d::q`: **NEW**"),
            # Fewer cases than the attempt that failed, where they cannot be told apart, is a partial pass (FAIL), not an
            # unclear one (UNKNOWN).
            ("two cases of one name at one line, one failed, then one case of the name passed", "kq",
             [(("ok", "failed", "ok", "failed", 1), "akqq", True), (("ok", "ok", "ok", 4), "akq", True)], "**FAIL**", 1,
             "FAILED `d::q`: **NEW**")):
        open(known_file, "w").write("".join(f"ts-small\trunner\t{ts_key[1]}\td::{n}\tflaky: a race\n" for n in flaky))
        # The first attempt as parse_junit writes it: each failed name with its case identities (k at t.test.ts:11, as
        # bun_try's default lines put it; where a row gives lines, k is at 20). A first attempt without them is a row of
        # its own (missing identities never prove a pass covered the failed case).
        json.dump(result("ts-small", ts_key[1], "runner", "FAIL", 1, 1, passed=2, failed=1, failures=["d::k"],
                         tests=[("d::a", 0.1), ("d::k", 0.1), ("d::q", 0.1)])
                  | {"ids": {"d::k": [f"t.test.ts:{20 if any(isinstance(k_[-1], int) for k_, _, _ in runs) else 11}"]}},
                  open(paths[ts_key], "w"))
        for i, (kinds, names, log) in enumerate(runs, 1):
            # A last kind that is a number picks the lines of the two q cases: 1, both at line 30; 2, lines 30 and 40; 3,
            # lines 30 and 50.
            lines = None
            if kinds and isinstance(kinds[-1], int):
                lines = [10, 20] + {1: [30, 30], 2: [30, 40], 3: [30, 50], 4: [30], 5: [50, 30, 40]}[kinds[-1]]
                kinds = kinds[:-1]
            rep, code = bun_try(i, kinds, names, log, lines)
            retried(paths[ts_key], "d::k", rep, code, "the unit again: bun test")
        rc, out = summary()
        check(f"a retried bun unit: {label}", (f"| {ts_title} | {want} |" in out, said in out, rc), (True, True, rc_want))
    # A pass clears a failure only where, for each case identity (`file:line`) of every earlier failing attempt not yet
    # cleared, it ran that identity exactly as many times as that attempt did; cases alike on either side (two at one
    # `file:line`) leave it unclear, and a one-case failure is an identity too. The first attempt's identities come from
    # its own JUnit parse (parse_bun). Each row: the flaky names, the first attempt and each retry as (kinds, names,
    # lines), the tests the script retries, the verdict, the exit and a text the summary must hold.
    def bun_first(kinds, names, lines):
        rep, code = bun_try(0, kinds, names, True, lines)
        return parse_bun(rep, rep[:-len(".xml")] + ".log", code, 1, *ts_key[:2])

    for label, flaky, first_run, runs, targets, want, rc_want, said in (
            # A narrower failing retry does not replace an earlier failure: q:40 failed first, retry 1 failed q:30 alone,
            # retry 2 passed q:30 and q:50, so q:40 never passed (5ce0d655: KNOWN, exit 0; GPT's round-6 P1).
            ("q:40 failed first, q:30 alone failed next, then q:30 and q:50 passed", "kq",
             (("ok", "failed", "ok", "failed"), "akqq", [10, 20, 30, 40]),
             [(("ok", "failed", "failed"), "akq", [10, 20, 30]), (("ok", "ok", "ok", "ok"), "akqq", [10, 20, 30, 50])],
             ["d::k"], "**FAIL**", 1, "FAILED `d::q`: **NEW**"),
            # The first attempt keeps its identities: two cases at distinct lines, one failed, then the same two passed reads
            # KNOWN (5ce0d655 kept none for the first attempt: UNKNOWN, exit 2; GPT's round-6 P2).
            ("q:30 and q:40 at the first attempt, one failed, then both passed", "kq",
             (("ok", "failed", "ok", "failed"), "akqq", [10, 20, 30, 40]),
             [(("ok", "ok", "ok", "ok"), "akqq", [10, 20, 30, 40])], ["d::k"], "**KNOWN**", 0, "FAILED `d::q`: KNOWN"),
            ("two alike cases at the first attempt, one failed, then both passed (the control)", "kq",
             (("ok", "failed", "ok", "failed"), "akqq", [10, 20, 30, 30]),
             [(("ok", "ok", "ok", "ok"), "akqq", [10, 20, 30, 30])], ["d::k"], "**UNKNOWN**", 2, "cannot be told apart"),
            # Alike cases on the pass side leave it unclear: q:30 and q:40 failed one, then q:30, q:40 and q:40 passed; and
            # a one-case failure, then two alike cases passed (5ce0d655: KNOWN, exit 0 both; Claude's round-6 P2).
            ("q:30 and q:40, one failed, then q:30, q:40 and q:40 passed", "kq",
             (("ok", "failed", "ok"), "akq", [10, 20, 30]),
             [(("ok", "failed", "ok", "failed"), "akqq", [10, 20, 30, 40]),
              (("ok", "ok", "ok", "ok", "ok"), "akqqq", [10, 20, 30, 40, 40])], ["d::k"], "**UNKNOWN**", 2,
             "cannot be told apart"),
            ("one case of q failed, then two alike cases passed", "kq",
             (("ok", "failed", "ok"), "akq", [10, 20, 30]),
             [(("ok", "failed", "failed"), "akq", [10, 20, 30]), (("ok", "ok", "ok", "ok"), "akqq", [10, 20, 30, 30])],
             ["d::k"], "**UNKNOWN**", 2, "cannot be told apart"),
            ("one case of q failed, then that one case passed (the control)", "kq",
             (("ok", "failed", "ok"), "akq", [10, 20, 30]),
             [(("ok", "failed", "failed"), "akq", [10, 20, 30]), (("ok", "ok", "ok"), "akq", [10, 20, 30])],
             ["d::k"], "**KNOWN**", 0, "FAILED `d::q`: KNOWN"),
            # A retry that did not run q (the script's own record of q says fail: q is not in its report) adds nothing to
            # what a later pass must cover (Claude's round-6 P3).
            ("q:30 and q:40, one failed, then a retry without q, then both passed", "kq",
             (("ok", "failed", "ok", "failed"), "akqq", [10, 20, 30, 40]),
             [(("ok", "ok"), "ak", [10, 20]), (("ok", "ok", "ok", "ok"), "akqq", [10, 20, 30, 40])], ["d::k", "d::q"],
             "**KNOWN**", 0, "FAILED `d::q`: KNOWN")):
        open(known_file, "w").write("".join(f"ts-small\trunner\t{ts_key[1]}\td::{n}\tflaky: a race\n" for n in flaky))
        json.dump(bun_first(*first_run), open(paths[ts_key], "w"))
        for i, (kinds, names, lines) in enumerate(runs, 1):
            rep, code = bun_try(i, kinds, names, True, lines)
            for t in targets:
                retried(paths[ts_key], t, rep, code, "the unit again: bun test")
        rc, out = summary()
        check(f"a retried bun unit, by case: {label}", (f"| {ts_title} | {want} |" in out, said in out, rc), (True, True, rc_want))
    # A failure the summary does not judge reads so under "First seen at this cut" too, not KNOWN (5ce0d655: KNOWN there,
    # UNKNOWN in the details; GPT's round-6 P3).
    open(known_file, "w").write(f"ts-small\trunner\t{ts_key[1]}\td::k\tflaky: a race\nts-small\trunner\t{ts_key[1]}\td::q\tflaky: a race\n")
    prev_b = os.path.join(d, "prev-bun")
    os.makedirs(prev_b, exist_ok=True)
    json.dump([bun_first(("ok", "ok", "ok", "ok"), "akqq", [10, 20, 30, 30])], open(os.path.join(prev_b, "results.json"), "w"))
    json.dump(bun_first(("ok", "failed", "ok", "failed"), "akqq", [10, 20, 30, 30]), open(paths[ts_key], "w"))
    rep, code = bun_try(1, ("ok", "ok", "ok", "ok"), "akqq", True, [10, 20, 30, 30])
    retried(paths[ts_key], "d::k", rep, code, "the unit again: bun test")
    vf = os.path.join(d, "verdict-bun.json")
    with environ(SC_PREVIOUS=prev_b, SC_VERDICT=vf):
        rc, out = summary()
    check("first seen: a failure not judged reads UNKNOWN there as in the details",
          ([e["reading"] for e in json.load(open(vf)).get("first_seen", []) if e.get("finding") == "d::q"],
           "FAILED `d::q`: KNOWN (on the known-failure list)" in out), (["UNKNOWN"], False))
    # A retry that left nothing to read, or that did not read whole and recorded no failure of the test, adds nothing to
    # what a later pass must cover; the unit reads UNKNOWN for that retry (a44f7719: FAIL, NEW, exit 1, as a requirement
    # `*` or q:50 no later pass could meet; Claude's round-7 P1, GPT's round-7 P2).
    open(known_file, "w").write(f"ts-small\trunner\t{ts_key[1]}\td::k\tflaky: a race\nts-small\trunner\t{ts_key[1]}\td::q\tflaky: a race\n")
    g = globals()
    kept_bun_reader = g["parse_bun"]

    def raising_bun(*_a, **_k):
        raise LookupError("a reader fault no row foresaw")

    for label, first_run, retry1, retry2, target, want, rc_want, said in (
            ("its report missing, then a whole pass", (("ok", "failed", "ok"), "akq", [10, 20, 30]), "missing",
             (("ok", "ok", "ok"), "akq", [10, 20, 30]), "d::k", "**UNKNOWN**", 2, "its report is missing"),
            ("its reader raising, then a whole pass", (("ok", "failed", "ok"), "akq", [10, 20, 30]), "raises",
             (("ok", "ok", "ok"), "akq", [10, 20, 30]), "d::k", "**UNKNOWN**", 2, "the reader raised LookupError"),
            ("q:30 failed; q:50 passed in a retry that ended 134; then q:30 passed", (("ok", "ok", "failed"), "akq", [10, 20, 30]),
             ((("ok", "ok", "ok"), "akq", [10, 20, 50]), "134"), (("ok", "ok", "ok"), "akq", [10, 20, 30]), "d::q",
             "**UNKNOWN**", 2, "exit 134"),
            ("a whole failing retry, then a whole pass (the control)", (("ok", "failed", "ok"), "akq", [10, 20, 30]),
             ((("ok", "failed", "ok"), "akq", [10, 20, 30]), None), (("ok", "ok", "ok"), "akq", [10, 20, 30]), "d::k",
             "**KNOWN**", 0, "FAILED `d::k`: KNOWN")):
        json.dump(bun_first(*first_run), open(paths[ts_key], "w"))
        if retry1 in ("missing", "raises"):
            rep, code = bun_try(1, ("ok", "ok", "ok"), "akq", True, [10, 20, 30])
            if retry1 == "missing":
                os.remove(rep)
            else:
                g["parse_bun"] = raising_bun
            try:
                retried(paths[ts_key], target, rep, 1, "the unit again: bun test")
            finally:
                g["parse_bun"] = kept_bun_reader
        else:
            (kinds, names, lines), code1 = retry1
            rep, code = bun_try(1, kinds, names, True, lines)
            retried(paths[ts_key], target, rep, code1 or code, "the unit again: bun test")
        rep, code = bun_try(2, *retry2[:2], True, retry2[2])
        retried(paths[ts_key], target, rep, code, "the unit again: bun test")
        rc, out = summary()
        check(f"a retried bun unit, an incomplete retry: {label}", (f"| {ts_title} | {want} |" in out, said in out, rc),
              (True, True, rc_want))
    # A reader that raises after the report was decoded keeps the failures decoded: an unlisted sibling z failed in the
    # retry, so the unit fails by z, exit 1 (60931ac3: no failure kept, UNKNOWN, exit 2, z never named; GPT's round-8 P2).
    # A first attempt whose record holds no case identities (a record from before them) proves nothing a later pass ran:
    # the failure is not judged, UNKNOWN, exit 2 (60931ac3: a pass of a:50 cleared an a:10 failure, KNOWN, exit 0; GPT's
    # round-8 P3); with its identities, the same pass reads partial, FAIL, exit 1 (the control).
    for label, first_, retry_, raise_, want, rc_want, said in (
            ("its reader raising after an unlisted sibling failed", "real", (("ok", "ok", "ok", "failed"), "akqz", [10, 20, 30, 40]),
             True, "**FAIL**", 1, "FAILED `d::z`: **NEW**"),
            ("a first attempt without identities, then a pass of another case", "no ids", (("ok", "ok", "ok"), "akq", [10, 50, 30]),
             False, "**UNKNOWN**", 2, "a record of its failure holds no case identities"),
            ("a first attempt with identities, then a pass of another case (the control)", "real",
             (("ok", "ok", "ok"), "akq", [10, 50, 30]), False, "**FAIL**", 1, "FAILED `d::k`: **NEW**")):
        first_r = bun_first(("ok", "failed", "ok"), "akq", [10, 20, 30])
        if first_ == "no ids":
            first_r.pop("ids", None)
        json.dump(first_r, open(paths[ts_key], "w"))
        rep, code = bun_try(1, *retry_[:2], True, retry_[2])
        if raise_:
            g["parse_bun"] = raising_bun
        try:
            retried(paths[ts_key], "d::k", rep, code, "the unit again: bun test")
        finally:
            g["parse_bun"] = kept_bun_reader
        rc, out = summary()
        check(f"a retried bun unit, by case: {label}", (f"| {ts_title} | {want} |" in out, said in out, rc), (True, True, rc_want))
    # The coverage answer record_retry gives the script runs inside its guard: a fault there leaves the retry recorded,
    # not read whole, and answered `fail` (Claude's round-8 P3: outside it, nothing was recorded).
    kept_runs = g["test_runs"]

    def runs_fault(*_a, **_k):
        raise LookupError("a coverage fault no row foresaw")

    json.dump(bun_first(("ok", "failed", "ok"), "akq", [10, 20, 30]), open(paths[ts_key], "w"))
    rep, code = bun_try(1, ("ok", "ok", "ok"), "akq", True, [10, 20, 30])
    g["test_runs"] = runs_fault
    try:
        o = retried(paths[ts_key], "d::k", rep, code, "the unit again: bun test")
    finally:
        g["test_runs"] = kept_runs
    last = last_retry(paths[ts_key], "d::k")
    check("record_retry whose coverage answer raises: recorded, fail, not read whole",
          (o, last.get("outcome"), "a coverage fault no row foresaw" in last.get("not_whole", "")), ("fail", "fail", True))
    # The guard's note is on every record of that run: retry_runs tells a run by its first record, which failure_reason
    # reads, so a fault for the second test read from one run left that test NEW, exit 1 (1ecc3cf1 and 151b1777; Claude's
    # round-9 P3). Its last run was not read whole: UNKNOWN, exit 2.
    json.dump(bun_first(("ok", "failed", "failed"), "akq", [10, 20, 30]), open(paths[ts_key], "w"))
    rep, code = bun_try(1, ("ok", "ok", "ok"), "akq", True, [10, 20, 30])
    g["test_runs"] = lambda r_, f_, *a_: runs_fault() if f_ == "d::q" else kept_runs(r_, f_, *a_)
    try:
        answers = [retried(paths[ts_key], t_, rep, code, "the unit again: bun test") for t_ in ("d::k", "d::q")]
    finally:
        g["test_runs"] = kept_runs
    rc, out = summary()
    check("record_retry whose coverage answer raises for the second test read from one run: that run not read whole",
          (answers, f"| {ts_title} | **UNKNOWN** |" in out, "FAILED `d::q`: UNKNOWN (" in out, rc), (["pass", "fail"], True, True, 2))
    # A failure takes precedence over a self-skip per case, not per name: where one case of a name fails and another case
    # of the same name skips itself, the self-skip and its line stay (bc77e324 kept only the failure: a known failure
    # hid the other case's self-skip, KNOWN, exit 0; GPT's round-11 P2). The shape is run 50119878569's sc-res-ts-ca-1:
    # eight names that bun wrote twice each (test.each and same-named tests), their files and lines as bun wrote them.
    eight = [("planCodexResetRedemptions: expiring-credit", "requires live available credits for imminent salvage (count %s)",
              "test/codex-auto-reset.test.ts", "817"),
             ("CommandController /move", "holds the move gate across creation confirmation and only commits an accepted move "
              "(confirmed=%s)", "test/modes/controllers/move-command.test.ts", "386"),
             ("byte windows of a session (postgres)", "(unnamed)", "test/session/session-byte-windows.test.ts", None),
             ("byte windows of a session (mysql)", "(unnamed)", "test/session/session-byte-windows.test.ts", None),
             ("byte windows of a session (redis (server))", "(unnamed)", "test/session/session-byte-windows.test.ts", None),
             ("expanded computer APIs", "requires an actual live approval answer (%s), retaining only approved mode across "
              "helpers", "test/tools/computer.test.ts", "2568"),
             ("proc:// background jobs", "rejects service-only controls for known jobs without claiming they are missing "
              "(launch: %s)", "test/tools/proc-service.test.ts", "210"),
             ("proc:// background jobs", "kills only owned jobless agents (job manager: %s)", "test/tools/proc-service.test.ts",
              "444")]
    from xml.sax.saxutils import quoteattr

    def eight_report(fname, k_failed, n1_kinds):
        """A bun report of the unit: d::k (failed where K_FAILED), then each of the eight names twice, the first name's two
        cases as N1_KINDS says (`ok`, `failed`, or `skip`: passed, printing a skip line), every other case passing; and its
        log, bun's counts as the JUnit reader counts them. Returns (report, exit)."""
        cases = []

        def case(cls, name, file, line, kind):
            at = f" file={quoteattr(file)}" + (f" line={quoteattr(line)}" if line else "")
            inner = ("<failure/>" if kind == "failed" else
                     "<system-out>SKIP: no live credits on this runner</system-out>" if kind == "skip" else "")
            return f'<testcase name={quoteattr(name)} classname={quoteattr(cls)} time="0.1"{at}>{inner}</testcase>'
        cases.append(case("d", "k", "t.test.ts", "10", "failed" if k_failed else "ok"))
        kinds_ = ["failed" if k_failed else "ok"]
        for i_, (cls, name, file, line) in enumerate(eight):
            for j_ in range(2):
                kind = n1_kinds[j_] if i_ == 0 else "ok"
                cases.append(case(cls, name, file, line, kind))
                kinds_.append(kind)
        n_bad = kinds_.count("failed")
        rep = write(fname, '<testsuites><testsuite name="t.test.ts">' + "".join(cases) + "</testsuite></testsuites>")
        write(fname[:-len(".xml")] + ".log", f"t.test.ts:\n\n {len(kinds_) - n_bad} pass\n {n_bad} fail\n"
              f"Ran {len(kinds_)} tests across 6 files. [0.10s]\n")
        return rep, "1" if n_bad else "0"
    n1 = f"{eight[0][0]}::{eight[0][1]}"
    ts_before = open(paths[ts_key]).read()
    open(known_file, "w").write(f"ts-small\trunner\t{ts_key[1]}\td::k\tflaky: a race\n"
                                f"ts-small\trunner\t{ts_key[1]}\t{n1}\tthe host's credits\n")
    got_ = []
    for label, n1_kinds, want, rc_want in (
            ("one case of a name failed, the other case of it skipped itself", ("failed", "skip"), "**UNKNOWN**", 2),
            ("one case of a name failed, the other case of it passed (the control)", ("failed", "ok"), "**KNOWN**", 0)):
        rep, code = eight_report("eight.retry0.xml", True, ("ok", "ok"))
        json.dump(parse_bun(rep, rep[:-len(".xml")] + ".log", code, 1, *ts_key[:2]), open(paths[ts_key], "w"))
        rep, code = eight_report("eight.retry1.xml", False, n1_kinds)
        retried(paths[ts_key], "d::k", rep, code, "the unit again: bun test")
        last = last_retry(paths[ts_key], "d::k")
        rc, out = summary()
        got_.append((label, last.get("skipped"), f"| {ts_title} | {want} |" in out, rc))
    check("a retried bun unit of sc-res-ts-ca-1's shape: a same-named case's self-skip beside another case's failure", got_,
          [(got_[0][0], [n1], True, 2), (got_[1][0], [], True, 0)])
    open(paths[ts_key], "w").write(ts_before)
    # GPT's three-case probe, on a nextest unit: the flaky target passed, one `suite::q` failed (a known entry), another
    # `suite::q` printed a skip line. Its self-skip and its line are kept: UNKNOWN, exit 2 (bc77e324: KNOWN, exit 0).
    bi_key = next(k for k in paths if k[0] == "builtins")
    bi_title = dict((k, t) for t, k in ROWS)["builtins"]
    # The unit's own result file stands alone for the row (another file reporting it would read UNKNOWN: two jobs).
    bi_kept = {}
    for f_ in os.listdir(res):
        p_ = os.path.join(res, f_)
        try:
            r_ = json.load(open(p_))
        except (OSError, ValueError):
            continue
        if isinstance(r_, dict) and (r_.get("row"), r_.get("unit"), r_.get("who")) == bi_key:
            bi_kept[p_] = open(p_).read()
            os.remove(p_)

    def suite_cases(*cases_):
        return write("suite.retry1.xml", '<testsuites><testsuite name="suite">' + "".join(
            f'<testcase classname="suite" name="{n}" time="1" file="s.rs" line="{ln}">{inner}</testcase>'
            for n, ln, inner in cases_) + "</testsuite></testsuites>")
    open(paths[ts_key], "w").write(ts_kept)
    json.dump(parse_junit(suite_cases(("k", 1, '<failure message="lost">lost</failure>'), ("q", 2, ""), ("q", 3, "")),
                          "100", 1, *bi_key, (0,), (100,)), open(paths[bi_key], "w"))
    open(known_file, "w").write(f"builtins\trunner\t{bi_key[1]}\tsuite::k\tflaky: a race\n"
                                f"builtins\trunner\t{bi_key[1]}\tsuite::q\tthe host\n")
    retried(paths[bi_key], "suite::k", suite_cases(("k", 1, ""), ("q", 2, '<failure message="lost">lost</failure>'),
                                                   ("q", 3, "<system-out>SKIP: nothing to check here</system-out>")), 100)
    last = last_retry(paths[bi_key], "suite::k")
    rc, out = summary()
    check("record_retry of a nextest retry: one `suite::q` failed and another skipped itself: the self-skip kept",
          (last.get("failed"), last.get("skipped"), last.get("skip_lines"), f"| {bi_title} | **UNKNOWN** |" in out, rc),
          (["suite::q"], ["suite::q"], {"suite::q": ["SKIP: nothing to check here"]}, True, 2))
    os.remove(paths[bi_key])
    for p_, text_ in bi_kept.items():
        open(p_, "w").write(text_)
    # The script stops retrying a test only where the summary would read its retry a pass: ts.sh runs its unit again,
    # with a stand-in bun, while `sc.py retried` answers anything but `pass`. q at line 30 failed, the first retry ran q
    # at line 50 alone (as many cases, of another case), so a second retry runs and passes q:30 (a44f7719 answered `pass`
    # to the first retry and ran no second one; GPT's round-7 P2). The same holds for the second of two flaky tests read
    # from one retry run (60931ac3 answered it its raw `pass`: 2 runs, then NEW, exit 1; both round-8 reviews, P2). The
    # control: a first retry that passes q:30 ends them. Each row checks the runs of bun and the summary's verdict and exit.
    here_ = os.path.dirname(os.path.abspath(__file__))
    for label, flaky_, tries, want_runs, want_said in (
            ("only another case of the test passed in the first retry", "q",
             [["a10", "q30F"], ["a10", "q50"], ["a10", "q30"]], 3, "d::q: try 2 of 2 (the whole unit): pass"),
            ("two flaky tests, only another case of the second passed in the first retry", "aq",
             [["a10F", "q30F"], ["a10", "q50"], ["a10", "q30"]], 3, "d::q: try 2 of 2 (the whole unit): pass"),
            ("the failed case passed in the first retry (the control)", "q",
             [["a10", "q30F"], ["a10", "q30"]], 2, "d::q: try 1 of 2 (the whole unit): pass")):
        ws = os.path.join(d, f"ts-ws-{len(flaky_)}{want_runs}")
        tool_ = os.path.join(ws, "tool", ".github", "sami-checks")
        if os.path.exists(ws):
            shutil.rmtree(ws)
        shutil.copytree(here_, tool_, ignore=shutil.ignore_patterns("__pycache__", "bun-1.4.5"))
        open(os.path.join(tool_, "known-failures.txt"), "w").write(
            "".join(f"ts-ca\trunner\tshard 1/1\td::{n}\tflaky: a race\n" for n in flaky_))
        tree_ = os.path.join(ws, "tree")
        os.makedirs(os.path.join(tree_, "packages", "coding-agent", "test"))
        open(os.path.join(tree_, "packages", "coding-agent", "test", "t.test.ts"), "w").write("")
        fakebin = os.path.join(ws, "bin")
        os.makedirs(fakebin)
        count = os.path.join(ws, "count")
        # The stand-in bun: try N writes the report of TRIES[N], each case `<name><line>` with `F` for a failed one, and
        # bun's counts and summary line in its log.
        cases_sh = ""
        for i_, tr_ in enumerate(tries):
            xml = ('<testsuites><testsuite name="t.test.ts"><testsuite name="d">' + "".join(
                f'<testcase name="{c[0]}" classname="d" time="0.1" file="t.test.ts" line="{c[1:].rstrip("F")}">'
                + ("<failure/>" if c.endswith("F") else "") + "</testcase>" for c in tr_)
                + "</testsuite></testsuite></testsuites>")
            bad_ = sum(c.endswith("F") for c in tr_)
            cases_sh += (f"{i_}) printf '%s' '{xml}' > \"$out\"; printf 't.test.ts:\\n\\n {len(tr_) - bad_} pass\\n {bad_} fail\\n"
                         f"Ran {len(tr_)} tests across 1 file. [0.10s]\\n'; exit {1 if bad_ else 0} ;;\n")
        open(os.path.join(fakebin, "bun"), "w").write(
            "#!/usr/bin/env bash\nout=''\nfor a in \"$@\"; do case $a in --reporter-outfile=*) out=${a#*=} ;; esac; done\n"
            f"n=$(cat {count} 2>/dev/null || echo 0); echo $((n + 1)) > {count}\ncase $n in\n{cases_sh}esac\nexit 3\n")
        os.chmod(os.path.join(fakebin, "bun"), 0o755)
        sc_dir = os.path.join(ws, "sc")
        with open(os.path.join(ws, "ts.out"), "w") as tso:
            subprocess.run(["bash", os.path.join(tool_, "ts.sh"), "ca", "1"], stdout=tso, stderr=subprocess.STDOUT, timeout=300,
                           env=dict(os.environ, PATH=f"{fakebin}:{os.path.dirname(sys.executable)}:/usr/bin:/bin",
                                    GITHUB_WORKSPACE=ws, SC=sc_dir, SC_TREE=tree_, SC_CA_SHARDS="1"))
        ts_out = open(os.path.join(ws, "ts.out")).read()
        runs_ = int(open(count).read()) if os.path.exists(count) else 0
        # The result ts.sh wrote, as ts-small's unit here (its retries are in it), read by the summary.
        made = os.path.join(sc_dir, "res", "ts-ca-shard_1_1.json")
        verdict_, rc_ = None, None
        if os.path.exists(made):
            json.dump(json.load(open(made)) | {"row": "ts-small", "unit": ts_key[1]}, open(paths[ts_key], "w"))
            open(known_file, "w").write("".join(f"ts-small\trunner\t{ts_key[1]}\td::{n}\tflaky: a race\n" for n in flaky_))
            rc_, out = summary()
            verdict_ = next((w for w in ("**KNOWN**", "**FAIL**", "**UNKNOWN**", "**PASS**") if f"| {ts_title} | {w} |" in out), None)
        check(f"ts.sh's retries: {label}",
              (runs_, want_said in ts_out, verdict_, rc_, ts_out[-300:] if runs_ != want_runs else ""),
              (want_runs, True, "**KNOWN**", 0, ""))
    open(paths[ts_key], "w").write(ts_kept)
    # The other user's pass covers a self-skip only where every attempt of that user passed it (passed_as reads each
    # unit with its retries): a test root passed first and failed in root's retry covers nothing (de020ab5 read root's
    # first attempt only).
    silent_p = os.path.join(res, "silent.json")
    silent_kept = open(silent_p).read() if os.path.exists(silent_p) else None
    open(known_file, "w").write("set-root\troot\tomp-shell::zle_pty\tk\tflaky: a race\n")
    runner_r = result("set-runner", "omp-shell::zle_pty", "runner", "UNKNOWN", 0, 1, passed=1, tests=[("s", 1.0)],
                      self_skipped=["s"], note="1 test(s) skipped themselves")
    runner_r["skip_only"] = True
    json.dump(runner_r, open(zr, "w"))
    got_ = []
    for label, root_run, code in (("root passed it in its retry too (the control)", ev("k", "ok") + ev("s", "ok") + foot(2, 0), 0),
                                  ("root failed it in its retry", ev("k", "ok") + ev("s", "failed") + foot(1, 1), 101)):
        json.dump(result("set-root", "omp-shell::zle_pty", "root", "FAIL", 101, 1, passed=1, failed=1, failures=["k"],
                         tests=[("k", 1.0), ("s", 1.0)]), open(silent_p, "w"))
        retried(silent_p, "k", write("root.retry1.log", root_run), code, "the binary again")
        rc, out = summary()
        got_.append((label, "| omp-shell set (runner) | **PASS** |" in out, "| omp-shell set (runner) | **UNKNOWN** |" in out, rc))
    # The exit is 1 there: root's new failure of `s` fails root's row, and a fault outranks the runner row's UNKNOWN.
    check("a self-skip covered by the other user's pass, read with that user's retries", got_,
          [("root passed it in its retry too (the control)", True, False, 0), ("root failed it in its retry", False, True, 1)])
    # The other user's pass is read pooled and whole (GPT's round-9 P2s): the failures and self-skips of every attempt of a
    # (runtime, unit, user) bar the test from each result of it, a second result of that unit (gvisor-run.sh's gv-lib4 copy
    # of gv-set's run) included; a unit with a retry not read whole, or one whose reader raised, covers nothing; and a
    # self-skip decoded before a reader fault is kept with its line. 1ecc3cf1 read the runner row PASS in the first three.
    g = globals()
    kept_lt = g["parse_libtest"]
    copy_p = os.path.join(res, "silent-copy.json")
    got_, fault_rec = [], None
    for label, root_run, code, fault, copy in (
            ("root's retry skipped it itself, and the reader raised",
             ev("k", "ok") + ev("s", "ok", "SKIP: no terminal here\n") + foot(2, 0), 0, True, False),
            ("root's retry passed it, but ended 134", ev("k", "ok") + ev("s", "ok") + foot(2, 0), 134, False, False),
            ("root failed it in its retry, and a copy of root's run passed it",
             ev("k", "ok") + ev("s", "failed") + foot(1, 1), 101, False, True),
            ("root passed it in its retry, with a copy of root's run (the control)",
             ev("k", "ok") + ev("s", "ok") + foot(2, 0), 0, False, True)):
        json.dump(result("set-root", "omp-shell::zle_pty", "root", "FAIL", 101, 1, passed=1, failed=1, failures=["k"],
                         tests=[("k", 1.0), ("s", 1.0)]), open(silent_p, "w"))
        if copy:
            json.dump(result("lib4", "omp-shell::zle_pty", "root", "PASS", 0, 1, passed=2, tests=[("k", 1.0), ("s", 1.0)]),
                      open(copy_p, "w"))
        if fault:
            g["parse_libtest"] = reader_fault
        try:
            retried(silent_p, "k", write("root.retry1.log", root_run), code, "the binary again")
        finally:
            g["parse_libtest"] = kept_lt
        if fault:
            fault_rec = last_retry(silent_p, "k")
        rc, out = summary()
        got_.append((label, "| omp-shell set (runner) | **PASS** |" in out, "| omp-shell set (runner) | **UNKNOWN** |" in out))
        if copy:
            os.remove(copy_p)
    for (label, passed_, unknown_), want in zip(got_, [(False, True), (False, True), (False, True), (True, False)]):
        check(f"a self-skip covered only by a pooled pass of every attempt read whole: {label}", (passed_, unknown_), want)
    check("record_retry of a retry whose reader raises: a self-skip decoded before it kept, with its line",
          (fault_rec.get("skipped"), fault_rec.get("skip_lines"), bool(fault_rec.get("not_whole"))),
          (["s"], {"s": ["SKIP: no terminal here"]}, True))
    # A retry whose coverage reading (test_runs, record_retry's last step) raises did not read whole, though record_retry
    # saved its absence reading whole before that step: its unit covers nothing (the retry's `not_whole`, as `cover`
    # reads it beside its absence readings).
    json.dump(result("set-root", "omp-shell::zle_pty", "root", "FAIL", 101, 1, passed=1, failed=1, failures=["k"],
                     tests=[("k", 1.0), ("s", 1.0)]), open(silent_p, "w"))
    g["test_runs"] = runs_fault
    try:
        retried(silent_p, "k", write("root.retry1.log", ev("k", "ok") + ev("s", "ok") + foot(2, 0)), 0, "the binary again")
    finally:
        g["test_runs"] = kept_runs
    rc, out = summary()
    check("a self-skip covered only by a pooled pass of every attempt read whole: root's retry passed it, but its "
          "coverage reading raised",
          (bool(last_retry(silent_p, "k").get("not_whole")), "| omp-shell set (runner) | **PASS** |" in out,
           "| omp-shell set (runner) | **UNKNOWN** |" in out), (True, False, True))
    if silent_kept is None:
        os.remove(silent_p)
    else:
        open(silent_p, "w").write(silent_kept)
    # The previous cut's report holds each retry of a unit too (results.json keeps them under `retries`): a failure only a
    # retry read, there at the previous cut, is not first seen at this one (d7401105 read the previous failures of the first
    # attempt only: first seen at every cut, GPT's round-2 P2). Against a previous cut whose unit had no retry, it is (the
    # control).
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tflaky: a race\n")
    retried_unit(first_attempt(["k"]), [(evs(a="failed"), 101, ["k"])])
    prev_r = os.path.join(d, "prev-retry")
    os.makedirs(prev_r, exist_ok=True)
    got_ = []
    for prev_unit in (first_attempt(["k"]), json.load(open(zr))):
        json.dump([prev_unit], open(os.path.join(prev_r, "results.json"), "w"))
        vf = os.path.join(d, "verdict-retry.json")
        with environ(SC_PREVIOUS=prev_r, SC_VERDICT=vf):
            summary()
        got_.append([e["finding"] for e in json.load(open(vf)).get("first_seen", [])
                     if e["row"] == "set-runner" and e["kind"] == "failure"])
    check("first seen: a failure only a retry read, against a previous cut without it (the control) and with it",
          got_, [["a"], []])
    json.dump(zle_runner, open(zr, "w"))
    open(known_file, "w").write(kept_known_r)
    # A bun retry is read as its first attempt is, by parse_bun with its log: bun's `Ran N tests` line and its counts are
    # checked, and a retry whose log is missing did not read whole, its report's failures kept (d8ec8107 read the report
    # alone: `pass` for both faults; GPT's P1, Claude's P2; 14e001b6 read a missing log as nothing read: GPT's round-4 P2).
    got_ = []
    for text in (jb_text, jb_text.replace("Ran 1 test across 1 file.\n", ""), jb_text.replace(" 1 pass", " 2 pass"), None):
        if text is None:
            os.remove(jb_log)
        else:
            open(jb_log, "w").write(text)
        o = retried(rjb, "PDF pages::paints (each) page.", jb, 0, "the shard")
        last = last_retry(rjb, "PDF pages::paints (each) page.")
        got_.append((o, "summary line" in last.get("not_whole", ""), "bun counts" in last.get("not_whole", ""),
                     "its log is missing: bun.retry1.log" in last.get("not_whole", ""), bool(last.get("unread"))))
    check("record_retry of a bun retry: its log whole (the control), with no `Ran` line, with another count, missing",
          got_, [("pass", False, False, False, False), ("fail", True, False, False, False), ("fail", False, True, False, False),
                 ("fail", False, False, True, False)])
    open(jb_log, "w").write(jb_text)
    # A retried libtest test that skipped itself through a raw `NOT-RUN <name>:` line (omp-shell's spawn tests write one past
    # libtest's capture) is `skip`, as the first attempt reads it (d8ec8107: `pass`; GPT's P2, Claude's P3).
    got_ = []
    for raw in ("", "NOT-RUN k: no fork here\n"):
        open(rl, "w").write(ev("a", "ok") + ev("k", "ok") + raw + ev("q", "failed") + foot(2, 1))
        got_.append(retried(rj, "k", rl, 101, "4 threads"))
    check("record_retry of a libtest retry: the test passed (the control), the test wrote its NOT-RUN line", got_, ["pass", "skip"])
    # Retries are compared by how many cases of each name they ran: bun names a test.each case unformatted, so `each %s`
    # is two cases of one name, and a whole-unit retry that ran one of them did not run every test the unit ran
    # (9ae88b95 compared sets of names: `pass`). A test is read by every case of its name: one failed case fails it
    # (9ae88b95 read the last case of the name: `pass`).
    rje = os.path.join(d, "retry-each.json")
    json.dump(result("ts-ca", "shard 1/10", "runner", "FAIL", 1, 1, passed=2, failed=1, failures=["d::a"],
                     tests=[("d::a", 0.1), ("d::each %s", 0.1), ("d::each %s", 0.1)]) | {"ids": {"d::a": [":"]}},
              open(rje, "w"))
    each = '<testcase name="each %s" classname="d" time="0.1"{}>'

    def each_report(*kinds):
        # bun's log beside the report: its result lines, counts and summary line, as bun writes them.
        n_ok = 1 + sum(k == "ok" for k in kinds)
        write("each.retry1.log", "t.test.ts:\n(pass) d > a [0.10ms]\n"
              + "".join(f"({'pass' if k == 'ok' else 'fail'}) d > each %s [0.10ms]\n" for k in kinds)
              + f"\n {n_ok} pass\n {len(kinds) + 1 - n_ok} fail\nRan {len(kinds) + 1} tests across 1 file. [0.10s]\n")
        return write("each.retry1.xml", '<testsuites><testsuite name="t.test.ts"><testsuite name="d">'
                     '<testcase name="a" classname="d" time="0.1"/>'
                     + "".join(each.format("/") if k == "ok" else each.format("") + "<failure/></testcase>" for k in kinds)
                     + "</testsuite></testsuite></testsuites>")

    check("record_retry of a bun retry: both cases of a test.each name (the control), one of them, one of them failed",
          (retried(rje, "d::a", each_report("ok", "ok"), 0), retried(rje, "d::a", each_report("ok"), 0),
           retried(rje, "d::each %s", each_report("failed", "ok"), 1)), ("pass", "partial", "fail"))
    # Known self-skips (`skips: `, a sixth field: the skip line's start): a self-skip reads KNOWN only
    # when each of its lines starts as an entry of its row and user says; one user's entry never
    # covers the other user.
    def bx(who, skipped, lines):
        return dict(result("builtins", "omp-builtins", who, "UNKNOWN", 0, 1, passed=1,
                           tests=[("a", 1.0)] + [(s, 1.0) for s in skipped], self_skipped=skipped,
                           skip_lines={s: lines for s in skipped}), skip_only=True)

    json.dump(bx("runner", ["c"], ["c -p a b: skipped, it needs root"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(bx("root", ["c"], ["c --reflink a b: skipped, this filesystem does not clone (x)"]),
              open(os.path.join(res, "b-root.json"), "w"))
    zle_k = "set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n"
    need_root = "builtins\trunner\tomp-builtins\tc\tskips: it needs root\tc {} a b: skipped, it needs root\n"
    no_clone = "builtins\troot\tomp-builtins\tc\tskips: no clone here\tc --reflink a b: skipped, this filesystem does not clone\n"
    open(known_file, "w").write(zle_k + need_root)
    rc, out = summary()
    check("a known skip for one user only", ("SKIPPED ITSELF `c`: KNOWN (it needs root)" in out,
          "| omp-builtins, nextest default profile | **UNKNOWN** |" in out, rc), (True, True, 2))
    open(known_file, "a").write(no_clone)
    rc, out = summary()
    check("a known skip for each user", ("| omp-builtins, nextest default profile | **KNOWN** |" in out, rc), (True, 0))
    open(known_file, "w").write(zle_k + need_root.replace("builtins\trunner", "builtins\troot") + no_clone)
    rc, out = summary()
    check("a known skip listed for the other user", ("`omp-builtins` (runner): UNKNOWN: 1 test(s) skipped themselves" in out, rc),
          (True, 1))
    open(known_file, "w").write(zle_k + need_root.replace("builtins", "workspace", 1) + no_clone)
    rc, out = summary()
    check("a known skip listed for another row", ("`omp-builtins` (runner): UNKNOWN: 1 test(s) skipped themselves" in out, rc),
          (True, 2))
    open(known_file, "w").write(zle_k + need_root + no_clone)
    json.dump(bx("runner", ["c"], ["c -p a b: skipped, it needs root", "c -p a b: skipped, no FIFO"]),
              open(os.path.join(res, "b-runner.json"), "w"))
    rc, out = summary()
    check("a self-skip with one line no entry starts", ("`omp-builtins` (runner): UNKNOWN" in out, rc), (True, 2))
    # Every skip line counts: twenty lines an entry names and a twenty-first it does not is UNKNOWN
    # (CiReview at 15d6f1a9: only the first 20 lines were kept, so the 21st was never matched).
    json.dump(bx("runner", ["c"], [f"c -p a b: skipped, it needs root ({i})" for i in range(20)] + ["c -p a b: skipped, no FIFO"]),
              open(os.path.join(res, "b-runner.json"), "w"))
    rc, out = summary()
    check("a self-skip whose 21st line no entry starts", ("`omp-builtins` (runner): UNKNOWN" in out, rc), (True, 2))
    json.dump(bx("runner", ["c"], ["c -p a b: skipped, it needs root"]), open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "a").write("builtins\trunner\tomp-builtins\ta\tskips: stale\ta: skipped\n")
    rc, out = summary()
    check("a known skip whose test ran without skipping itself is to be removed",
          ("`a`: ran without skipping itself (listed: skips `a: skipped`: stale)" in out, rc), (True, 1))
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    # The ts rows read bun's raw log (bun_console, bun_log_marks). bun's JUnit report holds no test's output (bun writes
    # no <system-out>), so a test that skipped itself is seen only in its console output in the log. bun's own lines are
    # bound to the report: each case's result line, the line naming each file, and its skip counts. Every other line is
    # console output, and one in a skip form (bun_skip_line) is a self-skip that no reader can tie to one test: the unit
    # reads UNKNOWN, never PASS, and never KNOWN by known failures. 9ae88b95 read no line of the log but bun's summary
    # line and its counts: each row with a mark below read PASS (or KNOWN) there.
    kept_known = open(known_file).read()
    open(known_file, "w").write("# none\n")
    ts_key = ("ts-small", TS_SMALL[2][0], "runner")
    ts_row = f"| {dict((k, t) for t, k in ROWS)['ts-small']} |"
    ts_kept = open(paths[ts_key]).read()
    bj, bl = os.path.join(d, "bun.junit.xml"), os.path.join(d, "bun.log")

    def bun_files(junit, log, extra="", a_failed=False):
        # A nested describe's case: bun's classname names its blocks innermost first, its result line outermost first. A
        # case name over two lines whose second says `skipped:`, and a test.each name run twice, are bun's own lines.
        open(junit, "w").write(
            '<testsuites name="bun test"><testsuite name="t.test.ts" file="t.test.ts"><testsuite name="d" file="t.test.ts">'
            f'<testcase name="a" classname="d" time="0.1">{"<failure/>" if a_failed else ""}</testcase>'
            '<testcase name="b when&#10;skipped: empty" classname="d" time="0.1"/>'
            '<testcase name="each %s" classname="d" time="0.1"/><testcase name="each %s" classname="d" time="0.1"/>'
            '<testsuite name="e" file="t.test.ts"><testcase name="c is skipped" classname="e &gt; d" time="0.1"/></testsuite>'
            '</testsuite></testsuite></testsuites>')
        open(log, "w").write(
            f"bun test v1.4.5 (a7733435c)\n\nt.test.ts:\n{extra}({'fail' if a_failed else 'pass'}) d > a [0.10ms]\n"
            "(pass) d > b when\nskipped: empty [0.10ms]\n(pass) d > each %s [0.10ms]\n(pass) d > each %s [0.10ms]\n"
            "(pass) d > e > c is skipped [0.10ms]\n\n"
            f" {4 if a_failed else 5} pass\n {1 if a_failed else 0} fail\nRan 5 tests across 1 file. [0.10s]\n")

    def bun_read(code="0"):
        """parse_bun of bj and bl as ts-small's unit, its result in res, and the summary: (result, summary text)."""
        try:
            r = parse_bun(bj, bl, code, 1, *ts_key[:2])
        except Exception as e:  # noqa: BLE001 - the row names whatever escapes
            return f"raised {type(e).__name__}", ""
        json.dump(r, open(paths[ts_key], "w"))
        return r, summary()[1]

    def marks_of(r):
        return r.get("log_marks") if isinstance(r, dict) else r

    for label, extra, want, marks in (
            ("bun's own lines alone (the control)", "", "**PASS**", None),
            ("a test's raw skip line", "sql-session-x: skipped: no database URL\n", "**UNKNOWN**",
             ["bun.log: 'sql-session-x: skipped: no database URL'"]),
            ("a raw `UNKNOWN:` line", "UNKNOWN: no sparse file here\n", "**UNKNOWN**", ["bun.log: 'UNKNOWN: no sparse file here'"]),
            # `d > e > z is skipped` is as long as the report's `d > e > c is skipped`, so it is tried and not bound.
            ("a result line that names no case of the report", "(pass) d > e > z is skipped [0.10ms]\n", "**UNKNOWN**",
             ["bun.log: '(pass) d > e > z is skipped [0.10ms]'"])):
        bun_files(bj, bl, extra)
        r, out = bun_read()
        check(f"bun: {label}", (f"{ts_row} {want}" in out, marks_of(r)), (True, marks))
    # A self-skip in the log is open beside known failures too: the unit is UNKNOWN, not KNOWN (the control: KNOWN).
    open(known_file, "w").write(f"ts-small\trunner\t{ts_key[1]}\td::a\tthe host\n")
    for label, extra, want in (("a known failure alone (the control)", "", "**KNOWN**"),
                               ("a known failure and a raw skip line", "skipped: no database URL\n", "**UNKNOWN**")):
        bun_files(bj, bl, extra, a_failed=True)
        r, out = bun_read("1")
        check(f"bun: {label}", (f"{ts_row} {want}" in out, want == "**KNOWN**" or "skipped: no database URL" in out), (True, True))
    open(known_file, "w").write("# none\n")
    sk = '<testcase name="c is skipped" classname="" time="0.1"/>'
    phrase = '<testcase name="recognizes the phrase nothing to test" classname="" time="0.1"/>'

    def bun_one(cases, body, tail=None, code="0"):
        """bun_read of a report of CASES (XML) in one file, t.test.ts, and a log of bun's header, BODY and its counts (TAIL,
        else ` N pass`, ` 0 fail` and the `Ran` line for the report's cases)."""
        open(bj, "w").write(f'<testsuites name="bun test"><testsuite name="t.test.ts" file="t.test.ts">{cases}</testsuite></testsuites>')
        n = cases.count("<testcase")
        open(bl, "w").write(f"bun test v1.4.5 (a7733435c)\n\nt.test.ts:\n{body}\n"
                            + (tail if tail is not None else f" {n} pass\n 0 fail\nRan {n} tests across 1 file. [0.10s]\n"))
        return bun_read(code)

    for label, cases, body, want in (
            # A case that passed on a retry of its own (`{ retry: N }`) has one result line, `(pass) <name> (attempt N)
            # [t]`, its case's.
            ("a case whose name says skip, its result line on attempt 2", sk, "(pass) c is skipped (attempt 2) [0.10ms]", "**PASS**"),
            # bun's error (its excerpt `N | <source>` lines, caret line, message and stack) is bun's own only before the
            # result of a case that failed an attempt; before a case that passed at once it is console output (the control).
            ("an error-shaped skip line before the result of a case that passed at once", sk,
             '3 | test("c, skipping d", () => {\n          ^\nerror: boom\n      at <anonymous> (t.test.ts:3:5)\n'
             "(pass) c is skipped [0.10ms]", "**UNKNOWN**"),
            # An error whose stack line is missing is taken out nowhere: no line says where it ends and the attempt that
            # passed began.
            ("a failed attempt's error with no stack line, then a skip line, before a pass on attempt 2", sk,
             '3 | test("c", () => {\n          ^\nerror: boom\nUNKNOWN: no server here\n(pass) c is skipped (attempt 2) [0.10ms]',
             "**UNKNOWN**"),
            # bun writes its result to stderr and a test's console.log to stdout, and ts.sh joins the two: a test's write
            # without a newline is followed by bun's result on the same line. The result is read from its own start, and
            # the text before it is console output.
            ("`diagnostic: ` written before bun's result line", phrase,
             "diagnostic: (pass) recognizes the phrase nothing to test [0.10ms]", "**PASS**"),
            ("`skipped: here` written before bun's result line (the control)", phrase,
             "skipped: here(pass) recognizes the phrase nothing to test [0.10ms]", "**UNKNOWN**")):
        r, out = bun_one(cases, body)
        check(f"bun: {label}", (f"{ts_row} {want}" in out, bool(marks_of(r))), (True, want != "**PASS**"))
    # bun_errors takes each error out on its own: an error with no source excerpt (bun prints none for an error made in
    # native code, an AbortError of `c.abort()`) from its own heading line (`AbortError: ...`) through its stack; what came
    # before it stays. An error whose heading names no error is taken out nowhere: nothing bounds it. The heading is the
    # last one before the stack: a test's own print in a heading's shape before it stays.
    for label, body, marks in (
            ("an error with no excerpt whose message says skipped, after a note, before a pass on attempt 2",
             "error: the probe skipped: no URL\nAbortError: skipped: the upload\nDOMException {\n  code: 20,\n}\n"
             "      at /t.test.ts:4\n(pass) c is skipped (attempt 2) [0.10ms]",
             ["bun.log: 'error: the probe skipped: no URL'", "bun.log: 'AbortError: skipped: the upload'"]),
            ("an error with no excerpt and no heading, after a skip line, before a pass on attempt 2",
             "UNKNOWN: no server here\nthe socket went away\n      at /t.test.ts:4\n(pass) c is skipped (attempt 2) [0.10ms]",
             ["bun.log: 'UNKNOWN: no server here'"]),
            # A line before bun's excerpt is its joined first line only where its `N |` is the excerpt's number less one.
            ("a print holding `N |` with no excerpt's number before an excerpt, before a pass on attempt 2",
             'table 7 | rows skipped: none left\n3 | test("c", () => {\n          ^\nerror: boom\n'
             "      at <anonymous> (/t.test.ts:3:5)\n(pass) c is skipped (attempt 2) [0.10ms]",
             ["bun.log: 'table 7 | rows skipped: none left'"])):
        r, out = bun_one(sk, body)
        check(f"bun: {label}", (f"{ts_row} **UNKNOWN**" in out, marks_of(r)), (True, marks))
    # A skipped case's result lines, and bun's list head and count of skips, are bun's own while the count is the
    # report's skipped cases that are not todo cases; a count that is not the report's is console output.
    skc = '<testcase name="a" classname="" time="0.1"/><testcase name="c is skipped" classname="" time="0.1"><skipped/></testcase>'
    sk_tail = " 1 pass\n 1 skip\n 0 fail\nRan 2 tests across 1 file. [0.10s]\n"
    for label, body, want in (
            ("a skipped case's two result lines, the list's head and the count", "(pass) a [0.10ms]\n(skip) c is skipped\n\n"
             "1 tests skipped:\n(skip) c is skipped\n", "**PASS**"),
            ("a list head whose count is not the report's", "(pass) a [0.10ms]\n(skip) c is skipped\n\n2 tests skipped:\n"
             "(skip) c is skipped\n", "**UNKNOWN**")):
        r, out = bun_one(skc, body, sk_tail)
        check(f"bun: {label}", f"{ts_row} {want}" in out, True)
    # The Bun tests' own skip forms (grep packages/*/test and scripts for a print that says skip) are read in a bun log's
    # console output (bun_skip_line), not by SKIP_MARKER, which every other row reads: there `, skipping` and its kin are
    # forms no rule reads, and the platform rows' and the flaky nextest rows' controls plant them as such.
    bun_forms = ("transaction_timeout cases skipped: the server has no transaction_timeout",
                 "sql-session-mysql-long-path-streams: skipped: OMP_TEST_SQL_MYSQL_URL is not set",
                 "sql-session-delete-staging-collation (nondeterministic): skipped: OMP_TEST_SQL_POSTGRES_URL is not set",
                 "1 tests skipped:", "[skip] anthropic caching e2e: no gateway",
                 "  z.ai returned error (possibly rate limited), skipping overflow detection",
                 "Failed to pull gpt-oss:20b model, tests will be skipped", "[label → openai] Skipping same-model test",
                 "Skipping image test - model m doesn't support images", "Anthropic success rate: 3/4 (1 skipped)")
    check("SKIP_MARKER reads none of the Bun tests' own forms but the two it read before",
          [f for f in bun_forms if SKIP_MARKER.search(f)], [bun_forms[1], bun_forms[2]])
    check("a bun log's console output reads each skip form of the Bun tests",
          [f for f in bun_forms
           if marks_of(bun_one(phrase, f"{f}\n(pass) recognizes the phrase nothing to test [0.10ms]")[0]) != [f"bun.log: {f!r}"]],
          [])
    # A count of 0 skipped (no colon after it) and a form inside a longer word with no colon after it say no skip: no mark
    # (`(1 skipped)` above is one). An uppercase form after an uppercase letter is inside a word (`NOSKIP`); after a
    # lowercase letter or a digit it can start a write that followed one with no newline, and so can `[skip]` and a 0
    # before a form that is no count. A skip form with a colon after it, in any case, is a skip line's shape after any
    # text (`probeskipped: no device`, `CPUUNKNOWN: no device`, `attempt 0 skipped: no device`; `unskipped: 3` too).
    check("a bun log's console output reads no count of 0 skipped and no form inside a word",
          [f for f in ("checked 3 files (0 skipped)", "Anthropic success rate: 4/4 (0 skipped)", "0 skipped",
                       "checked unskipped entries", "the run cannot run twice", "flag NOSKIP is set")
           if marks_of(bun_one(phrase, f"{f}\n(pass) recognizes the phrase nothing to test [0.10ms]")[0])], [])
    check("a bun log's console output reads a form after a letter or a 0 that is no count",
          [f for f in ("probeUNKNOWN: no device", "probe[skip] no device", "probeSKIP: no device", "attempt 0 Skipping fixture",
                       "probeNOT-RUN here", "attempt 0 UNKNOWN: no device", "attempt 0 skipped: no device",
                       "shard 0 skipped: OMP_TEST_GPU is not set", "shard 0 skipped : x", "CPUUNKNOWN: no device",
                       "probeskipped: no device", "sKiPpEd: no device", "PROBESKIP: no device", "probeNot checked: x",
                       "unskipped: 3", "CPUuNkNoWn: no device", "probenOt rUn: x", "boardNOT-run: x")
           if marks_of(bun_one(phrase, f"{f}\n(pass) recognizes the phrase nothing to test [0.10ms]")[0]) != [f"bun.log: {f!r}"]],
          [])
    # bun's stack frames end with their place: `(<place>)` after the frame's name, `<place>` ending `:<line>:<col>` or
    # `:<line>` (a path may hold spaces and parentheses), `(native)`; a place with no parentheses is a path (it holds `/`
    # or `\`, starts with `node:`, `file:` or a drive letter, or is a file name with an extension). A test's print
    # `    at <words>` is no frame, also where it ends in a time or colon-numbers.
    frames = ("      at <anonymous> (/w/case.test.ts:5:46)", "      at helper (/w/helper.ts:2:42)",
              "      at async <anonymous> (/w/case.test.ts:9:21)", "      at anonymous (file:///w/case.test.ts:3:44)",
              "      at /w/case.test.ts:4", "      at map (1:11)", "      at new Promise (1:11)", "      at new Foo (/w/a.ts:3:5)",
              "      at get value (/w/a.ts:3:5)", "      at processTicksAndRejections (native:7:39)",
              "      at <anonymous> (node:assert:12:3)", "      at emit (node:events:98:22)", "      at structuredClone (native)",
              "      at x (C:\\a\\b.ts:3:5)", "      at C:\\a\\b.ts:3:5", "      at query (/w/work (copy)/case.test.ts:5:12)",
              "      at async <anonymous> (/w/work (copy)/case.test.ts:9:21)", "      at C:\\Program Files\\w\\a.ts:3:5",
              "      at eval (eval at <anonymous> (/w/a.ts:1:1), <anonymous>:1:1)", "      at node:internal/x:3:5",
              "      at file:///w/a.ts:3:5", "      at helper.ts:3:5", "      at /w/a b.ts:3:5",
              "      at <anonymous> (t.test.ts:3:5)", "      at work (bin:1:88)", "      at g (my-script:1:35)",
              "      at f (blob:6d1c9c2e-6a1f-4c3e-9b8f-2f0c4a9b1e7d:1:31)")
    # Where a print and a frame look alike, the print wins (a frame is taken out with the error, a print is kept): no frame
    # holds a skip form in its name, or in a place in parentheses that holds a blank, or `: ` in its place; a place in
    # parentheses is a path (`/`, `\`, `node:`, `file:`, `native`, a file name), a bare `<line>:<col>`, or any text with no
    # blank and no skip form that ends in `:<line>:<col>` (`bin:1:88`, a sourceURL; `my-script:1:35`, a vm filename;
    # `blob:<uuid>:1:31`); a bare place with a blank ends in `:<line>:<col>`. A real frame whose name holds a skip form
    # (`at retryUnlessSkipping (/w/a.ts:4:34)`) reads as a print: fail-closed, named in the commit's limits.
    check("bun's stack frames, and prints that are none",
          ([f for f in frames if not bun_frame(f)],
           [f for f in ("    at device check: skipped: no device", "    at the end of the list", "    at least 3 retries",
                        "    at device check: skipped: no device until 08:30:00", "    at the meeting at 10:30:00",
                        "  at offset 0x10:20:30", "    at localhost:8080", "    at 10:30:00", "    at least 3 retries (limit:5)",
                        "    at noon 12:00", "    at /dev/gpu0: skipped: no device until 08:30", "    at /dev/gpu0 until 08:30",
                        "    at /dev/gpu0: no device 08:30:00", "    at /dev/skipped 08:30:00", "    at stage 2 (retry at 10:30)",
                        "    at skipped check (/w/a.ts:3:5)", "    at x (/w/a: b.ts:3:5)",
                        "    at device check (skipped: no device until 08:30:00)", "    at stage 2 (skipped: retry at 10:30)",
                        "    at least 3 retries skipped: no device (limit:5)", "    at C:\\ skipped: no drive until 08:30",
                        "    at device check (skipped, no /dev/gpu0 until 08:30)", "    at x (skipped - see docs/gpu.md:12)",
                        "    at work (skipped:1:2)", "    at work (bin:1:2)skipped:1:2)", "    at work (bin:1:2) skipped: x",
                        "    at work (Skipping:1:2)", "    at retryUnlessSkipping (/w/a.ts:4:34)")
            if bun_frame(f)]), ([], []))
    # Each part of the reader is linear in its input: each workload below, read at a size and at sixteen times that size,
    # takes at most 40 times the CPU time (about 16 for a linear reader, 256 for a quadratic one) and under three seconds at
    # the larger size: a frame line of 100,000 characters in any shape, a run of 100,000 digits before an excerpt, 20,000
    # errors with no excerpt in one window, a console line of 180,000 characters of `(pass) y ` and of
    # `(fail) x (attempt 1) `. Three readers that were not linear took 6.4 s on 80,000 characters of ` (a:1`, 17 s on
    # `a/` * 50,000 then a blank, and 3.95 s on the console line.
    # 40 lies between the readings taken in a busy gVisor sandbox: this reader at most 22.75 by the CPU clock and 26 by wall
    # time, and one that also scans to the end of a frame line from every 32nd character at least 70.25.
    # The sizes are sampled in turn and compared by their sums, because gVisor's CPU clock can charge the same work half or
    # twice its usual time for several samples in a row.
    # Three seconds lies between the slowest workload's slowest reading there, 0.75 s for the errors with no excerpt, and
    # the fastest of those three, 3.95 s.
    one_y = ({("ok", "y", ())}, set(), 0)
    for label, work in (
            ("a frame line", lambda s: [bun_frame(b) for b in ("    at" + " (a:1" * 1250 * s, "    at" + " (a:1" * 1250 * s + ")",
                                                                "    at " + "a/" * 3125 * s, "    at " + "1:" * 3125 * s,
                                                                "    at " + "a/" * 3125 * s + " x:1",
                                                                "    at " + "a/" * 3125 * s + " x:1:1",
                                                                "    at x (" + "a/" * 3125 * s + " x:1)")]),
            ("a run of digits before an excerpt", lambda s: [bun_joined_excerpt("1" * 6250 * s + "x", n) for n in (1, None)]),
            ("errors with no excerpt", lambda s: bun_errors([p for k in range(1250 * s) for p in
                                                              ((2 * k, "Error: boom"), (2 * k + 1, "      at /w/a.ts:1:1"))])),
            ("result lines in one console line", lambda s: bun_console(
                "(pass) y " * 1250 * s + "\n" + "(fail) x (attempt 1) " * 500 * s + "\n(pass) y [0.10ms]", one_y))):
        small, large = zip(*[(call_cpu(lambda: work(1)), call_cpu(lambda: work(16))) for _ in range(3)])
        check(f"bun's reader in linear time: {label}", (min(large) < 3.0, sum(large) <= 40 * sum(small)), (True, True))
    # Which lines bun_errors takes out still decides what skip-lines reads (a line SKIP_WORD selects that no reader reads
    # fails it), though no mark: the console output of a failed attempt's excerpt-less error after a heading-shaped print
    # and a note, of an error with an excerpt of two lines, and of an error-shaped print before a case that passed at once.
    one_c = ({("ok", "c", ())}, set(), 0)
    window = ("error: setup said so\nsetup note\nAbortError: boom\nDOMException {\n  code: 20,\n}\n      at /t.test.ts:4\n"
              "after note\n(pass) c (attempt 2) [0.10ms]")
    excerpt = ('note\n1 | test("c", () => {\n2 |   throw new Error("e");\n        ^\nerror: e\n      at <anonymous> (/t.test.ts:2:9)\n'
               "(pass) c (attempt 2) [0.10ms]")
    at_once = '3 | test("c", () => {\n          ^\nerror: boom\n      at <anonymous> (/t.test.ts:3:5)\n(pass) c [0.10ms]'
    check("bun_errors: the lines of bun's errors it takes out, and the prints it keeps",
          [[part for _, part in bun_console(text, one_c)] for text in (window, excerpt, at_once)],
          [["error: setup said so", "setup note", "after note"], ["note"],
           ['3 | test("c", () => {', "          ^", "error: boom", "      at <anonymous> (/t.test.ts:3:5)"]])
    # Real bun 1.4.5 runs, bun-1.4.5/<case>/u.log.txt (the tree's .gitignore takes `*.log`) and u.junit.xml, written as
    # ts.sh's bunrun runs bun (env -i, a fresh HOME, stdin /dev/null, stdout and stderr in one log); source.txt is the test
    # file of each one-file case. skip-30 is 30 files `f01.test.ts` ... `f30.test.ts`, each with one passing test, f01
    # also with a test.skip; todo-30 is the same with a test.todo in f01 too. Each reads as bun wrote it:
    # - todo-30: bun's `1 tests skipped:` and ` 1 skip` count no todo case (a todo has its own `1 tests todo:` and ` 1 todo`),
    #   while the report marks a todo `<skipped message="TODO"/>`;
    # - skip-bracket-name: bun writes no time on a skip result, so `(skip) never called, skipping optional path [15ms]` is
    #   that case's whole name;
    # - diagnostic: `mapping status skipped: means field not read` is the same bytes as `mapping status ` written with no
    #   newline and a skip line after it: a mark; zero-skipped (`checked 3 files (0 skipped)`) and unskipped-word (`checked
    #   unskipped entries`) say no skip; skips-word (`the cache skips stale entries`) says skip in no form a reader reads
    #   (skip-lines names it below);
    # - postgres-skip: sql-session-postgres-transaction.test.ts's shape, a note the file prints when it loads
    #   (`transaction_timeout cases skipped: ...`) beside cases bun reports `(skip)` (it.skipIf): no reader can tie the
    #   note to those cases, so it is a mark;
    # - midline-unknown: a test wrote `checking filesystem... ` with no newline to stdout, then `UNKNOWN: ...` to stderr,
    #   and the log holds one line: the skip form is read where it starts; midline-healthy is the same with `done: 3
    #   files read` (the control);
    # - longest-name: cases `validates` and `validates\nskipped: a valid enum label` in one describe: the second's result
    #   line is read as its own name over two lines, not as the first's name and a console line;
    # - retry-attempt-2, retry-error-skipping, retry-expected-skipping: a test with `{ retry: 2 }` that passed on attempt
    #   2; before its result `(pass) <name> (attempt 2) [t]`, the failed attempt's error (its excerpt, message, values
    #   and stack) is taken out, but each of its lines that says skip (`Skipping`, a test name with `skipping`, a frame
    #   path under this fixture's `...-skipping` directory) stays, a mark; retry-then-skip printed `UNKNOWN: ...` on the
    #   attempt that passed, after the failed attempt's error: a mark;
    # - fail-excerpt, fail-skip-file (a stack line names test/steering-skip-render.test.ts), fail-skipped-diff (a toEqual
    #   diff shows `"status": "skipped"`), fail-shapes (an excerpt with no caret line, a multi-line message, a custom
    #   error name, a hook's error): each failed test's error is taken out but its lines that say skip, marks beside the
    #   FAIL; fail-after-note printed a skip note when its file loaded, before its first test failed: the note is a mark;
    # - retry-print-between-errors: attempt 2 printed `UNKNOWN: no device`, then `console.error(new Error(...))` (bun prints
    #   it as an error, with its excerpt and stack), and passed: each error is taken out alone, the print between stays a
    #   mark; retry-warning-between-errors: attempt 2 warned `skipped: no index yet` and threw, attempt 3 passed: a mark;
    # - abort-retry: a note printed when the file loads, then an AbortError of `c.abort()` (no excerpt: its heading,
    #   `DOMException { ... }`, one stack line) on attempt 1, a pass on attempt 2: the note is a mark; abort-fail: the note,
    #   a `Skipping cleanup: ...` print and that AbortError, and the test fails: the two skip lines are marks, the error is
    #   not; abort-no-stack: the same with `new DOMException("the upload was skipped", "AbortError")`, which bun prints with
    #   no stack line: nothing bounds it, so nothing is taken out, and its message is a mark too;
    # - midline-letter and midline-bracket: `probe` written with no newline, then `UNKNOWN: no device` or `[skip] no
    #   device` on stderr: one line, a mark; zero-attempt: `attempt 0 Skipping fixture: no device`, a 0 that is no count: a
    #   mark;
    # - retry-at-prose: the attempt that passed printed `    at device check: skipped: no device` right after the failed
    #   attempt's stack: no frame of bun's (`at <name> (<path>:<line>:<col>)`, `at <path>:<line>`), so a mark;
    # - retry-joined-excerpt: attempt 1 wrote `calling helper: ` with no newline, then helper.ts (helper.txt) threw: bun's
    #   first excerpt line joins that write (`calling helper: 1 | export function helper(skipped = false) {`); the excerpt
    #   is taken out from where it starts in the line and the write before it stays, but bun's lines that say skip (the
    #   helper's `skipped = false`, `the backup was skipped`) stay, marks; retry-joined-one-line: the
    #   same with an excerpt of one line, which the caret line follows; retry-joined-skip-prefix: the write says `skipped:
    #   no cache, calling helper: `, a mark;
    # - zero-colon: `attempt 0 skipped: no device`, a skip line whose 0 is no count: a mark; midline-upper-joined
    #   (`CPU` then `UNKNOWN: no device`, `CPUUNKNOWN: no device`) and midline-lower-joined (`probe` then `skipped: no
    #   device`): a skip form before a colon after any text, a mark; mixed-case: `sKiPpEd: no device`, a mark;
    # - retry-joined-digit: the write `calling helper for case 7` joined bun's excerpt line 1 (`... case 71 | export
    #   function helper(skipped = false) {`): the excerpt starts at the digits that make its number, and the write keeps its
    #   `7`; bun's own lines that say skip (`skipped = false`, `the backup was skipped`) stay, marks, so the row reads
    #   UNKNOWN; retry-joined-digit-one-line: the same with an excerpt of one line, whose number is the line of bun's first
    #   frame, and the write `skipped: no cache for case 7`, a mark, beside bun's lines that say skip;
    # - frames-paren-path: the test file is in a directory `work (copy)`: bun's frames `at query (.../work
    #   (copy)/case.test.ts:5:12)` end the error, which is taken out, but its excerpt line and message that say `query
    #   skipped: no rows` stay, marks, so the row reads UNKNOWN;
    # - retry-at-time, retry-at-meeting, retry-at-offset: the attempt that passed printed, right after the failed attempt's
    #   stack, `    at device check: skipped: no device until 08:30:00`, `    at the meeting, skipped: no room at
    #   10:30:00` or `  at offset 0x10 (skipped: no map) 0x10:20:30`: prose that ends in colon-numbers, no frame, so a mark;
    # - retry-joined-two-runs: the write `calling helper for case 7` joined bun's excerpt line 1, whose source holds `1 |`
    #   too (`... case 71 | export function helper(skipped = false) { /* example 1 | value */`); retry-joined-case-skip: the
    #   write `case 1 | skipped: device absent; case 7` joined bun's line 1. No reader can tell which `1 |` is bun's: the
    #   text between the two holds a skip form, so it is kept, and each reads as a mark;
    # - midline-unknown-mixed: `CPU` then `uNkNoWn: no device`, a skip form before a colon in any case: a mark;
    # - retry-joined-node-frame: the write `note case 7` joined a one-line excerpt whose first frame is `node:assert`'s;
    #   its number is that of the first frame with a path of the test's own (`helper.ts:1:69`); bun's `skipped value`
    #   lines stay, marks;
    # - retry-at-root-clock, retry-at-paren-limit, retry-at-paren-prose: the attempt that passed printed, right after the
    #   failed attempt's stack, `    at /dev/gpu0: skipped: no device until 08:30`, `    at least 3 retries skipped: no
    #   device (limit:5)`, `    at device check (skipped: no device until 08:30:00)` and `    at stage 2 (skipped: retry at
    #   10:30)`: prints that look like frames and hold a skip form, so marks; retry-at-paren-path-prose: `    at device check
    #   (skipped, no /dev/gpu0 until 08:30)`, a place in parentheses with a `/`, a blank and a skip form: a mark;
    # - retry-joined-col1-skip: the write `1 | skipped: device absent; case 7` joined bun's line 1, so the line starts with
    #   `1 |` in column one (`1 | skipped: device absent; case 71 | export function throwFromHelper() {`): which `1 |` is
    #   bun's no reader can tell, and the text between holds a skip form, so it is kept as a mark; retry-joined-col1: the
    #   same write with no skip form (`1 | device present; case 7`), so the whole line is bun's excerpt: no mark;
    # - retry-source-url, retry-vm-script: the test callback was compiled from a string, with `//# sourceURL=bin` or by
    #   node:vm with the filename `my-script`, and threw `Skipping is a display label` once: bun's only frame is `at
    #   anonymous (bin:3:117)` or `at work (my-script:1:136)`, a place with no blank and no skip form ending in
    #   `:<line>:<col>`, so a frame: the error is taken out but its lines that say `Skipping` stay, marks;
    # - the rule that no line holding a skip form is taken out with bun's error (bun_errors): retry-abort-then-time (a
    #   stackless AbortError on attempt 1, then attempt 2 printed `skipped: device absent` and `    at expected time
    #   (UTC+08:30:00)`, a print shaped as a frame), retry-joined-col1-other (the write `2 | skipped: no cache for case 7`
    #   joined bun's one-line excerpt of line 1) and retry-print-before-excerpt (`7 | skipped: device absent` printed on
    #   its own line right before bun's excerpt) each keep the skip line as a mark. The rows of fixtures whose bun error,
    #   excerpt or frame says skip (retry-attempt-2, retry-error-skipping, retry-expected-skipping, retry-joined-excerpt,
    #   ...) read those lines as marks too: no reader can tell for sure which lines of the span bun wrote.
    real = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bun-1.4.5")
    for case, code, want, marks in (("todo-30", "0", "**PASS**", None), ("skip-30", "0", "**PASS**", None),
                                    ("skip-bracket-name", "0", "**PASS**", None),
                                    ("diagnostic", "0", "**UNKNOWN**", ["bun.log: 'mapping status skipped: means field not read'"]),
                                    ("zero-skipped", "0", "**PASS**", None), ("unskipped-word", "0", "**PASS**", None),
                                    ("postgres-skip", "0", "**UNKNOWN**",
                                     ["bun.log: 'transaction_timeout cases skipped: the server has no transaction_timeout'"]),
                                    ("midline-unknown", "0", "**UNKNOWN**",
                                     ["bun.log: 'checking filesystem... UNKNOWN: no sparse file here'"]),
                                    ("midline-healthy", "0", "**PASS**", None), ("longest-name", "0", "**PASS**", None),
                                    ('retry-attempt-2', '0', '**UNKNOWN**', ['bun.log: \'3 | test("lists pages, skipping discarded ones", () => { n++; expect(n).toBe(2); }, { retry: 2 });\'']), ('retry-error-skipping', '0', '**UNKNOWN**', ['bun.log: \'5 | \\tif (n === 1) throw new Error("Skipping is a display label");\'', "bun.log: 'error: Skipping is a display label'", "bun.log: '      at <anonymous> (/work/scratch/run/session-tmp/bunfix.dK9u27/retry-error-skipping/case.test.ts:5:60)'"]),
                                    ('retry-expected-skipping', '0', '**UNKNOWN**', ['bun.log: \'5 | \\texpect(n === 1 ? "other" : "Skipping x").toBe("Skipping x");\'', 'bun.log: \'Expected: "Skipping x"\'', "bun.log: '      at <anonymous> (/work/scratch/run/session-tmp/bunfix.dK9u27/retry-expected-skipping/case.test.ts:5:43)'"]),
                                    ("retry-then-skip", "0", "**UNKNOWN**", ["bun.log: 'UNKNOWN: no server here'"]),
                                    ('fail-excerpt', '1', '**FAIL**', ['bun.log: \'2 | test("fails, skipping nothing", () => {\'']), ("fail-skip-file", "1", "**FAIL**", None),
                                    ('fail-skipped-diff', '1', '**FAIL**', ['bun.log: \'3 | \\texpect({status: "done", skip: false}).toEqual({status: "skipped", skip: true});\'', 'bun.log: \'-   "status": "skipped",\'', "bun.log: '      at <anonymous> (/work/scratch/run/session-tmp/bunfix.dK9u27/fail-skipped-diff/case.test.ts:3:40)'"]), ('fail-shapes', '1', '**FAIL**', ["bun.log: 'RangeError: from eval, skipping'", 'bun.log: \'2 | test("new Function", () => { new Function("throw new RangeError(\\\'from eval, skipping\\\')")(); });\'', 'bun.log: \'3 | test("multi-line message", () => { throw new Error("line one\\\\nline two skipped: x"); });\'', "bun.log: 'line two skipped: x'", 'bun.log: \'2 | test("new Function", () => { new Function("throw new RangeError(\\\'from eval, skipping\\\')")(); });\'', 'bun.log: \'3 | test("multi-line message", () => { throw new Error("line one\\\\nline two skipped: x"); });\'', 'bun.log: \'4 | test("custom error", () => { class MyThing extends Error { name = "MyThing"; }; throw new MyThing("Skipping"); });\'', "bun.log: 'MyThing: Skipping'", 'bun.log: \'2 | test("new Function", () => { new Function("throw new RangeError(\\\'from eval, skipping\\\')")(); });\'', 'bun.log: \'3 | test("multi-line message", () => { throw new Error("line one\\\\nline two skipped: x"); });\'', 'bun.log: \'4 | test("custom error", () => { class MyThing extends Error { name = "MyThing"; }; throw new MyThing("Skipping"); });\'', 'bun.log: \'6 | describe("hooked", () => { beforeAll(() => { throw new Error("hook skipped: z"); }); test("inner", () => { expect(1).toBe(1); }); });\'', "bun.log: 'error: hook skipped: z'"]),
                                    ('fail-after-note', '1', '**FAIL**', ["bun.log: 'sql-x: skipped: OMP_TEST_SQL_URL is not set'", 'bun.log: \'2 | console.warn("sql-x: skipped: OMP_TEST_SQL_URL is not set");\'']),
                                    ('retry-print-between-errors', '0', '**UNKNOWN**', ["bun.log: 'UNKNOWN: no device'", 'bun.log: \'6 | \\tconsole.log("UNKNOWN: no device");\'']),
                                    ('retry-warning-between-errors', '0', '**UNKNOWN**', ["bun.log: 'skipped: no index yet'", 'bun.log: \'7 | \\t\\tconsole.warn("skipped: no index yet");\'']),
                                    ("abort-retry", "0", "**UNKNOWN**", ["bun.log: 'sql-x: skipped: OMP_TEST_SQL_URL is not set'"]),
                                    ("abort-fail", "1", "**FAIL**", ["bun.log: 'sql-x: skipped: OMP_TEST_SQL_URL is not set'",
                                                                     "bun.log: 'Skipping cleanup: no server'"]),
                                    ("abort-no-stack", "1", "**FAIL**", ["bun.log: 'sql-x: skipped: OMP_TEST_SQL_URL is not set'",
                                                                         "bun.log: 'Skipping cleanup: no server'",
                                                                         "bun.log: 'AbortError: the upload was skipped'",
                                                                         "bun.log: '  message: \"the upload was skipped\",'"]),
                                    ("midline-letter", "0", "**UNKNOWN**", ["bun.log: 'probeUNKNOWN: no device'"]),
                                    ("midline-bracket", "0", "**UNKNOWN**", ["bun.log: 'probe[skip] no device'"]),
                                    ("zero-attempt", "0", "**UNKNOWN**", ["bun.log: 'attempt 0 Skipping fixture: no device'"]),
                                    ("retry-at-prose", "0", "**UNKNOWN**", ["bun.log: '    at device check: skipped: no device'"]),
                                    ('retry-joined-excerpt', '0', '**UNKNOWN**', ["bun.log: '1 | export function helper(skipped = false) {'", 'bun.log: \'2 | \\tthrow new Error("the backup was skipped");\'', "bun.log: 'error: the backup was skipped'"]), ('retry-joined-one-line', '0', '**UNKNOWN**', ['bun.log: \'1 | export function helper(skipped = false) { throw new Error("the backup was skipped"); }\'', "bun.log: 'error: the backup was skipped'"]),
                                    ('retry-joined-skip-prefix', '0', '**UNKNOWN**', ["bun.log: 'skipped: no cache, calling helper: '", "bun.log: '1 | export function helper(skipped = false) {'", 'bun.log: \'2 | \\tthrow new Error("the backup was skipped");\'', "bun.log: 'error: the backup was skipped'"]),
                                    ("zero-colon", "0", "**UNKNOWN**", ["bun.log: 'attempt 0 skipped: no device'"]),
                                    ("midline-upper-joined", "0", "**UNKNOWN**", ["bun.log: 'CPUUNKNOWN: no device'"]),
                                    ("midline-lower-joined", "0", "**UNKNOWN**", ["bun.log: 'probeskipped: no device'"]),
                                    ("mixed-case", "0", "**UNKNOWN**", ["bun.log: 'sKiPpEd: no device'"]),
                                    ('retry-joined-digit', '0', '**UNKNOWN**', ["bun.log: '1 | export function helper(skipped = false) {'", 'bun.log: \'2 | \\tthrow new Error("the backup was skipped");\'', "bun.log: 'error: the backup was skipped'"]),
                                    ('retry-joined-digit-one-line', '0', '**UNKNOWN**', ["bun.log: 'skipped: no cache for case 7'", 'bun.log: \'1 | export function helper(skipped = false) { throw new Error("the backup was skipped"); }\'', "bun.log: 'error: the backup was skipped'"]),
                                    ('frames-paren-path', '0', '**UNKNOWN**', ['bun.log: \'5 | \\tthrow new Error("query skipped: no rows");\'', "bun.log: 'error: query skipped: no rows'"]),
                                    ("retry-at-time", "0", "**UNKNOWN**",
                                     ["bun.log: '    at device check: skipped: no device until 08:30:00'"]),
                                    ("retry-at-meeting", "0", "**UNKNOWN**",
                                     ["bun.log: '    at the meeting, skipped: no room at 10:30:00'"]),
                                    ("retry-at-offset", "0", "**UNKNOWN**",
                                     ["bun.log: '  at offset 0x10 (skipped: no map) 0x10:20:30'"]),
                                    ('retry-joined-two-runs', '0', '**UNKNOWN**', ["bun.log: 'calling helper for case 71 | export function helper(skipped = false) { /* example '", 'bun.log: \'2 | \\tthrow new Error("the backup was skipped");\'', "bun.log: 'error: the backup was skipped'"]),
                                    ("retry-joined-case-skip", "0", "**UNKNOWN**",
                                     ["bun.log: 'case 1 | skipped: device absent; case 7'"]),
                                    ("retry-at-root-clock", "0", "**UNKNOWN**",
                                     ["bun.log: '    at /dev/gpu0: skipped: no device until 08:30'"]),
                                    ("retry-at-paren-limit", "0", "**UNKNOWN**",
                                     ["bun.log: '    at least 3 retries skipped: no device (limit:5)'"]),
                                    ("retry-at-paren-prose", "0", "**UNKNOWN**",
                                     ["bun.log: '    at device check (skipped: no device until 08:30:00)'",
                                      "bun.log: '    at stage 2 (skipped: retry at 10:30)'"]),
                                    ("midline-unknown-mixed", "0", "**UNKNOWN**", ["bun.log: 'CPUuNkNoWn: no device'"]),
                                    ('retry-joined-node-frame', '0', '**UNKNOWN**', ['bun.log: \'1 | import assert from "node:assert"; export function helper() { assert.strictEqual(1, 2, "skipped value"); }\'', "bun.log: 'AssertionError: skipped value'"]),
                                    ("retry-at-paren-path-prose", "0", "**UNKNOWN**",
                                     ["bun.log: '    at device check (skipped, no /dev/gpu0 until 08:30)'"]),
                                    ("retry-joined-col1-skip", "0", "**UNKNOWN**",
                                     ["bun.log: '1 | skipped: device absent; case 7'"]),
                                    ("retry-joined-col1", "0", "**PASS**", None),
                                    ('retry-source-url', '0', '**UNKNOWN**', ['bun.log: \'3 | globalThis.__n = (globalThis.__n ?? 0) + 1; if (globalThis.__n === 1) throw new Error("Skipping is a display label");\'', "bun.log: 'error: Skipping is a display label'"]), ('retry-vm-script', '0', '**UNKNOWN**', ['bun.log: \'1 | (function work() { globalThis.__m = (globalThis.__m ?? 0) + 1; if (globalThis.__m === 1) throw new Error("Skipping is a display label"); })\'', "bun.log: 'error: Skipping is a display label'"]),
                                    ("retry-abort-then-time", "0", "**UNKNOWN**", ["bun.log: 'skipped: device absent'"]),
                                    ("retry-joined-col1-other", "0", "**UNKNOWN**",
                                     ["bun.log: '2 | skipped: no cache for case 71 | export function throwFromHelper() { throw "
                                      "new Error(\"the helper failed\"); }'"]),
                                    ("retry-print-before-excerpt", "0", "**UNKNOWN**", ["bun.log: '7 | skipped: device absent'"])):
        shutil.copyfile(os.path.join(real, case, "u.junit.xml"), bj)
        shutil.copyfile(os.path.join(real, case, "u.log.txt"), bl)
        r, out = bun_read(code)
        check(f"bun 1.4.5: {case}", (f"{ts_row} {want}" in out, marks_of(r)), (True, marks))
    # A line number of more digits than Python reads as an int (4,301) is read as no number, not raised on: the joined
    # write of retry-joined-col1-other with its `2` made 4,301 digits.
    shutil.copyfile(os.path.join(real, "retry-joined-col1-other", "u.junit.xml"), bj)
    open(bl, "w").write(open(os.path.join(real, "retry-joined-col1-other", "u.log.txt")).read().replace(
        "\n2 | skipped:", "\n" + "2" * 4301 + " | skipped:"))
    r, out = bun_read("0")
    check("bun 1.4.5: retry-joined-col1-other with a line number of 4,301 digits",
          (isinstance(r, dict), f"{ts_row} **UNKNOWN**" in out), (True, True))
    # Real bun 1.5.0 output, recorded as ts.sh's bunrun runs bun (bun-1.5.0/<case>: source.txt, u.junit.xml, u.log.txt).
    # bun 1.5.0 writes a <flakyFailure> for each failed attempt of a case that passed on its own `{ retry: N }` and counts
    # the case passed: it reads FAIL, a flaky failure as nextest's is (parse_bun's counts take it as bun does), where the
    # count check read UNKNOWN before. A plain pass and a plain fail read as bun 1.4.5's do.
    real150 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "bun-1.5.0")
    for case, code, want, flaky_text, failures in (
            ("retry-pass", "0", "**FAIL**", True, ["case.test.ts::reads the rows on attempt 2"]),
            ("pass", "0", "**PASS**", False, []),
            ("fail", "1", "**FAIL**", False, ["case.test.ts::reads the rows"])):
        shutil.copyfile(os.path.join(real150, case, "u.junit.xml"), bj)
        shutil.copyfile(os.path.join(real150, case, "u.log.txt"), bl)
        r, out = bun_read(code)
        check(f"bun 1.5.0: {case}", (f"{ts_row} {want}" in out, "flaky, and not on the known-failure list" in out,
                                     r.get("failures") if isinstance(r, dict) else r, r.get("note") if isinstance(r, dict) else r),
              (True, flaky_text, failures, ""))
    # skip-lines reads each bun log's console output too (9ae88b95 read a bun log as a libtest log, which holds no record):
    # a line SKIP_WORD selects that no reader reads fails it; bun's own lines (a file whose path says skip, the skipped
    # list and count) are bound to the report; a bun log whose report is missing is not read.
    rt3 = os.path.join(d, "rt3")
    os.makedirs(os.path.join(rt3, "sc-res-ts-small", "logs"))
    os.makedirs(os.path.join(rt3, "sc-res-w", "logs"))
    open(os.path.join(rt3, "sc-res-w", "logs", "w.junit.xml"), "w").write(
        '<testsuites><testsuite name="p"><testcase classname="p" name="t" time="1"/></testsuite></testsuites>')
    t_log, t_rep = (os.path.join(rt3, "sc-res-ts-small", "logs", "ts-small-u" + x) for x in (".log", ".junit.xml"))
    sk_rep = ('<testsuites name="bun test"><testsuite name="test/skip-paths.test.ts" file="test/skip-paths.test.ts">'
              f'{skc}</testsuite></testsuites>')
    own = "(pass) a [0.10ms]\n(skip) c is skipped\n\n1 tests skipped:\n(skip) c is skipped\n\n" + sk_tail
    exf_bun = write("exc-bun.txt", "")
    for label, report, console, want in (("bun's own lines alone (the control)", sk_rep, "", "PASS"),
                                         ("a console line in a skip form no reader reads", sk_rep, "the clone skips it\n", "FAIL"),
                                         ("a Bun test's own form", sk_rep, "[skip] anthropic caching e2e: no gateway\n", "PASS"),
                                         ("its report missing", None, "", "UNKNOWN")):
        open(t_log, "w").write(f"bun test v1.4.5 (a7733435c)\n\ntest/skip-paths.test.ts:\n{console}{own}")
        if report:
            open(t_rep, "w").write(report)
        elif os.path.exists(t_rep):
            os.remove(t_rep)
        r = cmd_skip_lines(rt3, exf_bun)
        check(f"skip-lines: a bun log, {label}", (r["status"], want != "FAIL" or "'the clone skips it'" in " ".join(r["failures"]),
                                                  want != "UNKNOWN" or "ts-small-u.log" in r["note"]), (want, True, True))
    # skip-lines names the real skips-word line, which SKIP_WORD selects and no reader reads, until an entry of
    # skip-forms-not-markers.txt names it as no skip.
    shutil.copyfile(os.path.join(real, "skips-word", "u.log.txt"), t_log)
    shutil.copyfile(os.path.join(real, "skips-word", "u.junit.xml"), t_rep)
    exf_diag = write("exc-diag.txt", "packages/x/test/x.test.ts\tthe cache skips x\ta cache's policy, no skip\n")
    check("skip-lines: bun 1.4.5's skips-word log, named by no entry and by an entry",
          [(r["status"], r["failures"][:1]) for r in (cmd_skip_lines(rt3, exf) for exf in (exf_bun, exf_diag))],
          [("FAIL", ["a skip line the summary does not read: 'the cache skips stale entries', printed 1 time(s), "
                     "first by sc-res-ts-small/logs/ts-small-u.log console output"]), ("PASS", [])])
    # skip-lines reads no failed attempt's error: bun's stack line naming a file whose name says skip, a diff of values
    # that say skipped, an exception's message (each SKIP_WORD selects, and no reader reads).
    errs = []
    for case in ("fail-skip-file", "fail-skipped-diff", "fail-shapes"):
        shutil.copyfile(os.path.join(real, case, "u.log.txt"), t_log)
        shutil.copyfile(os.path.join(real, case, "u.junit.xml"), t_rep)
        r = cmd_skip_lines(rt3, exf_bun)
        errs.append((case, r["status"], r["failures"]))
    check("skip-lines: bun 1.4.5's failed tests' errors", errs,
          [(case, "PASS", []) for case in ("fail-skip-file", "fail-skipped-diff", "fail-shapes")])
    # skip-lines reads a bun log's console output by bun_skip_line's rule: a line it reads as no skip (a count of 0
    # skipped, a form inside a word) is no unread skip line either, and a line it reads as a mark is read: skip-lines PASS
    # beside parse_bun UNKNOWN means both say the summary reads the line.
    both = []
    for case in ("zero-skipped", "unskipped-word", "retry-joined-excerpt", "midline-letter", "retry-at-prose", "zero-colon",
                 "midline-upper-joined", "midline-lower-joined", "mixed-case", "midline-unknown-mixed", "retry-at-time",
                 "retry-joined-two-runs", "retry-joined-case-skip", "retry-at-root-clock", "retry-at-paren-limit",
                 "retry-at-paren-path-prose", "retry-joined-col1-skip", "retry-joined-col1", "retry-source-url"):
        shutil.copyfile(os.path.join(real, case, "u.log.txt"), t_log)
        shutil.copyfile(os.path.join(real, case, "u.junit.xml"), t_rep)
        shutil.copyfile(os.path.join(real, case, "u.junit.xml"), bj)
        shutil.copyfile(os.path.join(real, case, "u.log.txt"), bl)
        both.append((case, cmd_skip_lines(rt3, exf_bun)["status"], bun_read("0")[0]["status"]))
    check("skip-lines and parse_bun read bun 1.4.5's lines alike", both,
          [("zero-skipped", "PASS", "PASS"), ("unskipped-word", "PASS", "PASS"), ("retry-joined-excerpt", "PASS", "UNKNOWN"),
           ("midline-letter", "PASS", "UNKNOWN"), ("retry-at-prose", "PASS", "UNKNOWN"), ("zero-colon", "PASS", "UNKNOWN"),
           ("midline-upper-joined", "PASS", "UNKNOWN"), ("midline-lower-joined", "PASS", "UNKNOWN"),
           ("mixed-case", "PASS", "UNKNOWN"), ("midline-unknown-mixed", "PASS", "UNKNOWN"), ("retry-at-time", "PASS", "UNKNOWN"),
           ("retry-joined-two-runs", "PASS", "UNKNOWN"), ("retry-joined-case-skip", "PASS", "UNKNOWN"),
           ("retry-at-root-clock", "PASS", "UNKNOWN"), ("retry-at-paren-limit", "PASS", "UNKNOWN"),
           ("retry-at-paren-path-prose", "PASS", "UNKNOWN"), ("retry-joined-col1-skip", "PASS", "UNKNOWN"),
           ("retry-joined-col1", "PASS", "PASS"), ("retry-source-url", "PASS", "UNKNOWN")])
    # The same on zero-skipped's real log with its console line replaced: a count of 0 skipped and a form inside a word
    # with no colon after it read as no skip by both; a skip form before a colon after any text, in any case, read by both.
    zero_log = open(os.path.join(real, "zero-skipped", "u.log.txt")).read()
    lines = {"attempt 0 skipped: no device": "UNKNOWN", "shard 0 skipped: OMP_TEST_GPU is not set": "UNKNOWN",
             "shard 0 skipped : x": "UNKNOWN", "sKiPpEd: no device": "UNKNOWN", "Skipped: no device": "UNKNOWN",
             "unskipped: 3": "UNKNOWN", "checked 3 files (0 skipped)": "PASS", "Anthropic success rate: 4/4 (0 skipped)": "PASS",
             "0 skipped": "PASS", "checked unskipped entries": "PASS", "flag NOSKIP is set": "PASS"}
    got_lines = {}
    for line in lines:
        open(t_log, "w").write(zero_log.replace("checked 3 files (0 skipped)", line))
        shutil.copyfile(os.path.join(real, "zero-skipped", "u.junit.xml"), t_rep)
        shutil.copyfile(t_log, bl)
        shutil.copyfile(t_rep, bj)
        got_lines[line] = (cmd_skip_lines(rt3, exf_bun)["status"], bun_read("0")[0]["status"])
    check("skip-lines and parse_bun on a passing test's line: counts of 0 skipped, forms in a word, forms before a colon",
          got_lines, {line: ("PASS", want) for line, want in lines.items()})
    # A whole-unit retry of a bun unit is read with its log (ts.sh: `<unit>.retryN.xml` and `.retryN.log`), as its first
    # attempt is: a console line in a skip form there means a test of the retry skipped itself, and no reader can say it
    # was the retried one: the retried test's pass stays a pass, and the mark is an open self-skip, so the unit reads
    # UNKNOWN, as a mark of the first attempt's log does. A retry whose log is missing is no pass: it did not read whole
    # (retry_reading), so its unit reads UNKNOWN.
    open(known_file, "w").write(f"ts-small\trunner\t{ts_key[1]}\td::a\tflaky: a race\n")
    bjr, blr = os.path.join(d, "bun.retry1.xml"), os.path.join(d, "bun.retry1.log")
    for label, extra, outcome, want in (("its log clean (the control)", "", "pass", "**KNOWN**"),
                                        ("its log with a raw skip line", "skipped: nothing here\n", "pass", "**UNKNOWN**"),
                                        ("its log missing", None, "fail", "**UNKNOWN**")):
        bun_files(bj, bl, a_failed=True)
        json.dump(parse_bun(bj, bl, "1", 1, *ts_key[:2]), open(paths[ts_key], "w"))
        bun_files(bjr, blr, extra or "")
        if extra is None:
            os.remove(blr)
        got_ = retried(paths[ts_key], "d::a", bjr, 0, "the unit again: bun test")
        rc, out = summary()
        check(f"bun: a retry of a listed flaky test, {label}",
              (got_, f"{ts_row} {want}" in out,
               "its log is missing: bun.retry1.log" in out if extra is None else
               not extra or "SKIPPED ITSELF (a line of bun's log, which no reader can tie to one test) bun.retry1.log: "
                            "'skipped: nothing here'" in out),
              (outcome, True, True))
    open(paths[ts_key], "w").write(ts_kept)
    open(known_file, "w").write(kept_known)
    # Each row whose units ts.sh's `one` runs is a bun row. A row BUN_ROWS leaves out has its logs' console lines unread by
    # skip-lines, and its retries read by nextest's exits and without their logs: one in which another test failed (exit 1)
    # is then no whole reading, so the pass of the flaky test is lost, and so is a skip line of its log.
    with open(os.path.join(here_, "ts.sh"), encoding="utf-8") as f:
        ts_sh = f.read()
    one_rows = sorted(set(re.findall(r"^[ \t]+one (\S+) ", ts_sh, re.M)))
    check("BUN_ROWS: the rows whose units ts.sh's `one` runs", sorted(BUN_ROWS), one_rows)
    first_ts = os.path.join(d, "retry-ts.json")
    retry_ts = write("ts.retry1.xml", '<testsuites name="bun test"><testsuite name="t.test.ts" file="t.test.ts"><testsuite name="d" '
                     'file="t.test.ts"><testcase name="a" classname="d" time="0.1" file="t.test.ts" line="1"/><testcase name="b" '
                     'classname="d" time="0.1" file="t.test.ts" line="2"><failure/></testcase></testsuite></testsuite></testsuites>')
    write("ts.retry1.log", "bun test v1.4.5 (a7733435c)\n\nt.test.ts:\nskipped: no tty\n(pass) d > a [0.10ms]\n(fail) d > b [0.10ms]\n\n"
          " 1 pass\n 1 fail\nRan 2 tests across 1 file. [0.10s]\n")
    for row in one_rows:
        check(f"bun: the reports of a {row} unit's log and of its retry's log",
              [bun_log_report(f"{row}-u{x}.log") for x in ("", ".retry1")], [f"{row}-u.junit.xml", f"{row}-u.retry1.xml"])
        json.dump(result(row, "u", "runner", "FAIL", 1, 1, passed=1, failed=1, failures=["d::a"], tests=[("d::a", 0.1), ("d::b", 0.1)])
                  | {"ids": {"d::a": ["t.test.ts:1"]}}, open(first_ts, "w"))
        got_ = retried(first_ts, "d::a", retry_ts, 1)
        last = last_retry(first_ts, "d::a")
        check(f"bun: a {row} unit's retry is read by bun's exits and with its log",
              (got_, last.get("failed"), last.get("log_marks"), last.get("not_whole")),
              ("pass", ["d::b"], ["ts.retry1.log: 'skipped: no tty'"], None))
    # A case bun skipped in a ts-sql unit (its file found no URL) is no pass: the row reads UNKNOWN with the count, beside a
    # known failure too. The controls: every case ran, and the same skip in a ts-ca unit.
    sql_key = ("ts-sql", "mysql", "runner")
    sql_row = f"| {dict((k, t) for t, k in ROWS)['ts-sql']} |"
    sql_kept = open(paths[sql_key]).read()
    word = {"ok": "pass", "skipped": "skip", "failed": "fail"}
    for label, kinds, known, want, other in (
            ("every case ran (the control)", ("ok", "ok"), "", "**PASS**", "PASS"),
            ("a case skipped", ("ok", "skipped"), "", "**UNKNOWN**", "PASS"),
            ("every case skipped", ("skipped", "skipped"), "", "**UNKNOWN**", "PASS"),
            ("a known failure and a skipped case", ("failed", "skipped"), "ts-sql\trunner\tmysql\td::a\tthe host\n", "**UNKNOWN**", "FAIL")):
        write("sql.junit.xml", '<testsuites name="bun test"><testsuite name="t.test.ts" file="t.test.ts"><testsuite name="d" file="t.test.ts">'
              + "".join(f'<testcase name="{n}" classname="d" time="0.1">' + {"skipped": "<skipped/>", "failed": "<failure/>"}.get(k, "")
                        + "</testcase>" for n, k in zip("ab", kinds)) + "</testsuite></testsuite></testsuites>")
        write("sql.log", "bun test v1.4.5 (a7733435c)\n\nt.test.ts:\n" + "".join(f"({word[k]}) d > {n}\n" for n, k in zip("ab", kinds))
              + f"\n {kinds.count('ok')} pass\n {kinds.count('skipped')} skip\n {kinds.count('failed')} fail\nRan 2 tests across 1 file. [0.10s]\n")
        sql_files_ = os.path.join(d, "sql.junit.xml"), os.path.join(d, "sql.log"), "1" if "failed" in kinds else "0", 1
        json.dump(parse_bun(*sql_files_, *sql_key[:2]), open(paths[sql_key], "w"))
        open(known_file, "w").write(known or "# none\n")
        rc, out = summary()
        skipped_ = kinds.count("skipped")
        check(f"ts-sql: {label}", (f"{sql_row} {want}" in out, not skipped_ or f"{skipped_} case(s) skipped, and each case of this row" in out,
                                   parse_bun(*sql_files_, "ts-ca", "shard 1/10")["status"]), (True, True, other))
    open(paths[sql_key], "w").write(sql_kept)
    open(known_file, "w").write(kept_known)
    # ts.sh sql runs only where each case can: with no URL every case skips, and bun, given a file that is gone and one
    # that is there, runs the second and can end 0. It stops, naming what is missing, and writes no result. A stand-in
    # bun records the files it is given and writes a passing report.
    sql_ws = os.path.join(d, "ts-sql-ws")
    sql_bun, sql_ran = os.path.join(sql_ws, "bin", "bun"), os.path.join(sql_ws, "ran")
    os.makedirs(os.path.join(sql_ws, "tool", ".github"))
    os.makedirs(os.path.dirname(sql_bun))
    os.symlink(here_, os.path.join(sql_ws, "tool", ".github", "sami-checks"))
    with open(sql_bun, "w") as f:
        f.write("#!/usr/bin/env bash\nfor a in \"$@\"; do case $a in --reporter-outfile=*) out=${a#*=} ;; ./*) echo \"${a#./}\" >> "
                f"{sql_ran} ;; esac; done\nprintf '%s' '<testsuites><testsuite name=\"t\"><testcase name=\"a\" classname=\"\" time=\"0.1\"/>"
                "</testsuite></testsuites>' > \"$out\"\nprintf '(pass) a\\n\\n 1 pass\\n 0 fail\\nRan 1 test across 1 file. [0.10s]\\n'\n")
    os.chmod(sql_bun, 0o755)
    sql_list = re.search(r"^sql_files=\((.+)\)$", ts_sh, re.M).group(1).split()
    for label, url, gone, said in [("both files and a URL (the control)", "mysql://u@h/d", None, "BUN ts-sql mysql exit=0"),
                                   ("no URL", None, None, "::error::OMP_TEST_SQL_MYSQL_URL is not set")] + [
                                      (f"{os.path.basename(p)} is gone", "mysql://u@h/d", p, f"::error::packages/coding-agent/{p}, which")
                                      for p in sql_list]:
        for p in (os.path.join(sql_ws, "tree"), os.path.join(sql_ws, "sc")):
            shutil.rmtree(p, ignore_errors=True)
        write("ts-sql-ws/ran", "")
        for p in sql_list:
            p_ = os.path.join(sql_ws, "tree", "packages", "coding-agent", p)
            os.makedirs(os.path.dirname(p_), exist_ok=True)
            if p != gone:
                open(p_, "w").close()
        env_ = dict(os.environ, PATH=f"{os.path.dirname(sql_bun)}:{os.path.dirname(sys.executable)}:/usr/bin:/bin", GITHUB_WORKSPACE=sql_ws,
                    SC=os.path.join(sql_ws, "sc"), SC_TREE=os.path.join(sql_ws, "tree"), OMP_TEST_SQL_MYSQL_URL=url or "")
        p = subprocess.run(["bash", os.path.join(here_, "ts.sh"), "sql"], capture_output=True, text=True, timeout=300, env=env_)
        stops = url is None or gone is not None
        check(f"ts.sh sql: {label}", (p.returncode, said in p.stdout, open(sql_ran).read().split(),
                                      os.path.exists(os.path.join(sql_ws, "sc", "res", "ts-sql-mysql.json"))),
              (int(stops), True, [] if stops else sql_list, not stops))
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
        n = cases.count("<testcase ")
        with open(nj, "w") as f:
            f.write(f'<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="nextest-run" tests="{n}" failures="1" errors="0">'
                    f'<testsuite name="fixture-project::basic" tests="{n}" disabled="0" errors="0" failures="1">{cases}'
                    '</testsuite></testsuites>')
        return parse_junit(nj, str(code), 1, "builtins", "omp-builtins", "runner", (0,), (100,))

    fm4, fa = "fixture-project::basic::test_flaky_mod_4", "fixture-project::basic::test_failure_assert"
    r = nextest(cwd + flaky_mod_4, 0)
    check("nextest: exit 0 with a flaky test", (r["status"], r["passed"], r["failures"], [t["outcome"] for t in r["retries"][fm4]],
                                                r["retries"][fm4][0]["first_failure"]),
          ("FAIL", 1, [fm4], ["fail", "fail", "pass"],
           "thread 'test_flaky_mod_4' panicked at tests/basic.rs:43:9: Failed because attempt 1 % 4 != 0"))
    json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "w").write(zle_k + f"builtins\trunner\tomp-builtins\t{fm4}\tflaky: attempt % 4\n")
    rc, out = summary()
    check("nextest: a listed flaky test that passed on its own retry", (
        f"FAILED `{fm4}`: KNOWN (flaky: attempt % 4; it passed on retry 3 of 3, in its own process again: 1 of 2 tests, "
        "nextest's own retry 3 of 3; first failure: thread 'test_flaky_mod_4' panicked" in out,
        "| omp-builtins, nextest default profile | **KNOWN** |" in out, rc), (True, True, 0))
    open(known_file, "w").write(zle_k)
    rc, out = summary()
    check("nextest: an unlisted flaky test", (
        f"FAILED `{fm4}`: **NEW** (flaky, and not on the known-failure list: it passed on retry 3 of 3" in out,
        "| omp-builtins, nextest default profile | **FAIL** |" in out, rc), (True, True, 1))
    r = nextest(cwd + fail_assert + flaky_mod_4, 100)
    check("nextest: a test that failed every retry", (r["status"], r["failures"], [t["outcome"] for t in r["retries"].get(fa, [])]),
          ("FAIL", [fa, fm4], ["fail", "fail"]))
    check("nextest: a test that failed every retry, with exit 0", nextest(cwd + fail_assert, 0)["status"], "UNKNOWN")
    json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "w").write(zle_k + f"builtins\trunner\tomp-builtins\t{fm4}\tflaky: attempt % 4\n"
                                f"builtins\trunner\tomp-builtins\t{fa}\tflaky: an assertion\n")
    rc, out = summary()
    check("nextest: a listed flaky test that failed every retry", (
        f"FAILED `{fa}`: **NEW** (listed as `flaky: an assertion`, but no retry of its shape passed it: fail (in its own "
        "process again: 1 of 3 tests, nextest's own retry 1 of 2); fail" in out,
        "| omp-builtins, nextest default profile | **FAIL** |" in out, rc), (True, True, 1))
    # The last attempt of a flaky case is its own output: one that printed a skip marker checked
    # nothing, so it is `skip` (passed_attempt, as for record_retry) and the listed test reads NEW
    # (CiReview at 075957a9: it read KNOWN).
    flaky_skip = flaky_mod_4.replace("</testcase>", "<system-out>skipped: no zsh here\n</system-out></testcase>")
    r = nextest(cwd + flaky_skip, 0)
    check("nextest: a flaky test whose passing attempt printed a skip line", [t["outcome"] for t in r["retries"][fm4]],
          ["fail", "fail", "skip"])
    json.dump(r, open(os.path.join(res, "b-runner.json"), "w"))
    open(known_file, "w").write(zle_k + f"builtins\trunner\tomp-builtins\t{fm4}\tflaky: attempt % 4\n")
    rc, out = summary()
    check("nextest: a listed flaky test whose passing attempt skipped", (
        f"FAILED `{fm4}`: **NEW** (listed as `flaky: attempt % 4`, but no retry of its shape passed it" in out,
        "| omp-builtins, nextest default profile | **FAIL** |" in out, rc), (True, True, 1))
    # A case's stdout and stderr keep their line boundary: a skip line on stderr after stdout that has no
    # last newline is read (GPT review at 3c15f726: `progress` + `skipped: ...` read PASS).
    r = nextest('<testcase name="glued" classname="fixture-project::basic" time="0.1"><system-out>progress</system-out>'
                '<system-err>skipped: comparison not available\n</system-err></testcase>', 0)
    check("nextest: a skip line on stderr after stdout with no last newline", (r["self_skipped"], r["status"]),
          (["fixture-project::basic::glued"], "UNKNOWN"))
    # A case with nextest's retry elements and no record of them is UNKNOWN by name (the reading of the
    # elements planted broken: no outcome for any retry).
    g = globals()
    kept = g["nextest_attempts"]
    g["nextest_attempts"] = lambda flaky, rerun, out: []
    try:
        r = nextest(cwd + fail_assert + flaky_mod_4, 100)
    finally:
        g["nextest_attempts"] = kept
    # Not read whole, with failures: FAIL (as parse_libtest reads a stopped binary), never KNOWN; the note says why.
    check("nextest: a case with retry elements and no record", (r["status"], r["note"]),
          ("FAIL", f"not read whole: a flaky case has no recorded retry: {fa}, {fm4}"))
    open(known_file, "w").write("# none\n")
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    # A `*` entry names its test in any unit of its row (a coding-agent shard moves when a file is added).
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if (r["row"], r["unit"]) == ("ts-ca", "shard 3/10"):
            os.remove(os.path.join(res, f))
    json.dump(result("ts-ca", "shard 3/10", "runner", "FAIL", 1, 1, passed=1, failed=1, failures=["w"],
                     tests=[("w", 1.0), ("t", 1.0)]), open(os.path.join(res, "ca3.json"), "w"))
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n"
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
                     failures=["omp-shell::a::y"], tests=[("omp-shell::a::y", 1.0), ("omp-shell::a::x", 1.0)]),
              open(os.path.join(res, "macos.json"), "w"))
    open(known_file, "w").write("macos\trunner\tomp-shell\tomp-shell::a::y\tmacOS's own bash\n"
                                "set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
    rc, out = summary()
    check("a listed platform failure is KNOWN", ("| macOS: omp-shell, platform checks | **KNOWN** |" in out, rc), (True, 0))
    json.dump(result("macos", PLATFORM_CRATES, "runner", "FAIL", "100", 1, passed=1, failed=1,
                     failures=["omp-shell::a::y (TIMEOUT)"], tests=[("omp-shell::a::x", 1.0)]),
              open(os.path.join(res, "macos.json"), "w"))
    rc, out = summary()
    check("a platform timeout of a listed failure is NEW", ("| macOS: omp-shell, platform checks | **FAIL** |" in out, rc), (True, 1))
    # A platform failure's retries are nextest's own, read from the head leg's JUnit report by the
    # shared reader: a flaky entry gives KNOWN only when a retry passed (<flakyFailure> then a pass);
    # failing every try (<rerunFailure>) reads NEW; a repeat that passed is not a retry and counts
    # for nothing; a test that passed only on its retry and has no entry reads NEW, as flaky.
    def own_output(case):
        """A <testcase>'s own output as pc.py's report keeps it in passes.json: its <system-out>, then
        its <system-err>, each ending in a newline (a <flakyFailure> here holds none)."""
        from xml.sax.saxutils import unescape
        return "".join(s if s.endswith("\n") else s + "\n" for s in
                       (unescape(m) for m in re.findall(r"<system-(?:out|err)>(.*?)</system-(?:out|err)>", case, re.S)))

    def platform_run(name, line, verdict, passed, cases):
        """The macOS head leg of a run that kept passing output (keep_success_output): one JUnit repeat
        per case of transposes (a passing case without output gets libtest's), `other` passing each, and
        pc-report's passes.json holding each passing case's own output."""
        os.makedirs(os.path.join(d, name, "pc-report"))
        leg = os.path.join(d, name, "pc-results-macos-head-user-1")
        os.makedirs(leg)
        ran = "<system-out>running 1 test\ntest {} ... ok\n</system-out>"
        cases = [c if "<failure" in c or "<system-" in c else c + ran.format("transposes") for c in cases]
        write(f"{name}/pc-report/summary.md", f"| what | commit |\n|---|---|\n| head | `{commit}` |\n")
        write(f"{name}/pc-report/verdicts.tsv", f"platform\ttree\tuser\tverdict\nmacos\thead\tuser\t{line}\n")
        write(f"{name}/pc-report/tests.tsv", "platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n"
              f"macos\thead\tuser\tomp-shell::zle_widgets_pty\ttransposes\t{verdict}\t{passed}\t0\t0\t0\t0\n"
              f"macos\thead\tuser\tomp-shell::zle_widgets_pty\tother\tPASS\t{len(cases)}/{len(cases)}\t0\t0\t0\t0\n")
        write(f"{name}/pc-report/passes.json", json.dumps([
            {"platform": "macos", "tree": "head", "user": "user", "binary": "omp-shell::zle_widgets_pty", "test": "transposes",
             "outputs": [own_output(c) for c in cases if "<failure" not in c]},
            {"platform": "macos", "tree": "head", "user": "user", "binary": "omp-shell::zle_widgets_pty", "test": "other",
             "outputs": [own_output(ran.format("other"))] * len(cases)}]))
        write(f"{name}/pc-results-macos-head-user-1/meta.env", "platform=macos\ntree=head\nwho=user\nleg=1\nrun_exit=100\nrun_seconds=60\n")
        suites = "".join(f'<testsuite name="omp-shell::zle_widgets_pty@stress-{i}">'
                         f'<testcase classname="omp-shell::zle_widgets_pty" name="transposes" time="1">{c}</testcase>'
                         f'<testcase classname="omp-shell::zle_widgets_pty" name="other" time="1">{ran.format("other")}</testcase>'
                         '</testsuite>' for i, c in enumerate(cases))
        write(f"{name}/pc-results-macos-head-user-1/junit.xml", f"<testsuites>{suites}</testsuites>")
        r = {x["row"]: x for x in platform_results(os.path.join(d, name), commit)}["macos"]
        json.dump(r, open(os.path.join(res, "macos.json"), "w"))
        return r, summary()

    t = "`omp-shell::zle_widgets_pty::transposes`"
    tn = "omp-shell::zle_widgets_pty::transposes"
    failed_twice = '<failure message="left 1, right 2"/><rerunFailure message="left 1, right 2"/>'
    flaky_pass = '<flakyFailure message="no end within 30s"/>'
    flaky_entry = f"macos\trunner\tomp-shell\t{tn}\tflaky: fails 1 of 2 upstream\n"
    open(known_file, "w").write(flaky_entry + "set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
    r, (rc, out) = platform_run("pcf1", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "0/2", [failed_twice, failed_twice])
    check("a platform test listed flaky that failed every retry is NEW",
          ([x["outcome"] for x in r["retries"].get(tn, [])], {x["scope"] for x in r["retries"].get(tn, [])},
           f"FAILED {t}: **NEW** (listed as `flaky: fails 1 of 2 upstream`, but no retry of its shape passed it: fail (in its own process again" in out,
           "| macOS: omp-shell, platform checks | **FAIL** |" in out, rc),
          (["fail", "fail"], {"own-process"}, True, True, 1))
    r, (rc, out) = platform_run("pcf2", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "1/2", [failed_twice, ""])
    check("a platform test listed flaky that passed only in another repeat is NEW",
          (f"FAILED {t}: **NEW** (listed as `flaky: fails 1 of 2 upstream`, but no retry of its shape passed it" in out, rc), (True, 1))
    r, (rc, out) = platform_run("pcf3", "FLAKY (1 passed only on a retry: x) run=3 ignored=0", "FLAKY", "1/1", [flaky_pass])
    check("a platform test listed flaky that passed on its retry is KNOWN",
          ([x["outcome"] for x in r["retries"].get(tn, [])],
           f"FAILED {t}: KNOWN (flaky: fails 1 of 2 upstream; it passed on retry 1 of 1, in its own process again: 1 of 2 tests, "
           "nextest's own retry 1 of 1; first failure: no end within 30s)" in out,
           "| macOS: omp-shell, platform checks | **KNOWN** |" in out, rc),
          (["pass"], True, True, 0))
    open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
    r, (rc, out) = platform_run("pcf4", "FLAKY (1 passed only on a retry: x) run=3 ignored=0", "FLAKY", "1/1", [flaky_pass])
    check("a platform test that passed only on its retry, with no entry, is NEW and flaky",
          (f"FAILED {t}: **NEW** (flaky, and not on the known-failure list: it passed on retry 1 of 1" in out,
           "| macOS: omp-shell, platform checks | **FAIL** |" in out, rc),
          (True, True, 1))
    # A listed flaky test whose passing retry printed a skip line checked nothing on that try: the
    # shared reader (passed_attempt) gives `skip`, and the test reads NEW.
    open(known_file, "w").write(flaky_entry + "set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n")
    r, (rc, out) = platform_run("pcf5", "FLAKY (1 passed only on a retry: x) run=3 ignored=0", "FLAKY", "1/1",
                                [flaky_pass + "<system-out>skipped: no zsh here\n</system-out>"])
    check("a platform test listed flaky whose passing retry skipped is NEW",
          ([x["outcome"] for x in r["retries"].get(tn, [])],
           f"FAILED {t}: **NEW** (listed as `flaky: fails 1 of 2 upstream`, but no retry of its shape passed it: skip" in out,
           "| macOS: omp-shell, platform checks | **FAIL** |" in out, rc),
          (["skip"], True, True, 1))
    # A case with nextest's retry elements and no record of them is UNKNOWN by name (the reading of the
    # elements planted broken, as for parse_junit).
    g = globals()
    kept = g["nextest_attempts"]
    g["nextest_attempts"] = lambda flaky, rerun, out: []
    try:
        r, _ = platform_run("pcf6", "FAIL (1 failed: x) run=4 ignored=0", "FAIL", "0/2", [failed_twice, failed_twice])
    finally:
        g["nextest_attempts"] = kept
    check("a platform case with retry elements and no record", (r["status"], r["note"]),
          ("UNKNOWN", f"a flaky case has no recorded retry: {tn}"))
    # A listed flaky test whose passing retry printed a skip line on stderr after stdout that has no
    # last newline: the line starts a line of its own (junit_cases and passes.json both keep the
    # boundary), so the retry is `skip` and the test skipped itself; its failure is not taken off
    # the passes again (skip_verdict). Not KNOWN.
    r, (rc, out) = platform_run("pcf7", "FLAKY (1 passed only on a retry: x) run=2 ignored=0", "FLAKY", "1/1",
                                [flaky_pass + "<system-out>running 1 test\nprogress</system-out>"
                                 "<system-err>skipped: no tty here\n</system-err>"])
    check("a platform test listed flaky whose passing retry skipped on stderr is not KNOWN",
          ([x["outcome"] for x in r["retries"].get(tn, [])], r.get("self_skipped"), r["passed"],
           "| macOS: omp-shell, platform checks | **FAIL** |" in out, rc),
          (["skip"], [tn], 1, True, 1))
    # Self-skips on the platform rows. sami-checks.yml calls the platform checks with
    # keep_success_output, and pc.py's report writes passes.json: each test's kept output of each
    # passing attempt it counted. A test whose output holds a skip marker reads as on the Linux rows:
    # its unit UNKNOWN by name, KNOWN with a `skips: ` entry of its row, user, unit and test (its
    # entry never covers another row's, and no Linux row's pass covers it), PASS with no
    # marker, partial with a partial-skip entry's lines and witness. A passing attempt whose output
    # is empty or not in passes.json could not show a marker: its unit reads UNKNOWN.
    kept_platform = {}
    for f in os.listdir(res):
        if json.load(open(os.path.join(res, f)))["row"] in PLATFORMS:
            kept_platform[f] = open(os.path.join(res, f)).read()
            os.remove(os.path.join(res, f))
    for p in PLATFORMS:
        json.dump(result(p, PLATFORM_CRATES, "runner", "PASS", 0, 1, passed=1, tests=[("t", 1.0)]), open(os.path.join(res, f"{p}.json"), "w"))
    pskip_partial = os.path.join(d, "pskip-partial.txt")
    open(pskip_partial, "w").write("# none\n")
    pskip_not_markers = os.path.join(d, "pskip-not-markers.txt")
    open(pskip_not_markers, "w").write("# none\n")

    def known_list(entries=""):
        """The known-failure list: entries, and the set-runner row's known failure the results above hold."""
        open(known_file, "w").write("set-runner\trunner\tomp-shell::zle_pty\tk\tthe host's zsh\n" + entries)

    known_list()

    def platform_skips(name, platform, tests, passes=None, no_passes=False):
        """platform_results (pskip_partial the partial-skip list, pskip_not_markers the exceptions file) and
        the summary over one repeat: pc-report, and the head leg's JUnit report (its times). tests are
        (binary, test, output) of tests that passed, output None for one that failed. passes.json holds
        each passing test's output, with passes' changes ({(binary, test): outputs, or None for no
        entry}); no_passes leaves it out."""
        os.makedirs(os.path.join(d, name, "pc-report"))
        os.makedirs(os.path.join(d, name, f"pc-results-{platform}-head-user-1"))
        from xml.sax.saxutils import escape
        write(f"{name}/pc-results-{platform}-head-user-1/meta.env", f"platform={platform}\ntree=head\nwho=user\nleg=1\nrun_exit=0\nrun_seconds=60\n")
        write(f"{name}/pc-results-{platform}-head-user-1/junit.xml", "<testsuites><testsuite name=\"s\">" + "".join(
            f'<testcase classname="{b}" name="{t}" time="1">'
            + ('<failure message="x"/>' if o is None else f"<system-out>{escape(o)}</system-out>") + "</testcase>"
            for b, t, o in tests) + "</testsuite></testsuites>")
        fails = sum(o is None for _, _, o in tests)
        line = (f"FAIL ({fails} failed: x) run={len(tests)} ignored=0" if fails
                else f"PASS ({len(tests)} passed in 1 of 1 repeats) run={len(tests)} ignored=0")
        write(f"{name}/pc-report/summary.md", f"| what | commit |\n|---|---|\n| head | `{commit}` |\n")
        write(f"{name}/pc-report/verdicts.tsv", f"platform\ttree\tuser\tverdict\n{platform}\thead\tuser\t{line}\n")
        write(f"{name}/pc-report/tests.tsv", "platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n"
              + "".join(f"{platform}\thead\tuser\t{b}\t{t}\t" + ("FAIL\t0/1\t0\t1" if o is None else "PASS\t1/1\t0\t0") + "\t0\t0\n"
                        for b, t, o in tests))
        entries = {(b, t): [] if o is None else [o] for b, t, o in tests}
        entries.update(passes or {})
        if not no_passes:
            write(f"{name}/pc-report/passes.json", json.dumps([
                {"platform": platform, "tree": "head", "user": "user", "binary": b, "test": t, "outputs": o}
                for (b, t), o in entries.items() if o is not None]))
        r = {x["row"]: x for x in platform_results(os.path.join(d, name), commit, pskip_partial, pskip_not_markers)}[platform]
        json.dump(r, open(os.path.join(res, f"{platform}.json"), "w"))
        return r, summary()

    mac_title, runner_title = (next(t for t, k in ROWS if k == p) for p in ("macos", "set-runner"))
    ns_b, ns_t = "omp-shell::process_shell", "a_uid_without_a_password_entry_has_each_shells_defaults"
    ns_n = f"{ns_b}::{ns_t}"
    ns_line = f"UNCOMPARED: {ns_t}: no user namespace to map a uid without an entry: Err(Os {{ code: 2 }})"
    ran = "running 1 test\ntest {} ... ok\n"
    plain = ("omp-shell", "bash::ir::tests::a", ran.format("bash::ir::tests::a"))
    r, (rc, out) = platform_skips("pskip1", "macos", [plain, (ns_b, ns_t, ran.format(ns_t) + ns_line + "\n")])
    check("a macOS passing test with a skip line reads UNKNOWN, named",
          (r["self_skipped"], r["skip_lines"], r["passed"], f"| {mac_title} | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out,
           f"- **{mac_title}** `omp-shell` (runner): UNKNOWN: 1 test(s) skipped themselves here: {ns_n}" in out,
           f"- **{mac_title}** `omp-shell` (runner): SKIPPED ITSELF `{ns_n}`\n" in out, rc),
          ([ns_n], {ns_n: [ns_line]}, 1, True, True, True, 2))
    ns_entry = f"macos\trunner\tomp-shell\t{ns_n}\tskips: macOS has no user namespace\tUNCOMPARED: {ns_t}: no user namespace{{}}\n"
    known_list(ns_entry)
    rc, out = summary()
    check("a macOS self-skip with a matching skips: entry reads KNOWN",
          (f"| {mac_title} | **KNOWN** | 0 / 1 / 0 / 0 |" in out,
           f"SKIPPED ITSELF `{ns_n}`: KNOWN (macOS has no user namespace)" in out, rc), (True, True, 0))
    # A platform's entry covers no other row's self-skip, even one of the same user, unit and test.
    set_runner_lib = paths[("set-runner", PI_SHELL, "runner")]
    set_runner_kept = open(set_runner_lib).read()
    json.dump(dict(result("set-runner", PI_SHELL, "runner", "UNKNOWN", 0, 1, passed=1, tests=[("t", 1.0), (ns_n, 1.0)],
                          self_skipped=[ns_n], skip_lines={ns_n: [ns_line]}), skip_only=True), open(set_runner_lib, "w"))
    rc, out = summary()
    check("a macOS skips: entry does not cover the same self-skip on another row",
          (f"- **{runner_title}** `omp-shell` (runner): UNKNOWN: 1 test(s) skipped themselves here and passed as no other user: {ns_n}" in out,
           f"| {mac_title} | **KNOWN** |" in out, rc), (True, True, 2))
    open(set_runner_lib, "w").write(set_runner_kept)
    known_list(ns_entry.replace("UNCOMPARED: ", "UNCOMPARED: x"))
    rc, out = summary()
    check("a macOS skips: entry whose line starts otherwise leaves the self-skip UNKNOWN",
          (f"| {mac_title} | **UNKNOWN** |" in out, rc), (True, 1))
    known_list()
    # No Linux row's pass covers a platform's self-skip, even one of the same unit and test name.
    set_root_lib = paths[("set-root", PI_SHELL, "root")]
    set_root_kept = open(set_root_lib).read()
    json.dump(result("set-root", PI_SHELL, "root", "PASS", 0, 1, passed=1, tests=[(ns_n, 1.0)]), open(set_root_lib, "w"))
    rc, out = summary()
    check("a Linux pass of the same test does not cover a macOS self-skip", (f"| {mac_title} | **UNKNOWN** |" in out, rc), (True, 2))
    open(set_root_lib, "w").write(set_root_kept)
    r, (rc, out) = platform_skips("pskip3", "macos", [plain, (ns_b, ns_t, ran.format(ns_t) + "the order compares as zsh's\n")])
    check("macOS passing tests with no skip line read PASS",
          (r["self_skipped"], r["status"], f"| {mac_title} | **PASS** | 1 / 0 / 0 / 0 |" in out, rc), ([], "PASS", True, 0))
    known_list(ns_entry)
    rc, out = summary()
    check("a macOS skips: entry whose test ran without skipping itself is to be removed",
          (f"- `omp-shell` (runner) `{ns_n}`: ran without skipping itself (listed: skips `UNCOMPARED: {ns_t}: no user namespace{{}}`: "
           "macOS has no user namespace)" in out, rc), (True, 1))
    known_list()
    # A partial-skip entry: its lines with its witness pass as partial, on a platform as on Linux.
    open(pskip_partial, "w").write(f"{ns_n}\tUNCOMPARED: {{t}}: no user namespace to map a uid without an entry: {{e}}\t^the root half ran$\tthe root half covers it\n")
    r, (rc, out) = platform_skips("pskip4", "macos", [plain, (ns_b, ns_t, ns_line + "\nthe root half ran\n")])
    check("a macOS partial skip with its witness passes as partial",
          (r["self_skipped"], r["partial"], f"| {mac_title} | **PASS** |" in out, rc), ([], [[ns_n, 1, "the root half covers it"]], True, 0))
    open(pskip_partial, "w").write("# none\n")
    # A pass whose output the leg did not keep (keep_success_output off: pc.py writes "") cannot show
    # a skip marker, so its unit is UNKNOWN, named; with every failure known as well.
    c_n = "omp-shell::bash::ir::tests::c"
    r, (rc, out) = platform_skips("pskip5", "macos", [plain, ("omp-shell", "bash::ir::tests::c", "")])
    check("a macOS passing test with an empty output reads UNKNOWN, unread",
          (r["status"], r.get("unread_output"), f"| {mac_title} | **UNKNOWN** |" in out,
           f"1 test(s) passed with no output kept in the platform checks' passes.json, so a skip marker it printed cannot be read: {c_n}"
           in r["note"], rc),
          ("UNKNOWN", [c_n], True, True, 2))
    known_list("macos\trunner\tomp-shell\tomp-shell::bash::ir::tests::f\tmacOS's own\n")
    r, (rc, out) = platform_skips("pskip6", "macos", [plain, ("omp-shell", "bash::ir::tests::c", ""), ("omp-shell", "bash::ir::tests::f", None)])
    check("a known macOS failure beside a passing test with an empty output reads UNKNOWN",
          (r["status"], f"| {mac_title} | **UNKNOWN** |" in out, "every failure is known, but 1 test(s) passed with no output kept" in out, rc),
          ("FAIL", True, True, 2))
    known_list()
    # passes.json missing, or with no entry or another count than `passed` for a test: what it passed
    # was not read.
    r, (rc, out) = platform_skips("pskip10", "macos", [plain], no_passes=True)
    check("a macOS report with no passes.json reads UNKNOWN",
          (r["status"], r.get("unread_output"), "the platform checks' report has no readable passes.json" in r["note"], rc),
          ("UNKNOWN", ["omp-shell::bash::ir::tests::a"], True, 2))
    r, (rc, out) = platform_skips("pskip11", "macos", [plain, ("omp-shell", "bash::ir::tests::c", ran.format("c"))],
                                  passes={plain[:2]: None, ("omp-shell", "bash::ir::tests::c"): [ran.format("c")] * 2})
    check("a macOS test with no passes.json entry, and one with another count, read UNKNOWN",
          (r["status"], r.get("unread_output"), rc), ("UNKNOWN", ["omp-shell::bash::ir::tests::a", c_n], 2))
    # Two repeats of one test, through pc.py's own report: repeat 1 kept output that holds a skip line,
    # repeat 2 kept none. The blank attempt is unread, and the readable one is still read, so the test
    # skipped itself, by name, and is not counted as a pass (GPT review at 1d5bfa07: the blank one hid
    # the skip, and the test was counted).
    os.makedirs(os.path.join(d, "pskip12", "pc-results-macos-head-user-1"))
    write("pskip12/pc-results-macos-head-user-1/meta.env", "platform=macos\ntree=head\nwho=user\nleg=1\noffset=0\ncount=2\n"
          "partition=1/1\nlist_exit=0\nrun_exit=0\nrun_seconds=60\n")
    write("pskip12/pc-results-macos-head-user-1/list.json", json.dumps({"rust-suites": {"omp-shell": {"testcases": {
        t: {"ignored": False, "filter-match": {"status": "matches"}} for t in ("a", "mixed")}}}}))
    write("pskip12/pc-results-macos-head-user-1/junit.xml", "<testsuites>" + "".join(
        f'<testsuite name="omp-shell@stress-{i}"><testcase classname="omp-shell" name="a" time="1">'
        f"<system-out>running 1 test\ntest a ... ok\n</system-out></testcase>"
        f'<testcase classname="omp-shell" name="mixed" time="1">{out}</testcase></testsuite>'
        for i, out in enumerate(("<system-out>skipped: no tty\n</system-out>", ""))) + "</testsuites>")
    pc_env = dict(os.environ, PC_REPEAT="2", PC_LEGS="1", PC_BUILDS_JSON="[]", PC_HEAD=commit, PC_CRATES="omp-shell",
                  PC_FILTER="all()", PC_RETRIES="1", PC_TIMEOUT_MINUTES="10", PC_AS_ROOT="false",
                  PC_LEGS_JSON=json.dumps([{"platform": "macos", "tree": "head", "who": "user", "leg": 1, "offset": 0,
                                            "count": 2, "partition": 1, "partitions": 1}]))
    subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "platform-checks", "pc.py"),
                    "report", os.path.join(d, "pskip12"), os.path.join(d, "pskip12"), os.path.join(d, "pskip12", "pc-report")],
                   env=pc_env, capture_output=True, text=True)
    mixed = {e["test"]: e["outputs"] for e in json.load(open(os.path.join(d, "pskip12", "pc-report", "passes.json")))}
    r = {x["row"]: x for x in platform_results(os.path.join(d, "pskip12"), commit, pskip_partial, pskip_not_markers)}["macos"]
    check("a macOS test with one repeat's skip line kept and one repeat blank: skipped itself, unread, not a pass",
          (mixed.get("mixed"), r["status"], r["self_skipped"], r.get("unread_output"), r["passed"]),
          (["skipped: no tty\n", ""], "UNKNOWN", ["omp-shell::mixed"], ["omp-shell::mixed"], 1))
    # A skip line in a form SKIP_MARKER does not read, printed only on a platform, which the skip-lines
    # unit (it reads the Linux rows' output) never sees: the platform's unit is UNKNOWN naming it, also
    # beside known failures, until SKIP_MARKER reads it or skip-forms-not-markers.txt names it.
    flock = ("omp-shell", "bash::ir::tests::g", "flock is not supported here, skipping the rest\n")
    r, (rc, out) = platform_skips("pskip7", "macos", [plain, flock])
    check("a macOS skip line the summary does not read reads UNKNOWN, named",
          (r["status"], r.get("unread_skip_lines"), f"| {mac_title} | **UNKNOWN** |" in out, rc),
          ("UNKNOWN", ["'flock is not supported here, skipping the rest', printed by omp-shell::bash::ir::tests::g"], True, 2))
    known_list("macos\trunner\tomp-shell\tomp-shell::bash::ir::tests::f\tmacOS's own\n")
    r, (rc, out) = platform_skips("pskip8", "macos", [plain, flock, ("omp-shell", "bash::ir::tests::f", None)])
    check("a known macOS failure beside a skip line the summary does not read reads UNKNOWN",
          (r["status"], f"| {mac_title} | **UNKNOWN** |" in out, "skip line(s) of passing tests are not read" in out, rc),
          ("FAIL", True, True, 2))
    known_list()
    open(pskip_not_markers, "w").write("crates/shell/x.rs\tflock is not supported here, x\tnot a skip: a hand-made line\n")
    r, (rc, out) = platform_skips("pskip9", "macos", [plain, flock])
    check("a macOS skip line the exceptions file names reads PASS", (r["status"], r.get("unread_skip_lines"), rc), ("PASS", [], 0))
    open(pskip_not_markers, "w").write("# none\n")
    for p in PLATFORMS:
        os.remove(os.path.join(res, f"{p}.json"))
    for f, text in kept_platform.items():
        open(os.path.join(res, f), "w").write(text)
    os.remove(os.path.join(res, "macos.json"))
    json.dump(result("macos", PLATFORM_CRATES, "runner", "PASS", 0, 1, passed=1), open(os.path.join(res, "macos.json"), "w"))
    open(known_file, "w").write("# none\n")
    # A gVisor job that reports nothing: gv-builtins-root (its one unit), and the uid 1000 set shard
    # that holds the lib binary (its set unit and the lib row both come from that job).
    check("the plan names the gVisor jobs", {"gv-builtins-root", "gv-set-uid1000-1", "gv-set-root-4"} <= set(all_job_names()), True)
    check("the gVisor set jobs are the shards assign() gives", set(assign([f"b{i}" for i in range(40)], {}, GV_SET_SHARDS).values()),
          {m["shard"] for m in gvisor_matrix() if m["part"] == "set" and m["who"] == "root"})
    check("the gVisor rows expect both users", {("gv-builtins-uid1000", "omp-builtins", "uid1000"), ("gv-lib4-root", "omp-shell", "root"),
                                                ("gv-set-root", "omp-shell::zle_pty", "root")} <= set(exp), True)
    check("the map-limit control row is expected for both users", {("gv-orphan-uid1000", "testkit::suites::orphan_jobs", "uid1000"),
                                                                   ("gv-orphan-root", "testkit::suites::orphan_jobs", "root")} <= set(exp), True)
    gv_silent = [("gv-builtins-root", "omp-builtins", "root"), ("gv-set-uid1000", "omp-shell", "uid1000"), ("gv-lib4-uid1000", "omp-shell", "uid1000"),
                 ("gv-orphan-uid1000", "testkit::suites::orphan_jobs", "uid1000")]
    for k in gv_silent:
        if k in paths:
            os.rename(paths[k], paths[k] + ".planted")
    rc, out = summary()
    check("summary exit with a silent gVisor job", rc, 1)
    check("a silent gVisor builtins job reads UNKNOWN", "| omp-builtins, nextest default profile, gVisor (root) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("a silent gVisor builtins job is named", "`omp-builtins` (root): UNKNOWN: no result" in out, True)
    check("a silent gVisor set shard reads UNKNOWN", "| omp-shell set, gVisor (uid 1000) | **UNKNOWN** | 1 / 0 / 0 / 1 |" in out, True)
    check("its control row reads UNKNOWN", "| omp-shell orphan_jobs at 4 threads, gVisor: the map-limit control (uid 1000) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("its lib row reads UNKNOWN", "| omp-shell lib, one process, 4 threads, gVisor (uid 1000) | **UNKNOWN** | 0 / 0 / 0 / 1 |" in out, True)
    check("the other gVisor rows pass", "| omp-builtins, nextest default profile, gVisor (uid 1000) | **PASS** | 1 / 0 / 0 / 0 |" in out
          and "| omp-shell set, gVisor (root) | **PASS** | 2 / 0 / 0 / 0 |" in out, True)
    # A gVisor unit that ran and failed reads FAIL with its test named.
    for k in gv_silent:
        if k in paths:
            os.rename(paths[k] + ".planted", paths[k])
    json.dump(result("gv-builtins-root", "omp-builtins", "root", "FAIL", 100, 1, passed=1, failed=1, failures=["omp-builtins::cp::tests::x"]),
              open(paths.get(("gv-builtins-root", "omp-builtins", "root"), os.path.join(res, "gv-builtins-root.json")), "w"))
    rc, out = summary()
    check("a failing gVisor unit fails its row", ("| omp-builtins, nextest default profile, gVisor (root) | **FAIL** | 0 / 0 / 1 / 0 |" in out, rc), (True, 1))
    check("a failing gVisor test is named", "`omp-builtins` (root): FAILED `omp-builtins::cp::tests::x`: **NEW**" in out, True)
    # A gVisor row's failure that the list names under its gVisor row key reads KNOWN.
    open(known_file, "w").write("gv-builtins-root\troot\tomp-builtins\tomp-builtins::cp::tests::x\tthe host's too\n")
    rc, out = summary()
    check("a listed gVisor failure is KNOWN", "| omp-builtins, nextest default profile, gVisor (root) | **KNOWN** | 0 / 1 / 0 / 0 |" in out, True)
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
        '    eprintln!("year {year}: SystemTime cannot represent it on this platform; skipping");\n'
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
           "crates/c/src/more.rs:4: 'this system carries no TCP urgent data: the mark is not checked'",
           "crates/c/src/more.rs:5: 'year x: SystemTime cannot represent it on this platform; skipping'"])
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
    # The passing attempt of a flaky nextest case is read too: its last attempt is the case's own output.
    os.remove(os.path.join(rt, "sc-res-w", "logs", "set.log"))
    with open(os.path.join(rt, "sc-res-w", "logs", "fl.junit.xml"), "w") as f:
        f.write('<testsuites><testsuite name="p"><testcase classname="p" name="fl" time="1"><flakyFailure message="x"/>'
                '<system-out>running 1 test\nno clone here, skipping quietly\n</system-out></testcase></testsuite></testsuites>')
    r = cmd_skip_lines(rt, exf)
    check("skip-lines reads a flaky case's passing attempt", (r["status"], r["failures"]),
          ("FAIL", ["a skip line the summary does not read: 'no clone here, skipping quietly', printed 1 time(s), "
                    "first by sc-res-w/logs/fl.junit.xml p::fl"]))
    os.remove(os.path.join(rt, "sc-res-w", "logs", "fl.junit.xml"))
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
    check("summary without a binary list", ("| omp-shell set (runner) | **UNKNOWN** | - |" in out, rc), (True, 1))
    check("summary without a binary list (gVisor)", "| omp-shell set, gVisor (root) | **UNKNOWN** | - |" in out, True)

    # Known skips for the gVisor rows (known-failures.txt `skips: `): an entry for a gVisor row clears
    # that row's self-skip; the same skip in a host row stays open.
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"] in ("builtins", "gv-builtins-uid1000", "gv-builtins-root"):
            os.remove(os.path.join(res, f))
    gline = "skipped: under gVisor an attribute set after the mode changed is refused in some runs"

    def gskip(row, who):
        return dict(result(row, "omp-builtins", who, "UNKNOWN", 0, 1, passed=1, tests=[("a", 1.0), ("ro", 1.0)],
                           self_skipped=["ro"], skip_lines={"ro": [gline]}), skip_only=True)
    for row, who in (("gv-builtins-uid1000", "uid1000"), ("gv-builtins-root", "root"), ("builtins", "runner"), ("builtins", "root")):
        json.dump(gskip(row, who), open(os.path.join(res, f"ks-{row}-{who}.json"), "w"))
    open(known_file, "w").write("".join(f"gv-builtins-{w}\t{w}\tomp-builtins\tro\tskips: gVisor\tskipped: under gVisor {{}}\n" for w in GV_WHO))
    rc, out = summary()
    check("a gVisor known skip clears its gVisor row", ("| omp-builtins, nextest default profile, gVisor (root) | **KNOWN** |" in out,
          "| omp-builtins, nextest default profile, gVisor (uid 1000) | **KNOWN** |" in out), (True, True))
    check("the same skip in a host row stays open", "| omp-builtins, nextest default profile | **UNKNOWN** |" in out, True)
    open(known_file, "w").write("# none\n")
    # A gVisor self-skip is covered by the other user's gVisor pass, never by a host row's.
    def gnx(who, skipped, passed):
        return dict(result(f"gv-builtins-{who}", "omp-builtins", who, "UNKNOWN" if skipped else "PASS", 0, 1, passed=len(passed),
                           tests=[(n, 1.0) for n in passed + skipped], self_skipped=skipped), skip_only=bool(skipped))
    for f in os.listdir(res):
        r = json.load(open(os.path.join(res, f)))
        if r["row"].startswith("gv-builtins") or r["row"] == "builtins":
            os.remove(os.path.join(res, f))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    json.dump(gnx("uid1000", ["c"], ["a"]), open(os.path.join(res, "gb-uid1000.json"), "w"))
    json.dump(gnx("root", ["c"], ["a"]), open(os.path.join(res, "gb-root.json"), "w"))
    rc, out = summary()
    check("a gVisor self-skip is not covered by a host pass", "| omp-builtins, nextest default profile, gVisor (uid 1000) | **UNKNOWN** |" in out, True)
    json.dump(gnx("root", [], ["a", "c"]), open(os.path.join(res, "gb-root.json"), "w"))
    rc, out = summary()
    check("a gVisor self-skip is covered by the other user's gVisor pass",
          "| omp-builtins, nextest default profile, gVisor (uid 1000) | **PASS** |" in out, True)

    # A proven absence (`absent: `, a sixth field: the probe's whole line). On a gVisor row the test's
    # run-time probe records what it found missing in a file named for the test in SC_ABSENT_DIR, a directory
    # the runner makes empty for each run of the unit (omp_shell::testkit::absent); the reader lists it
    # (absent_records). A test whose record is exactly its entry's line, and which printed no other skip line
    # and did not fail, reads ABSENT: no pass and no failure; a unit whose only open self-skips are such
    # tests reads PASS, its row says how many, and a section names each. Every other reading fails the
    # unit, and a directory that cannot be listed reads UNKNOWN.
    # The omp-shell rows need the binary list again (taken away above); it is taken away again at the end.
    json.dump(meta, open(os.path.join(build, "binaries-metadata.json"), "w"))
    ab_key = ("gv-lib4-uid1000", "omp-shell", "uid1000")
    ab_kept = {k: open(paths[k]).read() for k in paths if k[0].startswith("gv-lib4") or k[0] == "lib4"}
    ab_log = os.path.join(d, "absent.log")
    busy, busy_s = "sys::spawn::unix::tests::a_busy_program_runs", "a_busy_program_runs"
    fifo_t, fifo_s = "sys::fs::fifo::tests::a_sticky_fifo", "a_sticky_fifo"
    busy_line = "NOT-RUN a_busy_program_runs: ABSENT: ETXTBSY: a program held open for writing ran (exit status: 0)"
    fifo_line = "ABSENT: fs.protected_fifos: /proc/sys/fs/protected_fifos: No such file or directory (os error 2)"
    ab_why = "absent: gVisor has no ETXTBSY (pkg/sentry/vfs/write_count.go:22-26 at release-20261116.0)"
    fifo_why = "absent: gVisor has no fs.protected_fifos (pkg/sentry/fsimpl/proc/tasks_sys.go:240-251 at release-20261116.0)"
    ab_entries = (f"gv-lib4-uid1000\tuid1000\tomp-shell\t{busy}\t{ab_why}\t{busy_line}\n"
                  f"gv-lib4-uid1000\tuid1000\tomp-shell\t{fifo_t}\t{fifo_why}\t{fifo_line}\n")
    ab_row, ab_root_row = ("| omp-shell lib, one process, 4 threads, gVisor (uid 1000) |",
                           "| omp-shell lib, one process, 4 threads, gVisor (root) |")
    ab_dirs = iter(range(1_000_000))

    def libtest_log(tests, path=ab_log):
        """A libtest log at PATH of tests ([(name, event, captured output)]); its exit code."""
        ok = sum(1 for _, e, _ in tests if e == "ok")
        bad = sum(1 for _, e, _ in tests if e == "failed")
        text = json.dumps({"type": "suite", "event": "started", "test_count": len(tests)}) + "\n"
        for n, e, o in tests:
            text += json.dumps({"type": "test", "event": "started", "name": n}) + "\n"
            text += json.dumps({"type": "test", "event": e, "name": n, "stdout": o, "exec_time": 0.1}) + "\n"
        text += json.dumps({"type": "suite", "event": "failed" if bad else "ok", "passed": ok, "failed": bad, "ignored": 0}) + "\n"
        open(path, "w").write(text)
        return "101" if bad else "0"

    def records(recs):
        """A new directory of absence records ({file name: content}), or a path that is not there for None."""
        p = os.path.join(d, f"absent-records-{next(ab_dirs)}")
        if recs is not None:
            os.makedirs(p)
            for name, text in recs.items():
                open(os.path.join(p, name), "w").write(text)
        return p

    def lib_run(tests, recs, key=ab_key, given=True):
        """key's unit from a libtest log of tests and a directory of records (recs, None: no directory; given
        False: no directory named)."""
        code = libtest_log(tests)
        r = parse_libtest(ab_log, code, 1, *key, absent_dir=records(recs) if given else None)
        json.dump(r, open(paths[key], "w"))
        return r

    def lib_reset():
        for k, text in ab_kept.items():
            open(paths[k], "w").write(text)

    both = [("x", "ok", ""), (busy, "ok", ""), (fifo_t, "ok", "")]
    both_recs = {busy_s: busy_line, fifo_s: fifo_line}
    check("absent: an absence line is a skip marker, and a word the skip-forms rule selects",
          ([bool(SKIP_MARKER.search(x)) for x in (fifo_line, busy_line, "cp --reflink=always: ABSENT: FICLONE: x")],
           [bool(SKIP_WORD.search(x)) for x in (fifo_line, "the entry is absent: none")]), ([True] * 3, [True, False]))
    open(known_file, "w").write(ab_entries)
    r = lib_run(both, both_recs)
    rc, out = summary()
    check("absent: each record that is its entry's line reads ABSENT; the unit and its row PASS, the row counting them, "
          "a section naming each",
          (r["absent_lines"], f"{ab_row} **PASS** (2 absent) | 1 / 0 / 0 / 0 | 1 / 0 / 0 / 2 |" in out,
           "### Absent here: 2 test(s) whose run-time probe found what they need missing" in out,
           f"- **omp-shell lib, one process, 4 threads, gVisor (uid 1000)** `omp-shell` (uid1000): ABSENT `{busy}`: "
           f"`{busy_line}`: {ab_why[len('absent: '):]}" in out,
           f"SKIPPED ITSELF `{busy}`" in out, "2 test(s) read ABSENT" in out, '"absent":2' in out),
          ({busy: [busy_line], fifo_t: [fifo_line]}, True, True, True, False, True, True))
    lib_run(both, {busy_s: busy_line, fifo_s: fifo_line.replace("(os error 2)", "(os error 3)")})
    rc, out = summary()
    check("absent: a record one byte from its entry's line fails the unit",
          (f"{ab_row} **FAIL**" in out, f"FAILED `{fifo_t} (absent: its record holds a line its `absent:` entry does not "
           f"name: {fifo_line.replace('2)', '3)')!r})`: **NEW**" in out, rc), (True, True, 1))
    open(known_file, "w").write(ab_entries.splitlines(True)[0])
    lib_run(both, both_recs)
    rc, out = summary()
    check("absent: a record no entry names fails the unit",
          (f"{ab_row} **FAIL** (1 absent)" in out, f"FAILED `{fifo_t} (absent: it recorded an absence no `absent:` entry "
           f"names for this row, user and unit: {fifo_line!r})`: **NEW**" in out, rc), (True, True, 1))
    open(known_file, "w").write(ab_entries)
    lib_run(both, {busy_s: busy_line})
    rc, out = summary()
    check("absent: an entry whose test recorded nothing fails the unit",
          (f"{ab_row} **FAIL** (1 absent)" in out, f"FAILED `{fifo_t} (absent: it recorded no absence, so the capability "
           "is here or the test no longer probes for it; remove the entry if it is here)`: **NEW**" in out, rc), (True, True, 1))
    for label, out_ in (("another skip line", "UNKNOWN: fs.protected_fifos is 0; nothing was checked\n"),
                        ("a printed absence line", fifo_line + "\n")):
        lib_run([("x", "ok", ""), (busy, "ok", ""), (fifo_t, "ok", out_)], both_recs)
        rc, out = summary()
        check(f"absent: a record beside {label} fails the unit",
              (f"{ab_row} **FAIL** (1 absent)" in out, f"FAILED `{fifo_t} (absent: it printed a line its `absent:` entry does "
               f"not name: {out_.strip()!r})`: **NEW**" in out, f"SKIPPED ITSELF `{fifo_t}`" in out, rc), (True, True, False, 1))
    lib_run([("x", "ok", ""), (busy, "ok", ""), (fifo_t, "failed", "thread panicked: the probe: EACCES\n")], both_recs)
    rc, out = summary()
    check("absent: a record and a failed test fail the unit, by its entry too",
          (f"{ab_row} **FAIL** (1 absent)" in out, f"FAILED `{fifo_t}`: **NEW**" in out,
           f"FAILED `{fifo_t} (absent: it failed, and no entry reads a failure of a test with an `absent:` entry as known)`: "
           "**NEW**" in out, rc), (True, True, True, 1))
    # An entry of two lines: one record holds one line, so its test never reads ABSENT.
    open(known_file, "w").write(ab_entries + f"gv-lib4-uid1000\tuid1000\tomp-shell\t{fifo_t}\t{fifo_why}\tABSENT: a second line\n")
    lib_run(both, both_recs)
    rc, out = summary()
    check("absent: a test whose entries name two lines and that recorded one fails the unit",
          (f"{ab_row} **FAIL**" in out, f"FAILED `{fifo_t} (absent: its record does not hold the line its `absent:` entry "
           f"names: {'ABSENT: a second line'!r})`: **NEW**" in out), (True, True))
    open(known_file, "w").write(ab_entries)
    for label, recs, given in (("its directory is not there", None, True), ("no directory is named", {}, False)):
        r = lib_run(both, recs, given=given)
        rc, out = summary()
        check(f"absent: a gVisor unit whose records cannot be read reads UNKNOWN: {label}",
              (r["status"], r["note"].startswith("the absence records "), f"{ab_row} **UNKNOWN**" in out), ("UNKNOWN", True, True))
    for label, recs in (("names no test of the unit", {"a_gone_test": fifo_line}),
                        ("names two tests of the unit", {"twice": fifo_line})):
        r = lib_run([("x", "ok", ""), ("a::twice", "ok", ""), ("b::twice", "ok", "")], recs)
        check(f"absent: a record that {label} reads UNKNOWN", (r["status"], r["note"].startswith("the absence record ")), ("UNKNOWN", True))
    # A record on a host row: no `absent: ` entry can name a host row, so it fails the unit.
    lib_run(both, both_recs, key=("lib4", "omp-shell", "runner"))
    rc, out = summary()
    check("absent: a record on a host row fails the unit",
          ("| omp-shell lib, one process, 4 threads (runner) | **FAIL**" in out, f"FAILED `{busy} (absent: it recorded an absence "
           "no `absent:` entry names for this row, user and unit" in out, rc), (True, True, 1))
    # On a host row nothing records: the probe prints its line, which reads as a self-skip.
    lib_run([("x", "ok", ""), (busy, "ok", ""), (fifo_t, "ok", fifo_line + "\n")], None, key=("lib4", "omp-shell", "runner"),
            given=False)
    rc, out = summary()
    check("absent: on a host row a printed absence line is a self-skip",
          ("| omp-shell lib, one process, 4 threads (runner) | **UNKNOWN**" in out, f"SKIPPED ITSELF `{fifo_t}`" in out),
          (True, True))
    # The other user's pass never covers a printed absence line: only an `absent: ` entry reads an absence, and
    # none names a host row (GPT's replay of 9a11b177: one user's clean case and the other's `ABSENT: FICLONE` line
    # read PASS). A plain skip line is still covered (the control).
    hj = os.path.join(d, "host-absent.junit.xml")

    def host_case(who, err, partial_path=PARTIAL_SKIPS):
        open(hj, "w").write('<testsuites><testsuite name="omp-builtins"><testcase classname="omp-builtins" name="a" time="1"/>'
                            '<testcase classname="omp-builtins" name="c" time="1"><system-out>\nrunning 1 test\n'
                            f'</system-out><system-err>{err}</system-err></testcase></testsuite></testsuites>')
        return parse_junit(hj, "0", 1, "builtins", "omp-builtins", who, (0,), (100,), partial_path=partial_path)
    for label, err, want in (("an absence line", "ABSENT: FICLONE: Operation not supported (os error 95)\n", "**UNKNOWN**"),
                             ("a plain skip line (the control)", "c: skipped, it needs root\n", "**PASS**")):
        json.dump(host_case("runner", err), open(os.path.join(res, "b-runner.json"), "w"))
        json.dump(host_case("root", ""), open(os.path.join(res, "b-root.json"), "w"))
        rc, out = summary()
        check(f"absent: on a host row, the other user's pass covers {label} only where it is no absence",
              f"| omp-builtins, nextest default profile | {want}" in out, True)
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    # No pattern reads a printed absence line: a `skips: ` entry whose line is a wildcard (`NOT-RUN {}`) does not make
    # it KNOWN, and a partial-skip entry whose literal is a wildcard does not make it a partial pass (f78992af read
    # KNOWN and PASS). The same entries still read an ordinary skip line (the controls).
    pwild = write("partial-wild.txt", "omp-builtins::c\t{}\t^ran$\ta wildcard\n")
    for label, err, entry, partial, want in (
            ("a skips: wildcard, an absence line", "NOT-RUN c: ABSENT: FICLONE: x\n", "NOT-RUN {}", PARTIAL_SKIPS, "**UNKNOWN**"),
            ("a skips: wildcard, a plain skip line (the control)", "NOT-RUN c: no clone here\n", "NOT-RUN {}", PARTIAL_SKIPS,
             "**KNOWN**"),
            ("a partial-skip wildcard, an absence line", "ABSENT: FICLONE: x\nran\n", None, pwild, "**UNKNOWN**"),
            ("a partial-skip wildcard, a plain skip line (the control)", "c: skipped, x\nran\n", None, pwild, "**PASS**")):
        open(known_file, "w").write("".join(f"builtins\t{w}\tomp-builtins\tomp-builtins::c\tskips: a wildcard\t{entry}\n"
                                            for w in SET_WHO) if entry else "# none\n")
        for w in SET_WHO:
            json.dump(host_case(w, err, partial), open(os.path.join(res, f"b-{w}.json"), "w"))
        rc, out = summary()
        check(f"absent: no pattern reads a printed absence line: {label}",
              f"| omp-builtins, nextest default profile | {want}" in out, True)
    open(known_file, "w").write(ab_entries)
    json.dump(nx("runner", ["c"], ["a"]), open(os.path.join(res, "b-runner.json"), "w"))
    json.dump(nx("root", [], ["a", "c"]), open(os.path.join(res, "b-root.json"), "w"))
    # The nextest record path: a case that recorded an absence is no pass, and its record is read as libtest's are;
    # a directory that cannot be listed reads UNKNOWN.
    clone_t, clone_line = "omp-builtins::cp::tests::a_clone_is_private", "ABSENT: FICLONE: Operation not supported (os error 95)"
    gj = os.path.join(d, "gv-absent.junit.xml")
    open(gj, "w").write('<testsuites><testsuite name="omp-builtins"><testcase classname="omp-builtins" name="a" time="1"/>'
                        '<testcase classname="omp-builtins" name="cp::tests::a_clone_is_private" time="1"/></testsuite></testsuites>')
    gkey, gfile = ("gv-builtins-uid1000", "omp-builtins", "uid1000"), os.path.join(res, "gb-uid1000.json")
    gkept = open(gfile).read()
    open(known_file, "w").write(f"gv-builtins-uid1000\tuid1000\tomp-builtins\t{clone_t}\tabsent: no FICLONE here "
                                f"(pkg/sentry/vfs/file_description_impl_util.go:146-156 at release-20261116.0)\t{clone_line}\n")
    r = parse_junit(gj, "0", 1, *gkey, (0,), (100,), absent_dir=records({"a_clone_is_private": clone_line}))
    json.dump(r, open(gfile, "w"))
    rc, out = summary()
    check("absent: a nextest case that recorded its entry's line reads ABSENT and is no pass",
          (r["absent_lines"], r["self_skipped"], r["passed"],
           "| omp-builtins, nextest default profile, gVisor (uid 1000) | **PASS** (1 absent) | 1 / 0 / 0 / 0 | 1 / 0 / 0 / 1 |" in out),
          ({clone_t: [clone_line]}, [clone_t], 1, True))
    r = parse_junit(gj, "0", 1, *gkey, (0,), (100,), absent_dir=records(None))
    check("absent: a nextest unit whose records cannot be listed reads UNKNOWN",
          (r["status"], r["note"].startswith("the absence records ")), ("UNKNOWN", True))
    # A run whose report or log cannot be read ties no record to a test, on a gVisor row: its records read as unread (so
    # it gives no cover); on a host row with no directory named, nothing is recorded, and nothing is unread.
    check("absent: a run whose report or log cannot be read has unread absence records on a gVisor row only",
          [bool(parse_libtest(os.path.join(d, "gone.log"), "0", 1, *k).get("absent_unread")) for k in (ab_key, ("lib4", "omp-shell", "runner"))]
          + [bool(parse_junit(os.path.join(d, "gone.xml"), "0", 1, *k, (0,), (100,)).get("absent_unread"))
             for k in (gkey, ("builtins", "omp-builtins", "runner"))],
          [True, False, True, False])
    # One rule for cover (cover): a unit's passes cover the other user's self-skip only when every attempt of it, its
    # first run and each retry, was read whole (its report or log read, a libtest suite result, every case it was to
    # run, its absence records readable), and a test that printed or recorded an absence in any attempt covers nothing.
    # Each shape below gave cover at the head named, and each control still covers. The root unit skipped `c` (`y`)
    # itself; uid 1000's unit ran it.
    groot = os.path.join(res, "gb-root.json")
    groot_kept = open(groot).read()
    lroot = paths[("gv-lib4-root", "omp-shell", "root")]
    lset = paths[("gv-set-uid1000", "omp-shell", "uid1000")]
    lset_kept = open(lset).read()
    open(known_file, "w").write("# none\n")

    def case(name, inner=""):
        return f'<testcase classname="omp-builtins" name="{name}" time="1">{inner}</testcase>'

    def suite(*cases):
        return f'<testsuites><testsuite name="omp-builtins">{"".join(cases)}</testsuite></testsuites>'

    def report(name, text):
        """A report at d/name that holds text, or that is a directory for None; its path."""
        p = os.path.join(d, name)
        if text is None:
            os.makedirs(p, exist_ok=True)
        else:
            open(p, "w").write(text)
        return p

    def lib_report(name, tests, suite_end=True):
        """A libtest log at d/name of tests, without its suite result where suite_end is False; its path."""
        p = os.path.join(d, name)
        libtest_log(tests, p)
        if not suite_end:
            kept = open(p).read().splitlines(True)[:-1]
            open(p, "w").write("".join(kept))
        return p

    def lib_raw(name, *items):
        """A libtest log at d/name of items, each an event (a dict, written as libtest's JSON) or a line of raw text;
        its path. `ok`, `failed` and `started` stand for those events of the test named after them (ok:x)."""
        lines = []
        for it in items:
            if isinstance(it, dict):
                lines.append(json.dumps(it))
            elif it.split(":", 1)[0] in ("ok", "failed", "started", "ignored"):
                e, n = it.split(":", 1)
                ev = {"type": "test", "event": e, "name": n}
                lines.append(json.dumps(dict(ev, stdout="", exec_time=0.1) if e in ("ok", "failed") else ev))
            else:
                lines.append(it)
        return report(name, "\n".join(lines) + "\n")

    def ss(n):
        return {"type": "suite", "event": "started", "test_count": n}

    def se(passed, failed, **more):
        return dict({"type": "suite", "event": "failed" if failed else "ok", "passed": passed, "failed": failed,
                     "ignored": 0}, **more)
    open(gj, "w").write(suite(case("a"), case("c")))
    open(hj, "w").write(suite(case("a"), case("c", "<system-err>c: skipped, it needs uid 1000</system-err>")))
    json.dump(parse_junit(hj, "0", 1, "gv-builtins-root", "omp-builtins", "root", (0,), (100,), absent_dir=records({})),
              open(groot, "w"))
    json.dump(parse_libtest(lib_report("cover-root.log", [("x", "ok", ""), ("y", "ok", "y: skipped, it needs uid 1000\n")]),
                            "0", 1, "gv-lib4-root", "omp-shell", "root", absent_dir=records({})), open(lroot, "w"))
    gj_bad = write("gv-absent-bad.junit.xml", "<testsuites><testsuite")
    xy, ga = [("x", "ok", ""), ("y", "ok", "")], "omp-builtins::a"

    def real_exit(report, bun=False):
        """The exit a real runner gives the report it wrote: libtest 101 where a test failed, else 0; nextest 100 (bun
        1) where a case failed outright, else 0; 0 for a report that cannot be read (the retry reads unread anyway)."""
        try:
            if report.endswith(".xml"):
                hard = any(k == "failed" for _, k, _, _, _ in junit_cases(report))
                return (1 if bun else 100) if hard else 0
            text = open(report, encoding="utf-8", errors="replace").read()
        except (OSError, ET.ParseError):
            return 0
        return 101 if any((libtest_event(l) or {}).get("event") == "failed" for l in text.splitlines()) else 0

    lib_whole = lib_report("cover-whole.log", xy)
    for label, kind, (first, recs, *first_exit), retries, want in (
            ("the control: every attempt read whole, no retry", "junit", (gj, {}), [], "**PASS**"),
            ("the control: a whole-unit retry read whole", "junit", (gj, {}), [(gj, ga, "whole-unit", {})], "**PASS**"),
            ("the control: a retry of one test with its case", "junit", (gj, {}),
             [(report("r-a.xml", suite(case("a"))), ga, "own-process", {})], "**PASS**"),
            ("its first run's records unreadable (f78992af)", "junit", (gj, None), [], "**UNKNOWN**"),
            ("a retry's records unreadable (4272babc)", "junit", (gj, {}), [(gj, ga, "whole-unit", None)], "**UNKNOWN**"),
            ("a retry's report missing (ec6a668e)", "junit", (gj, {}),
             [(os.path.join(d, "gv-absent-gone.junit.xml"), ga, "whole-unit", {})], "**UNKNOWN**"),
            ("a retry's report malformed (ec6a668e)", "junit", (gj, {}), [(gj_bad, ga, "whole-unit", {})], "**UNKNOWN**"),
            ("a retry's report a directory (bb2ffe4c raised)", "junit", (gj, {}),
             [(report("r-dir.xml", None), ga, "whole-unit", {})], "**UNKNOWN**"),
            ("a retry's report read, with no case (bb2ffe4c)", "junit", (gj, {}),
             [(report("r-none.xml", '<testsuites><testsuite name="omp-builtins"/></testsuites>'), ga, "whole-unit", {})],
             "**UNKNOWN**"),
            ("a retry of one test with no case for it (bb2ffe4c)", "junit", (gj, {}),
             [(report("r-c.xml", suite(case("c"))), ga, "own-process", {})], "**UNKNOWN**"),
            ("a whole-unit retry that ran not every test of the unit (bb2ffe4c)", "junit", (gj, {}),
             [(report("r-a.xml", suite(case("a"))), ga, "whole-unit", {})], "**UNKNOWN**"),
            ("an absence line in a passing case of a retry (ec6a668e)", "junit", (gj, {}),
             [(report("r-abs.xml", suite(case("a"), case("c", "<system-err>ABSENT: FICLONE: x\n</system-err>"))), ga,
               "whole-unit", {})], "**UNKNOWN**"),
            ("an absence line in a case nextest retried itself, in a retry (bb2ffe4c)", "junit", (gj, {}),
             [(report("r-flaky.xml", suite(case("a"), case("c", '<flakyFailure message="lost">lost</flakyFailure>'
                                                                 "<system-err>ABSENT: FICLONE: x\n</system-err>"))),
               ga, "whole-unit", {})], "**UNKNOWN**"),
            ("an absence recorded in a retry (bb2ffe4c)", "junit", (gj, {}),
             [(gj, ga, "whole-unit", {"c": "ABSENT: FICLONE: x"})], "**UNKNOWN**"),
            ("the control: libtest, every attempt read whole", "lib", (lib_whole, {}),
             [(lib_report("r-whole.log", xy), "x", "whole-unit", {})], "**PASS**"),
            ("a first-run libtest log with no suite result (bb2ffe4c)", "lib",
             (lib_report("cover-nosuite.log", xy, False), {}), [], "**UNKNOWN**"),
            ("a libtest retry with every test event and no suite result (bb2ffe4c)", "lib", (lib_whole, {}),
             [(lib_report("r-nosuite.log", xy, False), "x", "whole-unit", {})], "**UNKNOWN**"),
            ("the control: the gv-lib4 copy beside a gv-set result read whole", "set", (lib_whole, {}),
             [(lib_report("r-whole.log", xy), "x", "whole-unit", {})], "**PASS**"),
            ("the gv-lib4 copy beside a gv-set result whose retry's records are unreadable (bb2ffe4c)", "set",
             (lib_whole, {}), [(lib_report("r-whole.log", xy), "x", "whole-unit", None)], "**UNKNOWN**"),
            # Round 20: each part of libtest_gap and of the JUnit reading has its own row, and so has each part of a
            # retry's per-test rule (93e33f49 read root PASS for each new shape below).
            ("a libtest log whose suite counts are not its events'", "lib",
             (lib_raw("c-counts.log", ss(2), "started:x", "ok:x", "started:y", "ok:y", se(3, 0)), {}), [], "**UNKNOWN**"),
            # No started event here, so the not-run rule alone reads it (with one, the count rule reads it too).
            ("a libtest log whose suite left a test not run (libtest-bound stopped it)", "lib",
             (lib_raw("c-notrun.log", "started:x", "ok:x", "started:y", "ok:y", se(2, 0, not_run=1)), {}), [],
             "**UNKNOWN**"),
            # Round 21: an exit other than 0 that no recorded failure explains (a stop or a crash past a whole footer).
            ("a whole libtest log whose binary then ended 134", "lib", (lib_whole, {}, "134"), [], "**UNKNOWN**"),
            ("a whole libtest log whose binary then ended 143", "lib", (lib_whole, {}, "143"), [], "**UNKNOWN**"),
            ("the control: a libtest log that ended 101 with the failure it records", "lib",
             (lib_raw("c-101.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "started:w", "failed:w", se(2, 1)),
              {}, "101"), [], "**PASS**"),
            ("a JUnit report whose run ended 100 with no failure it records", "junit", (gj, {}, "100"), [], "**UNKNOWN**"),
            # Round 22: only the runner's failure exit is explained by a failure (8a576413 let any recorded failure explain
            # any exit, so these donated cover).
            ("a libtest log that ended 134 with the failure it records", "lib", (report("c-134.log", open(lib_raw(
                "c-101b.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "started:w", "failed:w", se(2, 1))).read()),
                {}, "134"), [], "**UNKNOWN**"),
            ("a libtest log that ended 143 with the failure it records", "lib", (report("c-143.log", open(lib_raw(
                "c-101c.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "started:w", "failed:w", se(2, 1))).read()),
                {}, "143"), [], "**UNKNOWN**"),
            ("a JUnit report whose run ended 101 with a failure it records", "junit",
             (report("c-j101.xml", suite(case("a"), case("c"), case("d", '<failure message="x">x</failure>'))), {}, "101"),
             [], "**UNKNOWN**"),
            ("the control: a JUnit report that ended 100 with the failure it records", "junit",
             (report("c-j100.xml", suite(case("a"), case("c"), case("d", '<failure message="x">x</failure>'))), {}, "100"),
             [], "**PASS**"),
            ("a libtest log that ended fewer tests than its suite said it would run", "lib",
             (lib_raw("c-fewer.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", se(2, 0)), {}), [], "**UNKNOWN**"),
            ("a libtest log with a test that started and never ended", "lib",
             (lib_raw("c-unended.log", ss(2), "started:x", "ok:x", "started:y", "ok:y", "started:z", se(2, 0)), {}), [],
             "**UNKNOWN**"),
            ("a libtest log with a NOT-RUN line no one test owns", "lib",
             (lib_raw("c-notrun-line.log", ss(2), "started:x", "ok:x", "started:y", "ok:y", "NOT-RUN nosuch: gone",
                      se(2, 0)), {}), [], "**UNKNOWN**"),
            ("a JUnit report that declares more tests than it holds", "junit",
             (report("c-declared.xml", '<testsuites tests="3"><testsuite name="omp-builtins" tests="3">' + case("a")
                     + case("c") + "</testsuite></testsuites>"), {}), [], "**UNKNOWN**"),
            # The duplicated case is `a`, so `c`, the test root skipped, is a clean pass the rule alone takes away.
            ("a JUnit report with a flaky case whose retries are not all recorded", "junit",
             (report("c-unrecorded.xml", suite(case("a"), case("a", '<flakyFailure message="lost">lost</flakyFailure>'),
                                               case("c"))), {}), [], "**UNKNOWN**"),
            ("a sibling that failed in a libtest retry", "lib", (lib_whole, {}),
             [(lib_raw("r-yfail.log", ss(2), "started:x", "ok:x", "started:y", "failed:y", se(1, 1)), "x", "whole-unit",
               {})], "**UNKNOWN**"),
            ("a sibling that failed in a JUnit retry", "junit", (gj, {}),
             [(report("r-cfail.xml", suite(case("a"), case("c", '<failure message="lost">lost</failure>'))), ga,
               "whole-unit", {})], "**UNKNOWN**"),
            ("a sibling that printed a plain skip line in a retry", "lib", (lib_whole, {}),
             [(lib_report("r-yskip.log", [("x", "ok", ""), ("y", "ok", "y: skipped, the probe found nothing\n")]), "x",
               "whole-unit", {})], "**UNKNOWN**"),
            ("a sibling whose retry output holds an absence line that is no skip line", "junit", (gj, {}),
             [(report("r-mid.xml", suite(case("a"), case("c", "<system-err>the probe said ABSENT: x\n</system-err>"))),
               ga, "whole-unit", {})], "**UNKNOWN**"),
            ("the gv-lib4 copy beside a gv-set retry that printed an absence (93e33f49)", "set", (lib_whole, {}),
             [(lib_report("r-yabs.log", [("x", "ok", ""), ("y", "ok", "ABSENT: z: gone\n")]), "x", "whole-unit", {})],
             "**UNKNOWN**"),
            ("the gv-lib4 copy beside a gv-set retry that recorded an absence (93e33f49)", "set", (lib_whole, {}),
             [(lib_report("r-whole.log", xy), "x", "whole-unit", {"y": "ABSENT: z: gone"})], "**UNKNOWN**"),
            # A gv-set retry read whole that failed y bars y from the pool (that retry's absence reading holds its
            # failures, which `cover` reads), so gv-lib4's copy of the first run, which passed y, adds no pass back.
            ("the gv-lib4 copy beside a gv-set retry, read whole, that failed a sibling", "set", (lib_whole, {}),
             [(lib_raw("r-ysetfail.log", ss(2), "started:x", "ok:x", "started:y", "failed:y", se(1, 1)), "x", "whole-unit",
               {}, "101")], "**UNKNOWN**"),
            # And a gv-set retry not read whole (it ended 134 past its footer) leaves the pool no cover: retry_reading marks
            # its absence reading incomplete, as `cover` reads it.
            ("the gv-lib4 copy beside a gv-set retry not read whole (exit 134)", "set", (lib_whole, {}),
             [(lib_report("r-whole.log", xy), "x", "whole-unit", {}, "134")], "**UNKNOWN**"),
            # A retry whose reading is UNKNOWN where parse_libtest names no gap (exit 0 with a failure recorded): only
            # retry_reading's not-whole mark in its absence reading takes the pool's cover away (y passed in it).
            ("the gv-lib4 copy beside a gv-set retry not read whole (exit 0 with a failure)", "set", (lib_whole, {}),
             [(lib_raw("r-xfail0.log", ss(2), "started:x", "failed:x", "started:y", "ok:y", se(1, 1)), "x", "whole-unit",
               {}, "0")], "**UNKNOWN**")):
        open(lset, "w").write(lset_kept)
        if kind == "junit":
            json.dump(parse_junit(first, (first_exit or ["0"])[0], 1, *gkey, (0,), (100,), absent_dir=records(recs)),
                      open(gfile, "w"))
            target, root_row = gfile, "| omp-builtins, nextest default profile, gVisor (root) |"
        else:
            # gvisor-run.sh reads the omp-shell binary's one run twice: gv-set's unit, which its retries go to, and
            # gv-lib4's copy, which pools with it by runtime, unit and user.
            json.dump(parse_libtest(first, (first_exit or ["0"])[0], 1, *ab_key, absent_dir=records(recs)),
                      open(paths[ab_key], "w"))
            target, root_row = paths[ab_key], ab_root_row
            if kind == "set":
                json.dump(parse_libtest(first, "0", 1, "gv-set-uid1000", "omp-shell", "uid1000", absent_dir=records(recs)),
                          open(lset, "w"))
                target = lset
        raised = None
        for rep, test, scope, rrecs, *code in retries:
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    record_retry(target, test, rep, "the unit again", scope, absent_dir=records(rrecs),
                                 exit_code=code[0] if code else str(real_exit(rep)))
            except Exception as e:
                raised = type(e).__name__
        rc, out = summary()
        check(f"cover: {label}", (raised, f"{root_row} {want}" in out), (None, True))
    open(lset, "w").write(lset_kept)
    # Round 21: a run that is not whole never reads KNOWN or PASS: it stays FAIL where something failed, else UNKNOWN
    # (d8609c3f read a binary libtest-bound stopped, its one failure listed, KNOWN, exit 0), and a retry that is not
    # whole is no pass (d8609c3f read a retry that never reached a test its first attempt ignored `pass`, so the flaky
    # test read KNOWN). Each beside its control.
    for label, entry, first, code, retry, want in (
            ("a stopped run whose one failure is listed", "w\ta known failure",
             lib_raw("k-stopped.log", ss(3), "started:x", "ok:x", "started:w", "failed:w", se(1, 1, not_run=1)), "101",
             None, "**FAIL**"),
            ("the control: a whole run whose one failure is listed", "w\ta known failure",
             lib_raw("k-whole.log", ss(2), "started:x", "ok:x", "started:w", "failed:w", se(1, 1)), "101", None,
             "**KNOWN**"),
            ("a flaky test whose only retry did not reach a test its first attempt ignored", "x\tflaky: a race",
             lib_raw("k-first.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", "ignored:z", se(1, 1, ignored=1)),
             "101", lib_raw("k-retry.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", se(2, 0, not_run=1)),
             "**UNKNOWN**"),
            ("the control: a flaky test whose retry was whole", "x\tflaky: a race",
             lib_raw("k-first2.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", "ignored:z", se(1, 1, ignored=1)),
             "101", lib_raw("k-retry2.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "ignored:z", se(2, 0, ignored=1)),
             "**KNOWN**"),
            # A retry that reads FAIL (a listed sibling failed) and is not whole: a status check alone takes it as read
            # (fix/sami-checks-retry-reading's retry path read it so), but its pass of x is no pass.
            ("a flaky test whose only retry stopped after a listed sibling failed", "x\tflaky: a race|w\ta known failure",
             lib_raw("k-first3.log", ss(4), "started:x", "failed:x", "started:y", "ok:y", "started:w", "ok:w", "ignored:z",
                     se(2, 1, ignored=1)),
             "101", lib_raw("k-retry3.log", ss(4), "started:x", "ok:x", "started:y", "ok:y", "started:w", "failed:w",
                            se(2, 1, not_run=1)),
             "**UNKNOWN**"),
            # Round 22: the guard turns only KNOWN. An outer stop (`timeout` around libtest-bound: exit 124, the test it
            # was running failed by the runner, the rest `not_run`) stays UNKNOWN with its note (8a576413 read FAIL).
            ("an outer stop (exit 124) with a test the runner failed", "",
             lib_raw("k-outer.log", ss(3), "started:x", "ok:x", "started:w", "failed:w", se(1, 1, not_run=1)), "124",
             None, "**UNKNOWN**"),
            # A stalled flaky test libtest-bound stopped (exit 101, `not_run`) whose whole retry of the whole binary
            # passed it reads FAIL, not KNOWN: the retry is judged only for the tests the stopped attempt named, so what
            # the stop left out was checked nowhere this reader reads (5e6d1365 read KNOWN, and so hid the two rows below).
            ("a stalled flaky test libtest-bound stopped, whose whole retry passed", "x\tflaky: a race",
             lib_raw("k-stall.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", se(1, 1, not_run=1)), "101",
             lib_raw("k-stall-retry.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "started:z", "ok:z", se(3, 0)),
             ("**FAIL**", "pass")),
            # The whole retry's own new failure (z, which the stop left out, fails in the retry): no row may read KNOWN
            # (5e6d1365 read KNOWN 0/1/0/0, z named nowhere).
            ("a stalled flaky test whose whole retry passed it and failed a test the stop left out", "x\tflaky: a race",
             lib_raw("k-stall2.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", se(1, 1, not_run=1)), "101",
             lib_raw("k-stall2-retry.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "started:z", "failed:z",
                     se(2, 1)), ("**FAIL**", "pass")),
            # The whole retry ran the probes the stop left out and recorded no absence (the capability is here, so the
            # `absent:` entries are wrong): no row may read KNOWN (5e6d1365 read KNOWN, exit 0).
            ("a stalled flaky test whose whole retry ran the probes and recorded no absence",
             "x\tflaky: a race|" + "|".join(line.split("\t", 3)[3] for line in ab_entries.splitlines()),
             lib_raw("k-stall3.log", ss(4), "started:x", "failed:x", "started:y", "ok:y", se(1, 1, not_run=2)), "101",
             lib_raw("k-stall3-retry.log", ss(4), "started:x", "ok:x", "started:y", "ok:y", f"started:{busy}", f"ok:{busy}",
                     f"started:{fifo_t}", f"ok:{fifo_t}", se(4, 0)), ("**FAIL**", "pass")),
            # A retry whose binary was stopped after an all-passing footer (libtest-bound: 101 or 143, no `not_run`) is
            # not whole by its exit, so no pass (8a576413 read every retry with exit 0: `pass`, KNOWN).
            ("a flaky test whose only retry ended 143 after an all-passing footer", "x\tflaky: a race",
             lib_raw("k-first4.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", "ignored:z", se(1, 1, ignored=1)),
             "101", (lib_raw("k-retry4.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "ignored:z",
                             se(2, 0, ignored=1)), "143"), "**UNKNOWN**"),
            ("a flaky test whose only retry ended 101 after an all-passing footer", "x\tflaky: a race",
             lib_raw("k-first5.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", "ignored:z", se(1, 1, ignored=1)),
             "101", (lib_raw("k-retry5.log", ss(3), "started:x", "ok:x", "started:y", "ok:y", "ignored:z",
                             se(2, 0, ignored=1)), "101"), "**UNKNOWN**")):
        open(known_file, "w").write("".join(f"gv-lib4-uid1000\tuid1000\tomp-shell\t{e}\n" for e in entry.split("|") if e)
                                    or "# none\n")
        json.dump(parse_libtest(first, code, 1, *ab_key, absent_dir=records({})), open(paths[ab_key], "w"))
        got = None
        if retry:
            rep, rcode = retry if isinstance(retry, tuple) else (retry, real_exit(retry))
            with contextlib.redirect_stdout(io.StringIO()):
                got = record_retry(paths[ab_key], "x", rep, "the binary again", absent_dir=records({}), exit_code=rcode)
        rc, out = summary()
        want, want_got = want if isinstance(want, tuple) else (
            want, None if not retry else "pass" if want == "**KNOWN**" else "fail")
        check(f"not whole: {label}", (f"{ab_row} {want}" in out, got), (True, want_got))
        if code == "124":
            check("not whole: an outer stop keeps its note", "exit 124: the hang bound ended it" in out, True)
    # A run that is not whole is judged by no `absent:` entry: a test it did not show did not leave its unit (8a576413 read
    # a report short of a probe, with a sibling's failure, FAIL and "the probe is no longer in its unit; remove the
    # entry"). The control: the whole report reads the sibling FAIL and the probe ABSENT.
    probe_line = "ABSENT: x: gone"
    open(known_file, "w").write(f"gv-builtins-uid1000\tuid1000\tomp-builtins\tomp-builtins::probe\tabsent: no x here "
                                f"(pkg/x.go:1 at release-20261116.0)\t{probe_line}\n")
    for label, text, recs, gone_line, absent_line in (
            ("a report short of the probe, with a sibling's failure",
             '<testsuites tests="2"><testsuite name="omp-builtins" tests="2">'
             + case("c", '<failure message="x">x</failure>') + "</testsuite></testsuites>", {}, False, False),
            ("the control: the whole report", suite(case("c", '<failure message="x">x</failure>'), case("probe")),
             {"probe": probe_line}, False, True)):
        rp = report("k-probe.xml", text)
        json.dump(parse_junit(rp, "100", 1, *gkey, (0,), (100,), absent_dir=records(recs)), open(gfile, "w"))
        rc, out = summary()
        check(f"not whole: no absence judgment: {label}",
              ("| omp-builtins, nextest default profile, gVisor (uid 1000) | **FAIL**" in out,
               "remove the entry" in out, "ABSENT `omp-builtins::probe`" in out), (True, gone_line, absent_line))
    open(known_file, "w").write(ab_entries)
    json.dump(parse_libtest(lib_raw("k-stopped-ab.log", ss(3), "started:x", "ok:x", "started:w", "failed:w",
                                    se(1, 1, not_run=1)), "101", 1, *ab_key, absent_dir=records({})), open(paths[ab_key], "w"))
    rc, out = summary()
    check("not whole: no absence judgment: a stopped libtest run that never reached the probes",
          (f"{ab_row} **FAIL**" in out, "remove the entry" in out), (True, False))
    # Nor is an ordinary known-failure entry whose test such a run did not show listed for removal (5e6d1365 listed
    # "`w`: no longer in its unit"); the control, the same entry beside a whole run without the test, is listed.
    for label, first, code, listed in (
            ("a stopped run that never reached the listed test",
             lib_raw("k-stale.log", ss(3), "started:x", "failed:x", "started:y", "ok:y", se(1, 1, not_run=1)), "101", False),
            ("the control: a whole run without the listed test",
             lib_raw("k-stale-whole.log", ss(2), "started:x", "failed:x", "started:y", "ok:y", se(1, 1)), "101", True)):
        open(known_file, "w").write("gv-lib4-uid1000\tuid1000\tomp-shell\tx\ta known failure\n"
                                    "gv-lib4-uid1000\tuid1000\tomp-shell\tw\ta known failure\n")
        json.dump(parse_libtest(first, code, 1, *ab_key, absent_dir=records({})), open(paths[ab_key], "w"))
        rc, out = summary()
        check(f"not whole: a known entry is listed for removal only from a whole run: {label}",
              "`w`: no longer in its unit" in out, listed)
    open(known_file, "w").write(ab_entries)
    open(gfile, "w").write(gkept)
    jf = report("k-declared-fail.xml", '<testsuites tests="3"><testsuite name="omp-builtins" tests="3">' + case("a")
                + case("c", '<failure message="x">x</failure>') + "</testsuite></testsuites>")
    check("not whole: a JUnit run short of the cases it declares, with a failure, reads FAIL as libtest's does",
          parse_junit(jf, "100", 1, *gkey, (0,), (100,), absent_dir=records({}))["status"], "FAIL")
    open(known_file, "w").write("# none\n")
    lib_reset()
    # A test that prints an absence line in a retry of the unit (a whole-unit retry run for another, flaky test) is no
    # pass: neither its unit nor the other user's self-skip it would cover reads green (GPT's fixture at ec6a668e read
    # uid 1000 KNOWN and root PASS, exit 0), also where nextest retried that case itself and the line is in its final
    # output (bb2ffe4c read KNOWN and PASS), or inside the retry element where nextest puts that attempt's output
    # (93e33f49 read KNOWN). The note names the retry. The control: the same retry with no absence line reads KNOWN and
    # PASS.
    open(known_file, "w").write("gv-builtins-uid1000\tuid1000\tomp-builtins\tomp-builtins::a\tflaky: a race\n")
    open(gj, "w").write(suite(case("a", '<failure message="lost">lost</failure>'), case("c")))
    gretry = os.path.join(d, "gv-absent.retry1.xml")
    for label, c_inner, want_u, want_r in (
            ("an absence line", "<system-err>ABSENT: FICLONE: x\n</system-err>", "**UNKNOWN**", "**UNKNOWN**"),
            # A case nextest retried itself is a failure (parse_junit), and a failure a retry observed is the unit's
            # (with_retries), so uid 1000 reads FAIL: still no pass.
            ("an absence line in a case nextest retried itself",
             '<flakyFailure message="lost">lost</flakyFailure><system-err>ABSENT: FICLONE: x\n</system-err>',
             "**FAIL**", "**UNKNOWN**"),
            ("an absence line inside a retry element of a case nextest retried itself",
             '<flakyFailure message="lost">lost<system-err>ABSENT: FICLONE: x\n</system-err></flakyFailure>',
             "**FAIL**", "**UNKNOWN**"),
            ("no skip line (the control)", "", "**KNOWN**", "**PASS**")):
        open(gretry, "w").write(suite(case("a"), case("c", c_inner)))
        json.dump(parse_junit(gj, "100", 1, *gkey, (0,), (100,), absent_dir=records({})), open(gfile, "w"))
        with contextlib.redirect_stdout(io.StringIO()):
            record_retry(gfile, "omp-builtins::a", gretry, "the unit again", absent_dir=records({}), exit_code="0")
        rc, out = summary()
        check(f"absent: a retry of the unit in which another test printed {label}",
              (f"| omp-builtins, nextest default profile, gVisor (uid 1000) | {want_u}" in out,
               f"| omp-builtins, nextest default profile, gVisor (root) | {want_r}" in out,
               "omp-builtins::c (an absence line in a retry)" in out), (True, True, want_u == "**UNKNOWN**"))
    open(groot, "w").write(groot_kept)
    open(gfile, "w").write(gkept)
    open(known_file, "w").write(ab_entries)
    lib_reset()
    # One user's record never covers the other: root's printed absence line (nothing recorded it) is a plain
    # self-skip, which a test that recorded an absence as uid 1000 does not cover, since it is no pass there.
    lib_run(both, both_recs)
    lib_run([("x", "ok", ""), (busy, "ok", ""), (fifo_t, "ok", fifo_line + "\n")], {busy_s: busy_line},
            key=("gv-lib4-root", "omp-shell", "root"))
    rc, out = summary()
    check("absent: a uid 1000 record does not cover root's self-skip",
          (f"{ab_row} **PASS** (2 absent)" in out, f"{ab_root_row} **FAIL**" in out,
           f"`omp-shell` (root): FAILED `{busy} (absent: it recorded an absence no `absent:` entry names" in out,
           f"`omp-shell` (root): SKIPPED ITSELF `{fifo_t}`" in out), (True, True, True, True))
    lib_reset()
    # The stand-in probe: a test binary (a stand-in for libtest's JSON output) whose test probes for its capability, a
    # fixture file, and where it is missing records the absence as omp_shell::testkit::absent does (create-new in
    # SC_ABSENT_DIR; with no such variable it prints the line), and else runs its body: it writes a mark (the body
    # ran) and checks the file holds `1`. Where the probe finds the capability the body runs, the test passes or
    # fails on its own, and the entry stops matching.
    standin = write("standin.py", (
        "import json, os, sys\n"
        "cap, mark, name, short, line = sys.argv[1:6]\n"
        "def ev(**k): print(json.dumps(k))\n"
        "ev(type='suite', event='started', test_count=2)\n"
        "ev(type='test', event='started', name='x'); ev(type='test', event='ok', name='x', stdout='', exec_time=0.1)\n"
        "ev(type='test', event='started', name=name)\n"
        "try:\n"
        "    value = open(cap).read()\n"
        "except FileNotFoundError:\n"
        "    value = None\n"
        "    where = os.environ.get('SC_ABSENT_DIR')\n"
        "    if where is None:\n"
        "        ev(type='test', event='ok', name=name, stdout=line + '\\n', exec_time=0.1)\n"
        "    else:\n"
        "        with open(os.path.join(where, short), 'x') as f:\n"
        "            f.write(line)\n"
        "        ev(type='test', event='ok', name=name, stdout='', exec_time=0.1)\n"
        "if value is not None:\n"
        "    open(mark, 'w').write('the body ran')\n"
        "    ok = value == '1'\n"
        "    ev(type='test', event='ok' if ok else 'failed', name=name, stdout='' if ok else 'thread panicked: not 1\\n', exec_time=0.1)\n"
        "    if not ok:\n"
        "        ev(type='suite', event='failed', passed=1, failed=1, ignored=0); sys.exit(101)\n"
        "ev(type='suite', event='ok', passed=2, failed=0, ignored=0)\n"))
    cap, mark = os.path.join(d, "standin-cap"), os.path.join(d, "standin-mark")

    def standin_run(value, recorded=True):
        """The stand-in binary run with the capability's fixture holding value (None: missing), with SC_ABSENT_DIR an
        empty directory of its own (recorded) or unset, read as gv-lib4-uid1000's omp-shell unit; whether its body ran."""
        for p in (cap, mark):
            if os.path.exists(p):
                os.remove(p)
        if value is not None:
            open(cap, "w").write(value)
        where = records({})
        env = {k: v for k, v in os.environ.items() if k != "SC_ABSENT_DIR"}
        if recorded:
            env["SC_ABSENT_DIR"] = where
        p = subprocess.run([sys.executable, standin, cap, mark, fifo_t, fifo_s, fifo_line], stdout=subprocess.PIPE, text=True,
                           env=env)
        open(ab_log, "w").write(p.stdout)
        r = parse_libtest(ab_log, str(p.returncode), 1, *ab_key, absent_dir=where)
        json.dump(r, open(paths[ab_key], "w"))
        return r, os.path.exists(mark)

    open(known_file, "w").write(ab_entries.splitlines(True)[1])
    r, ran = standin_run(None)
    rc, out = summary()
    check("absent: the stand-in probe finds the capability missing: its record reads ABSENT and the body does not run",
          (ran, r["self_skipped"], f"{ab_row} **PASS** (1 absent)" in out), (False, [fifo_t], True))
    r, ran = standin_run("1")
    rc, out = summary()
    check("absent: the stand-in probe finds the capability: the body runs, the test passes on its own, and its entry "
          "stops matching",
          (ran, r["passed"], r["self_skipped"], "### Absent here" in out, f"{ab_row} **FAIL**" in out,
           f"FAILED `{fifo_t} (absent: it recorded no absence" in out), (True, 2, [], False, True, True))
    r, ran = standin_run("0")
    rc, out = summary()
    check("absent: the stand-in probe finds the capability: the body runs and fails on its own as a NEW failure",
          (ran, f"FAILED `{fifo_t}`: **NEW**" in out, "### Absent here" in out, f"{ab_row} **FAIL**" in out),
          (True, True, False, True))
    # The control of the record: where SC_ABSENT_DIR does not reach the test (the runner left it out), its probe
    # prints the line, nothing is recorded, and the gVisor row fails: the instrument cannot read a printed line as
    # an absence.
    r, ran = standin_run(None, recorded=False)
    rc, out = summary()
    check("absent: the stand-in probe with no SC_ABSENT_DIR prints its line, records nothing, and fails the gVisor unit",
          (ran, r["absent_lines"], f"{ab_row} **FAIL**" in out, f"FAILED `{fifo_t} (absent: it recorded no absence" in out),
          (False, {}, True, True))
    lib_reset()
    open(known_file, "w").write(ab_entries)
    # A retry runs in a directory of its own: each test with an entry that the retry ran reads by its entries there
    # too (a probe that recorded nothing in it, or another line, fails the unit), a record no entry names fails it,
    # and a retry whose directory cannot be listed makes the unit UNKNOWN.
    flaky_t = "sys::x::a_flaky_test"
    open(known_file, "a").write(f"gv-lib4-uid1000\tuid1000\tomp-shell\t{flaky_t}\tflaky: a race\n")
    first = [("x", "ok", ""), (busy, "ok", ""), (fifo_t, "ok", ""), (flaky_t, "failed", "thread panicked: lost\n")]
    again = [("x", "ok", ""), (busy, "ok", ""), (fifo_t, "ok", ""), (flaky_t, "ok", "")]
    rlog = os.path.join(d, "absent.retry1.log")
    for label, recs, want in (("the same records (the control)", both_recs, "**KNOWN** (2 absent)"),
                              ("no record of one test", {busy_s: busy_line}, "**FAIL** (2 absent)"),
                              ("a record no entry names", dict(both_recs, x="ABSENT: x: y"), "**FAIL** (2 absent)"),
                              ("no directory", None, "**UNKNOWN** (2 absent)")):
        lib_run(first, both_recs)
        libtest_log(again, rlog)
        with contextlib.redirect_stdout(io.StringIO()):
            record_retry(paths[ab_key], flaky_t, rlog, "the binary again", absent_dir=records(recs), exit_code="0")
        rc, out = summary()
        check(f"absent: a retry in its own directory with {label}", f"{ab_row} {want}" in out, True)
    lib_run(first, both_recs)
    libtest_log(again, rlog)
    with contextlib.redirect_stdout(io.StringIO()):
        record_retry(paths[ab_key], flaky_t, rlog, "the binary again", absent_dir=records({busy_s: busy_line}), exit_code="0")
    rc, out = summary()
    check("absent: a retry whose probe recorded nothing names its test",
          f"FAILED `{fifo_t} (absent: in the retry absent.retry1.log, it recorded no absence" in out, True)
    # Each attempt's records are read against that attempt: a test that recorded its absence in the first attempt and
    # failed in the retry fails in the retry only, counted once (the absence block runs before the retries are merged;
    # read after, the first attempt's reading would say "it failed" too, and the unit would count three failures for two).
    lib_run(first, both_recs)
    libtest_log([("x", "ok", ""), (busy, "failed", "thread panicked: lost\n"), (fifo_t, "ok", ""), (flaky_t, "ok", "")], rlog)
    with contextlib.redirect_stdout(io.StringIO()):
        record_retry(paths[ab_key], flaky_t, rlog, "the binary again", absent_dir=records(both_recs), exit_code="101")
    rc, out = summary()
    check("absent: a test that recorded its absence first and failed in the retry fails there alone, once",
          (f"{busy} (absent: in the retry absent.retry1.log, it failed" in out, f"{busy} (absent: it failed" in out,
           f"{ab_row} **FAIL** (2 absent) | 0 / 0 / 1 / 0 | 1 / 2 / 0 / 2 |" in out, rc), (True, False, True, 1))
    lib_reset()
    # An entry is checked as it is read: a reason that cites no gVisor source at a release, a line that is no
    # absence line, a `*` unit, an entry on a row that is not gVisor's, and a test with a `skips: `, a known-failure
    # or a `flaky: ` entry beside its `absent: ` one are refused. So is a `skips: ` entry whose line holds `ABSENT:`
    # (only an `absent: ` entry reads an absence), and a partial-skip entry that holds `ABSENT:`.
    for label, text in (
            ("a reason citing no source", ab_entries.replace(" (pkg/sentry/vfs/write_count.go:22-26 at release-20261116.0)", "")),
            ("a reason citing no release", ab_entries.replace(" at release-20261116.0)", ")", 1)),
            ("a line that is no absence line", ab_entries.replace(busy_line, "NOT-RUN a_busy_program_runs: no ETXTBSY")),
            ("a * unit", ab_entries.replace("\tomp-shell\t", "\t*\t", 1)),
            ("a row that is not gVisor's", ab_entries.replace("gv-lib4-uid1000\tuid1000", "lib4\trunner", 1)),
            ("a test with a skips: entry too", ab_entries + f"gv-lib4-uid1000\tuid1000\tomp-shell\t{busy}\tskips: x\tNOT-RUN {{}}\n"),
            ("a test with a known-failure entry too", ab_entries + f"gv-lib4-uid1000\tuid1000\tomp-shell\t{fifo_t}\tthe probe: EACCES\n"),
            ("a test with a flaky: entry too", ab_entries + f"gv-lib4-uid1000\tuid1000\tomp-shell\t{fifo_t}\tflaky: a race\n"),
            ("a skips: entry whose line holds ABSENT:", "builtins\troot\tomp-builtins\tc\tskips: no clone\tABSENT: FICLONE: {}\n")):
        open(known_file, "w").write(text)
        try:
            read_known_absent(known_file)
            refused = None
        except SystemExit as e:
            refused = str(e.code)
        check(f"absent: the entry is refused: {label}", bool(refused and refused.startswith("known-failures.txt: ")), True)
    for label, text in (("its literal", "t\tcp: ABSENT: FICLONE: {}\tran\twhy\n"), ("its witness", "t\tcp: skipped: {}\tABSENT: x\twhy\n")):
        p = write("partial-absent.txt", text)
        try:
            read_partial_skips(p)
            refused = None
        except SystemExit as e:
            refused = str(e.code)
        check(f"absent: a partial-skip entry that holds ABSENT: in {label} is refused",
              (refused or "").startswith(f"{p}: a partial-skip entry never reads an absence line"), True)
    open(known_file, "w").write("# none\n")
    os.remove(os.path.join(build, "binaries-metadata.json"))

    # The map-limit control needs each of its tests by name: a filter that selects nothing (the module
    # renamed or moved) exits 0 having run nothing, and must read UNKNOWN, not PASS.
    def ctl(names):
        p = os.path.join(d, "ctl.log")
        ev = [{"type": "suite", "event": "started", "test_count": len(names)}]
        for n in names:
            ev += [{"type": "test", "event": "started", "name": n}, {"type": "test", "event": "ok", "name": n, "exec_time": 0.1}]
        ev.append({"type": "suite", "event": "ok", "passed": len(names), "failed": 0})
        with open(p, "w") as f:
            f.write("".join(json.dumps(e) + "\n" for e in ev))
        return gv_control(p, "0", 1, "gv-orphan-root", "testkit::suites::orphan_jobs", "root", absent_dir=records({}))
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

    # The rows with a control (PLANTS). The plan takes `plant` as one of them or nothing.
    for plant_in, ok in (("", True), ("docs", True), ("changelog", True), ("rustfmt", True), ("membench", True), ("bazel-lock", True),
                         ("ts-small", True), ("ts-native", True),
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
            ("ts-ca", "ts-ca,checkts", ["natives", "ts-ca", "checkts"]),
            ("ts-native", "ts-native,checkts", ["natives", "ts-native", "checkts"]),
            ("ts-sql", "ts-sql,checkts", ["natives", "ts-sql", "checkts"]),
            ("ts-small", "ts-small,checkts", ["natives", "ts-small", "checkts"]),
            ("ts-ca,checkts", "ts-ca,checkts", ["natives", "ts-ca", "checkts"]),
            ("set-root", "set-runner,set-root,lib4", ["tools", "build", "set"]),
            ("lib4", "set-runner,set-root,lib4", ["tools", "build", "set"]),
            ("rust_test", "rust_test", ["build", "natives", "seed-linux", "rust-test", "rust-test-drift",
                                        "rust-test-cold", "rust-test-compare"]),
            ("rust_test_macos", "rust_test_macos", ["build", "seed-macos", "rust-test-macos"]),
            ("gv-orphan-root", "gv-set-uid1000,gv-set-root,gv-lib4-uid1000,gv-lib4-root,gv-orphan-uid1000,gv-orphan-root",
             ["tools", "build", "gvisor"]),
            ("skipforms", "set-runner,set-root,lib4,builtins,workspace,ts-small,ts-native,ts-ca,ts-sql,skipforms," + ",".join(
                k for k in ROW_KEYS if k.startswith("gv-")),
             ["tools", "build", "natives", "set", "builtins", "workspace", "ts-small", "ts-native", "ts-ca", "ts-sql", "gvisor",
              "skip-forms"]),
            ("macos", "macos", ["platforms"]),
            ("rustfmt", "rustfmt", ["rustfmt"]),
            ("membench", "membench", ["membench"]),
            ("bazel-lock", "bazel-lock", ["bazel-lock"])):
        r = plan_out(rows=rows)
        check(f"plan: rows={rows} runs its rows and the jobs they need, and no other",
              (r.get("rows"), json.loads(r.get("jobs", "null"))) if isinstance(r, dict) else r, (want_rows, want_jobs))
    r = plan_out(rows="set-root,gv-builtins-uid1000,macos")
    check("plan: the matrices hold only the selected rows' entries",
          (r.get("set"), r.get("gvisor"), r.get("platforms"), r.get("builtins")) if isinstance(r, dict) else r,
          (json.dumps(set_matrix()), json.dumps([m for m in gvisor_matrix() if m["part"] == "builtins"]), "macos", "[]"))
    # The control: the same rows under a workflow whose docs job needs a build that needs the tools.
    fake = os.path.join(d, "fake-workflow.yml")
    open(fake, "w").write("jobs:\n  plan: {}\n  tools:\n    needs: plan\n  build:\n    needs: [plan, tools]\n"
                          "  docs:\n    needs: [plan, build]\n  summary:\n    needs: [plan, tools, build, docs]\n")
    check("plan: the jobs come from the workflow's needs (a docs job that needs a build)",
          plan_rows(["docs"], workflow_jobs(fake))[1:], (["docs"], ["tools", "build", "docs"]))
    # A control must be in the run: a plant or a silent job of a row it does not run fails the plan.
    for rows, silent, plant, ok in (("changelog", "", "docs", False), ("docs", "", "docs", True),
                                    ("docs", "set-root-2", "", False), ("set-root", "set-root-2", "", True),
                                    ("docs", "macos-bash", "", False), ("macos", "macos-bash", "", True),
                                    ("docs", "platforms", "", False), ("macos", "platforms", "", True),
                                    ("ts-small", "", "ts-native", False), ("ts-native", "", "ts-native", True),
                                    ("ts-native", "", "ts-small", False), ("ts-small", "", "ts-small", True)):
        r = plan_out(rows=rows, silent=silent, plant=plant)
        check(f"plan: rows={rows} with silent={silent!r} plant={plant!r}",
              (r.get("silent"), r.get("plant")) if isinstance(r, dict) else "does not run" in r and repr(silent or plant) in r,
              (silent, plant) if ok else True)
    check("docs, changelog, rustfmt, membench, bazel-lock, ts-small, ts-native and ts-sql are job names silent takes",
          {"docs", "changelog", "rustfmt", "membench", "bazel-lock", "ts-small", "ts-native", "ts-sql"}
          <= set(all_job_names()),
          True)
    # Each plant lands where the job's tool reads it.
    ptree = os.path.join(d, "ptree")
    for what, body in (("docs", "//! omp-shell\n#![allow(x)]\nmod a;\npub mod bash;\npub mod b;\n"),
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
    # The bazel-lock plant: one line at the end of the root Cargo.toml, after a last line with no newline too.
    p = os.path.join(ptree, PLANTS["bazel-lock"][0])
    open(p, "w").write("[workspace]\nmembers = []")
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_plant("bazel-lock", ptree)
    check("the bazel-lock plant", (open(p).read(), buf.getvalue()),
          (f"[workspace]\nmembers = []\n{PLANTS['bazel-lock'][1]}\n", f"PLANT bazel-lock: Cargo.toml:3: {PLANTS['bazel-lock'][1]}\n"))
    # The ts-native row's drift unit (sc.py ts-drift) on a hand-made tree pinned by sc.py ts-drift-pin,
    # with its runner's --dry-run output given by hand for each pinned mode (the selftest runs no bun).
    # The tree as pinned, its sites reviewed, reads PASS. A file or a field the pin records that changed,
    # a new one or a gone one, and a site no one has reviewed, reads UNKNOWN naming it, however the
    # change would reach a test; a change it does not record (a dependency, key order, a bunfig.toml's
    # other sections, a file nothing followed names, what the fork's own files name, what a product file
    # imports, the tree's own copy of the pin) is none. A suite a dry run lists that no row runs is a
    # failure naming it, which outranks UNKNOWN; a dry run it cannot read whole is UNKNOWN.
    def dry(*commands):
        """A --dry-run's output: each (label, argv) as the runner's printCommandHeader prints it."""
        return "".join(f"\n==> {label}\n$ {argv}\n" for label, argv in commands)

    def package_run(p, width):
        return p, f"bun test --only-failures --parallel={width} --timeout=120000"

    ws_out = dry(*(package_run(f"packages/{p}", 2) for p in ("omptype", "utils", "catalog", "ai", "snapcompact", "agent",
                                                             "mnemopi", "stats", "metaharness")))
    native_out = dry(*(package_run(f"packages/{p}", 1) for p in ("natives", "tui", "collab-web", "typescript-edit-benchmark")),
                     (".omp/tests (project-local TUI debug tool)",
                      "bun test --only-failures ./.omp/tests/tui.test.ts --parallel=1 --timeout=120000"))
    base_runs = {
        "workspace": (0, ws_out, ""),
        "native": (0, native_out, ""),
        "coding-agent-native": (0, dry(
            ("packages/coding-agent (native/tooling/browser/unit bucket; 3 files; parallel=1 chunk 1/2; 2 files)",
             "bun test --only-failures test/a.test.ts 'test/b c.test.ts' --parallel=1 --timeout=120000"),
            ("packages/coding-agent (native/tooling/browser/unit bucket; 3 files; parallel=1 chunk 2/2; 1 files)",
             "bun test --only-failures test/tools/d.test.ts --parallel=1 --timeout=120000")), ""),
    }

    def pj(**fields):
        return json.dumps(fields, indent=2) + "\n"

    root_pj = {"name": "root", "workspaces": ["packages/*"],
               "scripts": {"check": "npm run lint", "lint": "oxlint .", "check:ts": "bun run gen:prompts",
                           "gen:prompts": "bun scripts/gen-prompts.ts", "build": "tsc -b",
                           "smoke": "bun packages/a/src/cli.ts --version",
                           "ci:test:ts:workspace": f"bun {TS_RUNNER} workspace", "ci:test:ts:native": f"bun {TS_RUNNER} native"},
               "devDependencies": {"oxlint": "1.0.0"}}
    a_pj = {"name": "@x/a", "exports": {".": "./src/index.ts", "./*": {"types": "./src/*.d.ts", "import": "./src/*.ts"}},
            "scripts": {"test": "bun test", "gen": "bun scripts/gen.ts --out=dist/x.json", "prep": "bash ./tools/y.sh",
                        "bench": "bun bench/run.ts"},
            "dependencies": {"left-pad": "1.0.0"}}
    a_bunfig = '[test]\npreload = ["../../scripts/test-preload.ts"]\n\n[install]\nexact = true\n'
    ci_yml = "\n".join([
        "jobs:", "  check:", "    steps:", "      - run: bun run check", "      - run: bun run check:ts",
        "      - run: bash tools/ci-extra.sh", "      - run: bash scripts/ci.sh", "      - uses: ./tools/act",
        "      - run: bash ./run.sh", "        working-directory: packages/a", "  test_workspace:", "    steps:",
        "      - uses: ./.github/actions/setup", "      - run: |", "          bun run ci:test:ts:workspace",
        "          bun test scripts/test-preload.test.ts", "  test_ts_native:", "    steps:",
        "      - run: bun install --cwd .omp/tools --frozen-lockfile", "      - run: bun run ci:test:ts:native",
        "      - run: |", '          "$BINARY" --version', ""])
    ci_sh = "\n".join([
        "#!/bin/bash", "source tools/lib.sh", 'arr+=("$x")', "awk '", '{ print $1 }; "$x"', "' list.txt", "cat <<'EOF'",
        '"$y" run', "EOF", '[[ -n "$K" && "$K" != x ]]', '((${#arr[@]} > 0)) || exit 1',
        'while read -r f; do :; done < <(find "$D" -name x)', 'bash "$TOOLS/extra.sh"', ""])
    gen_ts = ('import { helper } from "./helper";\nimport { product } from "../src/product";\n'
              'import data from "./gen.generated.json";\nexport const gen = [helper, product, data];\n')
    # A followed root helper's process calls: a commented import and a local `spawn` are none, a ${...} that
    # is no command word or script and an inline -e are no site, and the last line is one.
    ci_ts = "\n".join([
        'import { $ } from "bun";', 'import * as cp from "node:child_process";',
        'import { execFileSync as run } from "child_process";', 'const { spawnSync } = require("node:child_process");',
        '// import { spawn } from "node:child_process";', "const spawn = (x: string) => x;", "spawn(name);",
        'Bun.spawnSync(["bun", "packages/a/scripts/extra.ts"], { stdio: "inherit" });',
        "await Bun.$`bun packages/a/scripts/shelled.ts`;", 'run("bun", ["packages/a/scripts/execd.ts"]);',
        'cp.fork("packages/a/scripts/forked.ts", [ref]);', 'spawnSync("bash", ["packages/a/scripts/req.sh"]);',
        'Bun.spawn({ cmd: ["bun", "packages/a/scripts/obj.ts"], cwd });', 'cp.execSync("bash packages/a/scripts/cmd.sh");',
        'Bun.spawnSync(["bun", "packages/a/src/cli.ts"]);', "await $`git log ${ref}`.quiet();",
        'Bun.spawnSync(["git", "status", ref, `--format=${f}`]);', 'Bun.spawnSync(["bun", "-e", code]);',
        'Bun.spawnSync(["bun", "--preload", "./packages/a/scripts/preload.ts", "-e", "console.log(1)"]);',
        'Bun.spawnSync(["grep", "-r", pattern, "."]);',
        "await $`${tool} --version`;", ""])
    extra_ts = 'import { lib } from "./extra-lib";\nexport const extra = lib;\n'
    run_ts = 'Bun.spawnSync(["bun", "./near.ts"]);\n'
    base_tree = {
        ".github/workflows/ci.yml": ci_yml,
        ".github/workflows/release.yml": "jobs:\n  release:\n    steps:\n      - run: bun scripts/release.ts\n",
        ".github/workflows/sami-checks.yml": "jobs:\n  ours:\n    steps:\n      - run: bash tools/ours.sh\n",
        ".github/sami-checks/gate.sh": '"$tool" run\n',
        ".github/actions/setup/action.yml": ("runs:\n  using: composite\n  steps:\n    - run: bun install --frozen-lockfile\n"
                                             "      shell: bash\n"),
        TS_DRIFT_PIN_PATH: "{}\n",
        "package.json": pj(**root_pj),
        "packages/a/package.json": pj(**a_pj),
        "packages/a/bunfig.toml": a_bunfig,
        "packages/a/scripts/gen.ts": gen_ts,
        "packages/a/scripts/helper.ts": 'import { deep } from "./deep";\nexport const helper = deep;\n',
        "packages/a/scripts/deep.ts": "export const deep = 1;\n",
        "packages/a/src/product.ts": 'import { below } from "./below";\nexport const product = below;\n',
        "packages/a/src/below.ts": "export const below = 1;\n",
        "packages/a/src/cli.ts": 'import { below } from "./below";\nconsole.log(below);\n',
        "packages/a/src/util.ts": "export const util = 1;\n",
        "packages/a/src/other.ts": "export const other = 1;\n",
        "packages/a/bench/run.ts": run_ts,
        "packages/a/bench/near.ts": "export {};\n",
        "packages/a/scripts/extra.ts": extra_ts,
        "packages/a/scripts/extra-lib.ts": "export const lib = 1;\n",
        "packages/a/scripts/shelled.ts": "export {};\n",
        "packages/a/scripts/execd.ts": "export {};\n",
        "packages/a/scripts/forked.ts": "export {};\n",
        "packages/a/scripts/obj.ts": "export {};\n",
        "packages/a/scripts/req.sh": "echo req\n",
        "packages/a/scripts/cmd.sh": "echo cmd\n",
        "packages/a/scripts/preload.ts": "export {};\n",
        "packages/a/tools/y.sh": "echo prep\n",
        "packages/a/run.sh": "echo run\n",
        "packages/a/fixtures/app/package.json": pj(name="app", scripts={"start": "node ."}),
        ".omp/tools/package.json": pj(name="tools", dependencies={"x": "1.0.0"}),
        TS_RUNNER: ('import { util } from "@x/a/util";\nimport { env } from "./env";\n\n'
                    'const fastWorkspacePackages = [\n\t"packages/omptype",\n];\n'),
        "scripts/env.ts": 'import names from "./env-names.json" with { type: "json" };\nexport const env = names;\n',
        "scripts/env-names.json": "{}\n",
        "scripts/gen-prompts.ts": ('/**\n * import { x } from "./gone";\n */\nconst s = "import y from \'./gone2\'";\n'
                                   "export const prompts = [s];\n"),
        "scripts/release.ts": "console.log('release');\n",
        "scripts/ci.sh": ci_sh,
        "scripts/ci.ts": ci_ts,
        # One of the fork's own files under scripts/ (TS_OURS_FILES), written as a shell script (its shebang) that names
        # Cargo.lock: were it not the fork's, the pin would follow it and pin Cargo.lock too.
        "scripts/gvisor-fifo-rendezvous/probe.py": "#!/bin/sh\ncat Cargo.lock\n",
        "Cargo.lock": "# lock\n",
        "tools/ci-extra.sh": "echo extra\n",
        "tools/lib.sh": "echo lib\n",
        "tools/extra.sh": "echo reached\n",
        "tools/ours.sh": "echo ours\n",
        "tools/act/action.yml": "runs:\n  using: node20\n  main: index.js\n",
        "tools/act/index.js": 'const lib = require("./lib.js");\n',
        "tools/act/lib.js": "module.exports = 1;\n",
        "node_modules/left-pad/package.json": pj(name="left-pad", scripts={"test": "bun test"}),
    }
    # The files a filtered unit (natives, utils, mnemopi, catalog, ai, agent: `test`) or ts.sh ca must be seen to run,
    # and the places of the ts-native plant.
    base_tree.update({f: "" for f in (
        "packages/natives/test/a.test.ts", "packages/utils/test/a.test.ts", "packages/mnemopi/test/a.test.ts",
        "packages/catalog/test/a.test.ts", "packages/ai/test/a.test.ts", "packages/agent/test/a.test.ts",
        "packages/coding-agent/test/a.test.ts", "packages/coding-agent/test/b c.test.ts", "packages/coding-agent/test/tools/d.test.ts",
        "packages/tui/test/a.test.ts", "packages/collab-web/test/a.test.ts", "packages/typescript-edit-benchmark/test/a.test.ts",
        ".omp/tests/tui.test.ts")})
    dtree, pin, dvar = os.path.join(d, "dtree"), os.path.join(d, "ts-drift-pin.json"), os.path.join(d, "dvar")
    modes = ["coding-agent-native", "native", "workspace"]

    def made(t, changes=None):
        """The base tree at T with CHANGES ({path: its text, or None to leave it out})."""
        shutil.rmtree(t, ignore_errors=True)
        for rel, body in {**base_tree, **(changes or {})}.items():
            if body is not None:
                os.makedirs(os.path.dirname(os.path.join(t, rel)), exist_ok=True)
                open(os.path.join(t, rel), "w").write(body)
        return t

    def drift(t=dtree, runs=base_runs, pin_path=pin):
        """ts_drift on T against PIN_PATH, its runner's dry runs RUNS ({mode: (exit, stdout, stderr)}): the
        result and the modes the runner was run for."""
        asked = []

        def runner(tree, mode):
            asked.append(mode)
            return runs.get(mode, (1, "", f"error: Unknown mode {mode}"))

        return ts_drift(t, runner, pin_path), asked

    def gap(mode, suite):
        return f"upstream's {TS_RUNNER} {mode} runs {suite}, which no sami-checks row runs"

    def unread_part(r):
        return r["note"].split("; compared ")[0]

    binary_line = ci_yml.splitlines().index('          "$BINARY" --version') + 1
    extra_line = ci_sh.splitlines().index('bash "$TOOLS/extra.sh"') + 1
    tool_line = ci_ts.splitlines().index("await $`${tool} --version`;") + 1
    made(dtree)
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cmd_ts_drift_pin(dtree, modes, pin)
        stopped = None
    except SystemExit as e:
        stopped = str(e.code)
    first = json.load(open(pin))
    check("ts-drift-pin: each site on the followed surface is written with no reaches until a person reviews it, and the "
          "pin stops, naming each",
          (stopped.split(" (")[0] if stopped else None, [(s["path"], s["line"], s["kind"], s["reaches"]) for s in first["sites"]]),
          ("::error::4 sites are not reviewed",
           [(".github/workflows/ci.yml", binary_line, "a command word given only when it runs", None),
            ("packages/a/scripts/gen.ts", 3, "an import it cannot resolve", None),
            ("scripts/ci.sh", extra_line, "bash of a path given only when it runs", None),
            ("scripts/ci.ts", tool_line, "a command word given only when it runs", None)]))
    # A person reads each site and writes what it reaches, as the real pin's reviews are written.
    reviews = {".github/workflows/ci.yml": ([], "BINARY is the release binary the job downloaded"),
               "packages/a/scripts/gen.ts": ([], "gen.generated.json is generated at build time and not committed"),
               "scripts/ci.sh": (["tools/extra.sh"], "TOOLS is tools/, which the job sets"),
               "scripts/ci.ts": ([], "tool is git, which the job installs")}
    for s in first["sites"]:
        s["reaches"], s["review"] = reviews[s["path"]]
    json.dump(first, open(pin, "w"))
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        cmd_ts_drift_pin(dtree, [], pin)
    pin_text = open(pin).read()
    pin_lines = pin_text.splitlines()
    at = pin_lines.index('  "files": [')
    rows = [json.loads(line.rstrip(",")) for line in pin_lines[at + 1:-2]]
    site_rows = [json.loads(line.rstrip(",")) for line in pin_lines[4:at - 1]]
    check("ts-drift-pin: its comment, its modes, its reviewed sites and one file a line, sorted by path, each naming what "
          "of it is pinned; what our own files name and what a product file imports is not in it",
          (pin_lines[:4] + pin_lines[at - 1:at + 1] + pin_lines[-2:], [(s["path"], s["reaches"]) for s in site_rows],
           {e["path"]: e["pinned"] for e in rows}, [e["path"] for e in rows], buf.getvalue()),
          (["{", f'  "comment": {json.dumps(TS_PIN_COMMENT)},', f'  "modes": {json.dumps(modes)},', '  "sites": [', "  ],",
            '  "files": [', "  ]", "}"],
           [(".github/workflows/ci.yml", []), ("packages/a/scripts/gen.ts", []), ("scripts/ci.sh", ["tools/extra.sh"]),
            ("scripts/ci.ts", [])],
           {".github/actions/setup/action.yml": "whole file", ".github/sami-checks/gate.sh": "whole file",
            ".github/workflows/ci.yml": "whole file", ".github/workflows/release.yml": "whole file",
            ".github/workflows/sami-checks.yml": "whole file", ".omp/tools/package.json": "no scripts or workspaces",
            "package.json": "scripts, workspaces",
            "packages/a/bench/near.ts": "whole file, which packages/a/bench/run.ts runs",
            "packages/a/bench/run.ts": "whole file, which packages/a/package.json's scripts name",
            "packages/a/bunfig.toml": "[test]", "packages/a/fixtures/app/package.json": "scripts", "packages/a/package.json": "scripts",
            "packages/a/run.sh": "whole file, which .github/workflows/ci.yml names",
            "packages/a/scripts/cmd.sh": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/deep.ts": "whole file, which packages/a/scripts/helper.ts imports",
            "packages/a/scripts/execd.ts": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/extra-lib.ts": "whole file, which packages/a/scripts/extra.ts imports",
            "packages/a/scripts/extra.ts": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/forked.ts": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/gen.ts": "whole file, which packages/a/package.json's scripts name",
            "packages/a/scripts/helper.ts": "whole file, which packages/a/scripts/gen.ts imports",
            "packages/a/scripts/obj.ts": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/preload.ts": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/req.sh": "whole file, which scripts/ci.ts runs",
            "packages/a/scripts/shelled.ts": "whole file, which scripts/ci.ts runs",
            "packages/a/src/cli.ts": "whole file, which package.json's scripts name",
            "packages/a/src/product.ts": "whole file, which packages/a/scripts/gen.ts imports",
            "packages/a/src/util.ts": f"whole file, which {TS_RUNNER} imports",
            "packages/a/tools/y.sh": "whole file, which packages/a/package.json's scripts name",
            TS_RUNNER: "whole file", "scripts/ci.sh": "whole file", "scripts/ci.ts": "whole file",
            "scripts/env-names.json": "whole file", "scripts/env.ts": "whole file",
            "scripts/gen-prompts.ts": "whole file", "scripts/gvisor-fifo-rendezvous/probe.py": "whole file",
            "scripts/release.ts": "whole file",
            "tools/act/action.yml": "whole file, which .github/workflows/ci.yml uses",
            "tools/act/index.js": "whole file, which tools/act/action.yml runs",
            "tools/act/lib.js": "whole file, which tools/act/index.js imports",
            "tools/ci-extra.sh": "whole file, which .github/workflows/ci.yml names",
            "tools/extra.sh": f"whole file, which the reviewed site scripts/ci.sh:{extra_line} reaches",
            "tools/lib.sh": "whole file, which scripts/ci.sh names"},
           sorted(e["path"] for e in rows), f"PIN {pin}: 43 files, 4 sites; modes {', '.join(modes)}\n"))
    with contextlib.redirect_stdout(io.StringIO()):
        cmd_ts_drift_pin(dtree, [], pin)
    check("ts-drift-pin: with no mode given it keeps the pin's own and each review, and the same tree writes the same pin",
          open(pin).read(), pin_text)
    stops = []
    for t, p, m in ((dtree, os.path.join(d, "no-pin.json"), []), (made(dvar, {"packages/a/package.json": "{"}), pin, modes)):
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                cmd_ts_drift_pin(t, m, p)
            stops.append(None)
        except SystemExit as e:
            stops.append(str(e.code))
    check("ts-drift-pin: no mode and no pin, or a surface file it cannot read, stops it, writing nothing, naming why",
          (stops[0],
           (stops[1] or "").startswith("::error::the CI surface cannot be pinned: packages/a/package.json: cannot be read as JSON ("),
           open(pin).read() == pin_text, os.path.exists(os.path.join(d, "no-pin.json"))),
          ("::error::no runner mode given, and the pin no-pin.json cannot be read (No such file or directory)", True, True, False))
    r, asked = drift()
    check("ts-drift: the tree as pinned, its sites reviewed, with dry runs a row runs each suite of, reads PASS, naming what "
          "it compared, its runner run once for each pinned mode",
          (r["row"], r["unit"], r["status"], r["failures"], asked, [s for s in (
              "each suite of the pinned modes is one a sami-checks row runs, and the 43 files and 4 reviewed sites of the CI "
              "surface are as pinned; ",
              f"{TS_RUNNER} workspace (9: packages/omptype; ",
              f"{TS_RUNNER} native (5: packages/natives; packages/tui; packages/collab-web; packages/typescript-edit-benchmark; "
              ".omp/tests/tui.test.ts)",
              f"{TS_RUNNER} coding-agent-native (2: packages/coding-agent (filters: test/a.test.ts, test/b c.test.ts); "
              "packages/coding-agent (filters: test/tools/d.test.ts))") if s not in r["note"]]),
          ("ts-native", TS_DRIFT_UNIT, "PASS", [], modes, []))
    for what, changes in (
            ("a dependency version", {"packages/a/package.json": pj(**{**a_pj, "dependencies": {"left-pad": "2.0.0"}})}),
            ("a package.json's layout and key order",
             {"package.json": json.dumps({**dict(reversed(list(root_pj.items()))),
                                          "scripts": dict(reversed(list(root_pj["scripts"].items())))})}),
            ("a bunfig.toml's section other than [test]",
             {"packages/a/bunfig.toml": a_bunfig.replace("exact = true", "exact = false")}),
            ("a file that nothing followed names or imports", {"packages/a/src/other.ts": "export const other = 2;\n"}),
            ("a file that a product file a helper imports imports, the stated limit",
             {"packages/a/src/below.ts": "export const below = 2;\n"}),
            ("a file that only the fork's own workflow names", {"tools/ours.sh": "bun test ./x.test.ts\n"}),
            ("a file that only the fork's own script names (Cargo.lock)", {"Cargo.lock": "# lock 2\n"}),
            ("the tree's own copy of the pin", {TS_DRIFT_PIN_PATH: '{"modes": []}\n'}),
            ("a package.json under node_modules or .git",
             {"node_modules/left-pad/package.json": pj(name="left-pad", scripts={"test": "x"}),
              ".git/x/package.json": pj(scripts={"test": "x"})})):
        r, _ = drift(made(dvar, changes))
        check(f"ts-drift: a change the pin does not record ({what}) reads PASS", (r["status"], r["failures"]), ("PASS", []))
    root_scripts = root_pj["scripts"]
    new_step = len(ci_yml.splitlines()) + 2
    planted_ts = 'Bun.spawnSync(["bun", "test", "./sc-planted-failing-test.test.ts"]);\n'
    planted_sh = "bun test ./sc-planted-failing-test.test.ts\n"

    def changed_callee(callee):
        return f"{callee} (whole file, which scripts/ci.ts runs) differs from the pin"

    def new_ts_site(kind, line):
        return (f"scripts/ci.ts (whole file) differs from the pin; scripts/ci.ts:{len(ci_ts.splitlines()) + 1}: {kind} that no "
                f"one has reviewed: {line}")

    for what, changes, said in (
            ("the reader's control: a helper a pinned entrypoint imports",
             {"packages/a/scripts/helper.ts": ('import { deep } from "./deep";\n'
                                               'Bun.spawnSync(["bun", "test", "./sc-planted-failing-test.test.ts"]);\n')},
             "packages/a/scripts/helper.ts (whole file, which packages/a/scripts/gen.ts imports) differs from the pin"),
            ("the reader's control: tools/ci-extra.sh, which only an upstream workflow names",
             {"tools/ci-extra.sh": "bun test ./sc-planted-failing-test.test.ts\n"},
             "tools/ci-extra.sh (whole file, which .github/workflows/ci.yml names) differs from the pin"),
            ("a helper two imports deep", {"packages/a/scripts/deep.ts": "export const deep = 2;\n"},
             "packages/a/scripts/deep.ts (whole file, which packages/a/scripts/helper.ts imports) differs from the pin"),
            ("a shell script that a followed script sources", {"tools/lib.sh": "bun test\n"},
             "tools/lib.sh (whole file, which scripts/ci.sh names) differs from the pin"),
            ("a product file that a helper imports", {"packages/a/src/product.ts": "export const product = 2;\n"},
             "packages/a/src/product.ts (whole file, which packages/a/scripts/gen.ts imports) differs from the pin"),
            ("a file that a reviewed site reaches", {"tools/extra.sh": "bun test\n"},
             f"tools/extra.sh (whole file, which the reviewed site scripts/ci.sh:{extra_line} reaches) differs from the pin"),
            ("a reviewed site whose text changed",
             {"scripts/ci.sh": ci_sh.replace('bash "$TOOLS/extra.sh"', 'bash "$TOOLS/other.sh"')},
             "scripts/ci.sh (whole file) differs from the pin; tools/extra.sh, which the pin records, is no longer in the tree's "
             f"CI surface; scripts/ci.sh:{extra_line}: bash of a path given only when it runs that no one has reviewed: "
             'bash "$TOOLS/other.sh"'),
            ("an import a followed helper cannot resolve",
             {"packages/a/scripts/helper.ts": ('import { deep } from "./deep";\nexport const helper = deep;\n'
                                               'import x from "./missing";\n')},
             "packages/a/scripts/helper.ts (whole file, which packages/a/scripts/gen.ts imports) differs from the pin; "
             'packages/a/scripts/helper.ts:3: an import it cannot resolve that no one has reviewed: import x from "./missing";'),
            ("a new non-literal import() in a followed helper",
             {"packages/a/scripts/deep.ts": "export const deep = 1;\nawait import(name);\n"},
             "packages/a/scripts/deep.ts (whole file, which packages/a/scripts/helper.ts imports) differs from the pin; "
             "packages/a/scripts/deep.ts:2: a dynamic import or require of a computed path that no one has reviewed: "
             "await import(name);"),
            ("a new step whose command word is a variable, in an upstream workflow",
             {".github/workflows/ci.yml": ci_yml + '      - run: |\n          "$X" --flag\n'},
             ".github/workflows/ci.yml (whole file) differs from the pin; .github/workflows/ci.yml:"
             f'{new_step}: a command word given only when it runs that no one has reviewed: "$X" --flag'),
            ("a new `bash \"$X\"` step in an upstream workflow", {".github/workflows/ci.yml": ci_yml + "      - run: bash \"$X\"\n"},
             ".github/workflows/ci.yml (whole file) differs from the pin; .github/workflows/ci.yml:"
             f'{new_step - 1}: bash of a path given only when it runs that no one has reviewed: - run: bash "$X"'),
            ("a new action", {".github/actions/x/action.yml": "runs:\n  using: composite\n"},
             ".github/actions/x/action.yml (whole file) is new since the pin"),
            ("a new workflow file", {".github/workflows/new.yml": "jobs: {}\n"},
             ".github/workflows/new.yml (whole file) is new since the pin"),
            ("a helper a pinned script runs (gen:prompts, through check:ts) that starts running a test",
             {"scripts/gen-prompts.ts": 'Bun.spawnSync(["bun", "test", "./sc-planted-failing-test.test.ts"]);\n'},
             "scripts/gen-prompts.ts (whole file) differs from the pin"),
            ("a script that `npm run` reaches (lint, through check), and nothing else",
             {"package.json": pj(**{**root_pj, "scripts": {**root_scripts, "lint": "bun test ./x.test.ts"}})},
             "package.json (scripts, workspaces) differs from the pin"),
            ("a script that runs another through a variable ($PM run lint)",
             {"package.json": pj(**{**root_pj, "scripts": {**root_scripts, "check": "$PM run lint"}})},
             "package.json (scripts, workspaces) differs from the pin"),
            ("a script that no test, hook or workflow names",
             {"package.json": pj(**{**root_pj, "scripts": {**root_scripts, "build": "tsc -b --force"}})},
             "package.json (scripts, workspaces) differs from the pin"),
            ("a package's own helper that its script names by path",
             {"packages/a/bench/run.ts": run_ts + "Bun.spawnSync(['bun', 'test']);\n"},
             "packages/a/bench/run.ts (whole file, which packages/a/package.json's scripts name) differs from the pin"),
            ("a file an upstream workflow names in a step's working directory", {"packages/a/run.sh": "bun test\n"},
             "packages/a/run.sh (whole file, which .github/workflows/ci.yml names) differs from the pin"),
            ("a file a local action runs, and what it requires", {"tools/act/lib.js": "module.exports = 2;\n"},
             "tools/act/lib.js (whole file, which tools/act/index.js imports) differs from the pin"),
            ("a new scripts/x.sh", {"scripts/x.sh": "bun test\n"}, "scripts/x.sh (whole file) is new since the pin"),
            ("a changed [test] root in a bunfig.toml",
             {"packages/a/bunfig.toml": a_bunfig.replace("[test]\n", '[test]\nroot = "src"\n')},
             "packages/a/bunfig.toml ([test]) differs from the pin"),
            ("a new nested package.json", {"packages/a/fixtures/b/package.json": pj(name="b")},
             "packages/a/fixtures/b/package.json (no scripts or workspaces) is new since the pin"),
            ("a new hook in a hidden package.json (.omp/tools, which test_ts_native installs)",
             {".omp/tools/package.json": pj(name="tools", dependencies={"x": "1.0.0"}, scripts={"postinstall": "bun test"})},
             ".omp/tools/package.json (scripts) differs from the pin"),
            ("a pinned file that is gone", {".github/workflows/release.yml": None},
             ".github/workflows/release.yml, which the pin records, is no longer in the tree's CI surface"),
            ("an import of the runner it cannot resolve", {TS_RUNNER: base_tree[TS_RUNNER] + 'import { gone } from "./gone";\n'},
             f"{TS_RUNNER} (whole file) differs from the pin; {TS_RUNNER}:7: an import it cannot resolve that no one has reviewed: "
             'import { gone } from "./gone";'),
            ("a new pwsh step that calls a computed path, in an upstream workflow",
             {".github/workflows/ci.yml": ci_yml + "      - shell: pwsh\n        run: |\n          & $env:X --version\n"},
             ".github/workflows/ci.yml (whole file) differs from the pin; .github/workflows/ci.yml:"
             f"{new_step + 1}: a pwsh call of a path given only when it runs that no one has reviewed: & $env:X --version"),
            ("a run of a computed path inside a quoted $(...) in a followed script", {"scripts/ci.sh": ci_sh + 'v="$(bash "$S")"\n'},
             "scripts/ci.sh (whole file) differs from the pin; scripts/ci.sh:"
             f'{len(ci_sh.splitlines()) + 1}: bash of a path given only when it runs that no one has reviewed: v="$(bash "$S")"'),
            ("the reader's control: the callee of a followed helper's Bun.spawnSync argv",
             {"packages/a/scripts/extra.ts": extra_ts + planted_ts}, changed_callee("packages/a/scripts/extra.ts")),
            ("the reader's control: the callee of a followed helper's Bun.$ template",
             {"packages/a/scripts/shelled.ts": planted_ts}, changed_callee("packages/a/scripts/shelled.ts")),
            ("the callee of a node:child_process execFileSync's literal helper path",
             {"packages/a/scripts/execd.ts": planted_ts}, changed_callee("packages/a/scripts/execd.ts")),
            ("the module a namespace import's fork runs", {"packages/a/scripts/forked.ts": planted_ts},
             changed_callee("packages/a/scripts/forked.ts")),
            ("the script a required spawnSync runs", {"packages/a/scripts/req.sh": planted_sh},
             changed_callee("packages/a/scripts/req.sh")),
            ("the script a Bun.spawn {cmd} runs", {"packages/a/scripts/obj.ts": planted_ts},
             changed_callee("packages/a/scripts/obj.ts")),
            ("the script an execSync command line runs", {"packages/a/scripts/cmd.sh": planted_sh},
             changed_callee("packages/a/scripts/cmd.sh")),
            ("a callee named relative to its caller's directory", {"packages/a/bench/near.ts": planted_ts},
             "packages/a/bench/near.ts (whole file, which packages/a/bench/run.ts runs) differs from the pin"),
            ("a file a process callee imports", {"packages/a/scripts/extra-lib.ts": "export const lib = 2;\n"},
             "packages/a/scripts/extra-lib.ts (whole file, which packages/a/scripts/extra.ts imports) differs from the pin"),
            ("a new non-literal spawn argument", {"scripts/ci.ts": ci_ts + 'Bun.spawnSync(["bun", script]);\n'},
             new_ts_site("bun of a path given only when it runs", 'Bun.spawnSync(["bun", script]);')),
            ("a new spawn of a computed argv", {"scripts/ci.ts": ci_ts + "Bun.spawn(command, { cwd });\n"},
             new_ts_site("a process call of a command given only when it runs", "Bun.spawn(command, { cwd });")),
            ("a new fork of a computed module", {"scripts/ci.ts": ci_ts + "cp.fork(worker);\n"},
             new_ts_site("node of a path given only when it runs", "cp.fork(worker);")),
            ("a new spawn of a script built in a template", {"scripts/ci.ts": ci_ts + 'Bun.spawnSync(["bun", `${root}/x.ts`]);\n'},
             new_ts_site("bun of a path given only when it runs", 'Bun.spawnSync(["bun", `${root}/x.ts`]);')),
            ("a new Bun.$ whose command word holds a ${...}", {"scripts/ci.ts": ci_ts + "await Bun.$`${dir}/bin/tool --check`;\n"},
             new_ts_site("a command word given only when it runs", "await Bun.$`${dir}/bin/tool --check`;")),
            ("a new execSync of a script built in a template", {"scripts/ci.ts": ci_ts + "cp.execSync(`bash ${script}`);\n"},
             new_ts_site("bash of a path given only when it runs", "cp.execSync(`bash ${script}`);")),
            ("the reader's control: the module a followed helper's spawn preloads, its code given inline",
             {"packages/a/scripts/preload.ts": planted_ts}, changed_callee("packages/a/scripts/preload.ts")),
            ("a new spawn whose -r module is computed", {"scripts/ci.ts": ci_ts + 'Bun.spawnSync(["bun", "-r", pre, "x.ts"]);\n'},
             new_ts_site("bun preload of a path given only when it runs", 'Bun.spawnSync(["bun", "-r", pre, "x.ts"]);')),
            ("a new spawn whose --import= module is built in a template",
             {"scripts/ci.ts": ci_ts + 'Bun.spawnSync(["bun", `--import=${pre}`, "-e", code]);\n'},
             new_ts_site("bun preload of a path given only when it runs", 'Bun.spawnSync(["bun", `--import=${pre}`, "-e", code]);')),
            ("a run of a computed --require module in a followed script", {"scripts/ci.sh": ci_sh + "bun --require \"$PRE\" -e 'x'\n"},
             "scripts/ci.sh (whole file) differs from the pin; scripts/ci.sh:"
             f"{len(ci_sh.splitlines()) + 1}: bun preload of a path given only when it runs that no one has reviewed: "
             "bun --require \"$PRE\" -e 'x'")):
        r, _ = drift(made(dvar, changes))
        check(f"ts-drift: {what} reads UNKNOWN naming it", (r["status"], r["failures"], unread_part(r)),
              ("UNKNOWN", [], f"not read: {said}"))
    r, _ = drift(made(dvar, {"packages/a/fixtures/app/package.json": "{"}))
    check("ts-drift: a package.json it cannot read reads UNKNOWN naming it",
          (r["status"], unread_part(r).startswith("not read: packages/a/fixtures/app/package.json: cannot be read as JSON (")),
          ("UNKNOWN", True))
    r, asked = drift(pin_path=os.path.join(d, "no-pin.json"))
    check("ts-drift: no pin reads UNKNOWN naming it, and runs no dry run", (r["status"], r["note"], asked),
          ("UNKNOWN", "not read: the pin no-pin.json cannot be read (No such file or directory); nothing compared", []))
    open(os.path.join(d, "bad-pin.json"), "w").write('{"modes": [], "files": []}\n')
    r, _ = drift(pin_path=os.path.join(d, "bad-pin.json"))
    check("ts-drift: a pin with no mode reads UNKNOWN naming it", (r["status"], r["note"]),
          ("UNKNOWN", "not read: the pin bad-pin.json holds no runner modes, files and sites it can read; nothing compared"))
    planted = made(os.path.join(d, "dplant"))
    with contextlib.redirect_stdout(io.StringIO()):
        cmd_plant("ts-native", planted)
    planted_drift, _ = drift(planted, dict(base_runs, workspace=(0, dry(package_run(TS_PLANT_PACKAGE, 2)) + ws_out, "")))
    check("ts-drift: the ts-native plant (its package first in the runner's list, which changes the runner too) reads FAIL "
          "naming the package alone, the runner's change UNKNOWN beside it",
          (planted_drift["status"], planted_drift["failures"], unread_part(planted_drift)),
          ("FAIL", [gap("workspace", TS_PLANT_PACKAGE)], f"not read: {TS_RUNNER} (whole file) differs from the pin"))
    r, _ = drift(runs=dict(base_runs, workspace=(0, ws_out.replace(dry(package_run("packages/utils", 2)), ""), "")))
    check("ts-drift: a suite the rows run and upstream does not is no failure", (r["status"], r["failures"]), ("PASS", []))
    moved_native = native_out.replace("$ bun test --only-failures --parallel=1",
                                      "$ bun test --only-failures --cwd=../nowhere --parallel=1", 2)
    r, _ = drift(runs=dict(base_runs, native=(0, moved_native, "")))
    check("ts-drift: a dry run's --cwd= moves its suite, which the label's directory's unit then does not run",
          (r["status"], r["failures"]), ("FAIL", [gap("native", "packages/nowhere")]))
    ca_js = dry(("packages/coding-agent (UI/TUI bucket; 1 files; parallel=1; chunk 1/1; 1 files)",
                 "bun test --only-failures test/x.test.js --parallel=1 --timeout=120000"))
    for what, changes, runs, want in (
            ("a coding-agent .test.js under test, which ts.sh ca's find does not run, reads FAIL naming it",
             {"packages/coding-agent/test/x.test.js": ""}, dict(base_runs, **{"coding-agent-native": (0, ca_js, "")}),
             [gap("coding-agent-native", "packages/coding-agent/test/x.test.js")]),
            ("a utils test under src whose path the utils unit's filter `test` does not hold reads FAIL naming it", {},
             dict(base_runs, workspace=(0, ws_out + dry(("packages/utils", "bun test ./src/a.spec.ts")), "")),
             [gap("workspace", "packages/utils/src/a.spec.ts")]),
            ("a utils test under src whose path that filter holds reads PASS", {},
             dict(base_runs, workspace=(0, ws_out + dry(("packages/utils", "bun test ./src/a.test.ts")), "")), [])):
        r, _ = drift(made(dvar, changes), runs)
        check(f"ts-drift: {what}", (r["status"], r["failures"]), ("FAIL" if want else "PASS", want))
    for what, run, said in (
            ("a line it cannot place", (0, ws_out + "warning: no timing history\n", ""),
             "its line 28 is no command header: 'warning: no timing history'"),
            ("a command whose label names no directory", (0, dry(("rust (cargo nextest; skipped if no Rust changes)",
                                                                  "bun scripts/run-rs-task.ts test:rs")), ""),
             "a label that names no directory it knows"),
            ("a command that is no bun test", (0, dry(("packages/x", "bun scripts/run-rs-task.ts test:rs")), ""), "is no `bun test`"),
            ("a header with no command", (0, ws_out + "\n==> packages/x\n", ""), "has no command"),
            ("a flag it does not read", (0, dry(("packages/x", "bun test --only-failures --bail packages")), ""),
             "the `bun test` flag --bail, which it does not read"),
            ("a flag that may take the next word", (0, dry(("packages/x", "bun test -t name")), ""),
             "the `bun test` flag -t, which it does not read"),
            ("a word the shell expands", (0, dry(("packages/x", "bun test $f")), ""),
             "`bun test` argument '$f', a word the shell expands"),
            ("an absolute path", (0, dry(("packages/x", "bun test /tmp/a.test.ts")), ""), "which is absolute"),
            ("an exit of 1", (1, ws_out, "error: Cannot find package '@oh-my-pi/pi-utils'"),
             "it ended 1: error: Cannot find package '@oh-my-pi/pi-utils'"),
            ("no command", (0, "", ""), "it printed no command"),
            ("a runner that could not be started", (None, "", "[Errno 2] No such file or directory: 'bun'"),
             "it could not be started: [Errno 2]")):
        r, _ = drift(runs=dict(base_runs, workspace=run))
        check(f"ts-drift: a dry run with {what} reads UNKNOWN, naming it",
              (r["status"], r["failures"], unread_part(r).startswith(f"not read: {TS_RUNNER}'s --dry-run of workspace: "),
               said in r["note"]), ("UNKNOWN", [], True, True))
    r, _ = drift(runs=dict(base_runs, native=(1, "", "error: x"), workspace=(0, ws_out + dry(package_run("packages/extra", 2)), "")))
    check("ts-drift: a suite no row runs outranks a dry run it could not read",
          (r["status"], r["failures"], unread_part(r)),
          ("FAIL", [gap("workspace", "packages/extra")], f"not read: {TS_RUNNER}'s --dry-run of native: it ended 1: error: x"))
    check("ts-drift: a unit whose arguments it cannot model makes the rows unreadable",
          (ts_unit_selectors([("odd", "packages/odd", 1, ["--bail"])])[1],
           ts_unit_selectors([("mix", ".", 1, ["./a.test.ts", "b"])])[1]),
          ("the unit odd: the `bun test` flag --bail, which it does not read",
           "the unit mix: `bun test` with both paths and filters, whose mix it does not model"))
    # The runner's own invocation (ts_runner_output), with a stand-in for bun on PATH that prints its
    # directory, its arguments and its pool width; and with no bun there at all.
    fake_bin = os.path.join(d, "fake-bin")
    os.makedirs(fake_bin)
    open(os.path.join(fake_bin, "bun"), "w").write(
        "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$(pwd -P)\" \"$*\" \"$OMP_TEST_CONCURRENCY\"\nexit 3\n")
    os.chmod(os.path.join(fake_bin, "bun"), 0o755)
    kept_path = os.environ.get("PATH", "")
    try:
        os.environ["PATH"] = fake_bin + os.pathsep + kept_path
        ran = ts_runner_output(dtree, "workspace")
        os.environ["PATH"] = os.path.join(d, "no-bin")
        not_ran = ts_runner_output(dtree, "workspace")
    finally:
        os.environ["PATH"] = kept_path
    check("ts-drift: the runner runs as `bun scripts/ci-test-ts.ts MODE --dry-run` in the tree with a pool of 4; no bun reads UNKNOWN",
          (ran, not_ran[0], ts_runner_suites(*not_ran)[1].startswith("it could not be started: ")),
          ((3, f"{os.path.realpath(dtree)}|{TS_RUNNER} workspace --dry-run|4\n", ""), None, True))
    exp_ts = [(row, unit) for row, unit, _ in expected_units(build)[0] if row in ("ts-small", "ts-native")]
    check("expected_units: the TypeScript rows' units, upstream's test_workspace and test_ts_native suites and the drift unit",
          ([u for row, u in exp_ts if row == "ts-small"], [u for row, u in exp_ts if row == "ts-native"]),
          (["natives", "utils", "fix-changelogs", "ci-release-publish", "mnemopi", "catalog", "ai", "agent", "omptype",
            "snapcompact", "stats", "metaharness", "test-preload"],
           ["tui", "collab-web", "typescript-edit-benchmark", ".omp/tests", "upstream's TS lists"]))

    # The TypeScript rows' plants, on a hand-made tree with each unit's place: in each bun unit of the
    # row, one failing test holding the needle where the unit's own arguments find it, every other file
    # as it was; for ts-native also the extra package, first in the runner's list (the dry run that then
    # prints it is the drift case above).
    def finds(d0, args, path):
        """Whether `bun test ARGS` run in D0 runs the test file PATH (both relative to the tree): a file
        under an argument that is no flag, or any under D0 when there is none."""
        rel = os.path.relpath(path, d0)
        pos = [os.path.normpath(a) for a in args if not a.startswith("-")]
        return (not rel.startswith("..") and bool(BUN_TEST_FILE.search(rel))
                and (not pos or any(rel == q or rel.startswith(q + "/") for q in pos)))

    runner_ts = "// The fast packages.\nconst fastWorkspacePackages = [\n\t\"packages/omptype\",\n];\n"

    def ts_tree(name):
        """A tree with each TypeScript unit's test file or directory, and a runner with its list."""
        t = os.path.join(d, name)
        for _, d0, _, args in TS_SMALL + TS_NATIVE:
            files = [a for a in args if BUN_TEST_FILE.search(a)]
            for f in files:
                p = os.path.join(t, d0, f)
                os.makedirs(os.path.dirname(p), exist_ok=True)
                open(p, "w").write('import { test } from "bun:test";\n\ntest("its own", () => {});\n')
            if not files:
                os.makedirs(os.path.join(t, d0, *[a for a in args if not a.startswith("-")]), exist_ok=True)
        os.makedirs(os.path.join(t, os.path.dirname(TS_RUNNER)), exist_ok=True)
        open(os.path.join(t, TS_RUNNER), "w").write(runner_ts)
        return t

    def tree_files(t):
        return {os.path.relpath(os.path.join(dp, f), t): open(os.path.join(dp, f)).read() for dp, _, fs in os.walk(t) for f in fs}

    for row, units in (("ts-small", TS_SMALL), ("ts-native", TS_NATIVE)):
        t = ts_tree(f"plant-{row}")
        before = tree_files(t)
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            cmd_plant(row, t)
        after = tree_files(t)
        changed = sorted(p for p in after if after[p] != before.get(p))
        planted = [p for p in changed if p != TS_RUNNER]
        found = {u: [p for p in planted if finds(d0, args, p)] for u, d0, _, args in units}
        check(f"the {row} plant: each unit's arguments find one planted test, and each planted test is a unit's",
              ({u: len(v) for u, v in found.items()}, sorted(p for v in found.values() for p in v) == planted),
              ({u: 1 for u, *_ in units}, True))
        check(f"the {row} plant: a test file a unit names keeps its text, the planted test after it; a new file holds that "
              "test alone; the test's name holds the needle the summary reads",
              ([p for p in planted if after[p] != (before[p] + f"\n{TS_PLANT_IMPORT}\n{TS_PLANT_TEST}\n" if p in before
                                                     else f"{TS_PLANT_IMPORT}\n\n{TS_PLANT_TEST}\n")],
               PLANTS[row][2] in TS_PLANT_TEST.split('"')[1], buf.getvalue().count(f"PLANT {row}: ")),
              ([], True, len(units) + (row == "ts-native")))
        if row == "ts-small":
            check("the ts-small plant leaves upstream's runner as it was", TS_RUNNER in changed, False)
        else:
            check("the ts-native plant: its package first in the runner's list",
                  (after[TS_RUNNER], f"PLANT ts-native: {TS_DRIFT_UNIT}: {TS_RUNNER}:3: \"{TS_PLANT_PACKAGE}\"," in buf.getvalue()),
                  (runner_ts.replace("= [\n", f"= [\n\t\"{TS_PLANT_PACKAGE}\",\n", 1), True))
    t = ts_tree("plant-gone")
    shutil.rmtree(os.path.join(t, TS_NATIVE[0][1]))
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cmd_plant("ts-native", t)
        stopped_plant = None
    except SystemExit as e:
        stopped_plant = str(e.code)
    check("the ts-native plant with a unit's directory missing stops the job, naming it", stopped_plant,
          f"::error::{TS_NATIVE[0][1]}, where the ts-native unit {TS_NATIVE[0][0]} looks for tests, is not in the tree: no place "
          "for its plant")
    t = ts_tree("plant-no-list")
    open(os.path.join(t, TS_RUNNER), "w").write("const otherPackages = [];\n")
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            cmd_plant("ts-native", t)
        stopped_plant = None
    except SystemExit as e:
        stopped_plant = str(e.code)
    check("the ts-native plant with no list in the runner stops the job, naming it", stopped_plant,
          f"::error::{TS_RUNNER} has no array {TS_PLANT_LIST} for the ts-native plant")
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
    planted = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"error","code":{"code":'
               '"rustdoc::broken_intra_doc_links"},"message":"unresolved link to `NoSuchItemPlanted`","spans":[{"file_name":'
               '"crates/shell/src/lib.rs","line_start":36,"column_start":1,"is_primary":true,"label":null}],"rendered":'
               '"error: unresolved link to `NoSuchItemPlanted`"}}')
    tg = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"error","code":{"code":'
          '"rustdoc::broken_intra_doc_links"},"message":"unresolved link to `TERM_GRACE`","spans":[{"file_name":'
          '"crates/shell/src/session.rs","line_start":%d,"column_start":%d,"is_primary":true,"label":'
          '"no item named `TERM_GRACE` in scope"}],"rendered":"error: unresolved link to `TERM_GRACE`"}}')
    nameddir = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"error","code":{"code":'
                '"rustdoc::broken_intra_doc_links"},"message":"unresolved link to `crate::bash::vm::zsh::nameddir`","spans":'
                '[{"file_name":"crates/shell/src/bash/store.rs","line_start":1243,"column_start":9,"is_primary":true,'
                '"label":"no item named `zsh` in module `vm`"}],"rendered":"error: unresolved link to '
                '`crate::bash::vm::zsh::nameddir`"}}')
    private_warning = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"warning","code":{"code":'
                       '"rustdoc::private_intra_doc_links"},"message":"public documentation for `value` links to private '
                       'item `ASSIGN_PREVIEW_BYTES`","spans":[{"file_name":"crates/shell/src/bash/event.rs","line_start":'
                       '812,"column_start":23,"is_primary":true,"label":"this item is private"}],"rendered":"warning: public '
                       'documentation for `value` links to private item `ASSIGN_PREVIEW_BYTES`"}}')
    e0432 = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"error","code":{"code":"E0432"},'
             '"message":"unresolved import `nosuch`","spans":[{"file_name":"src/lib.rs","line_start":1,"column_start":5,'
             '"is_primary":true,"label":"use of unresolved module or unlinked crate `nosuch`"}],"rendered":'
             '"error[E0432]: unresolved import `nosuch`"}}')
    note_e0432 = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"failure-note","code":null,'
                  '"message":"For more information about this error, try `rustc --explain E0432`.","spans":[],"rendered":'
                  '"For more information about this error, try `rustc --explain E0432`."}}')
    artifact = '{"reason":"compiler-artifact","target":{"name":"clean","kind":["lib"]}}'
    finished_no, finished_yes = '{"reason":"build-finished","success":false}', '{"reason":"build-finished","success":true}'

    def docs(lines, code):
        p = os.path.join(d, "docs.jsonl")
        open(p, "w").write("\n".join(lines) + "\n")
        r = parse_docs("public", p, os.path.join(d, "docs-absent.log"), code, 1)
        return r["status"], r["failures"], r["note"]

    pl = "crates/shell/src/lib.rs:36:1: unresolved link to 'NoSuchItemPlanted'"
    tg40 = "crates/shell/src/session.rs:40:27: unresolved link to 'TERM_GRACE' (no item named 'TERM_GRACE' in scope)"
    tg42 = "crates/shell/src/session.rs:42:46: unresolved link to 'TERM_GRACE' (no item named 'TERM_GRACE' in scope)"
    nd = ("crates/shell/src/bash/store.rs:1243:9: unresolved link to 'crate::bash::vm::zsh::nameddir' "
          "(no item named 'zsh' in module 'vm')")
    check("docs: the planted link", docs([planted, finished_no], "101"),
          ("FAIL", [pl], "1 broken intra-doc link(s), to 1 distinct target(s)"))
    check("docs: two links, and a warning of another lint", docs([private_warning, tg % (40, 27), nameddir, finished_no], "101"),
          ("FAIL", [tg40, nd], "2 broken intra-doc link(s), to 2 distinct target(s)"))
    check("docs: one target linked twice", docs([tg % (40, 27), tg % (42, 46), finished_no], "101"),
          ("FAIL", [tg40, tg42], "2 broken intra-doc link(s), to 1 distinct target(s)"))
    # The lint's other form in the private build of run 45442475434: a link that names two items.
    ambiguous = ('{"reason":"compiler-message","package_id":"omp-shell","message":{"level":"error","code":{"code":'
                 '"rustdoc::broken_intra_doc_links"},"message":"`deref` is both a function and a macro","spans":[{"file_name":'
                 '"crates/shell/src/bash/vm/state.rs","line_start":310,"column_start":26,"is_primary":true,"label":'
                 '"ambiguous link"}],"rendered":"error: `deref` is both a function and a macro"}}')
    check("docs: an ambiguous link", docs([ambiguous, finished_no], "101")[:2],
          ("FAIL", ["crates/shell/src/bash/vm/state.rs:310:26: 'deref' is both a function and a macro (ambiguous link)"]))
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

    # The CHANGELOGs as the tool saw them (changelog.sh's copy before any run), its list of the copies
    # (`<cp's exit>\t<the source's bytes>\t<path>`, one line a counted file), and the ceiling bun read
    # from the tool (256 bytes here, so that a ceiling written into sc.py instead of read reads wrong).
    # Each file is `# Changelog` (13 bytes), [Unreleased] of `u` bytes and one release of `r` bytes.
    # MISSING: a file whose copy failed (cp exit 1, no copy); SHORT: {name: (bytes kept, cp's exit)},
    # a copy that stopped part way; UNREADABLE: a whole copy sc.py may not read (mode 000).
    def clog_section(title, n):
        head = f"## [{title}]\n\n- "
        return head + "x" * (n - len(head) - 2) + "\n\n"

    def clog_tree(sizes=None, missing=(), short=None, root_name=None, unreadable=()):
        root = tempfile.mkdtemp(dir=d)
        names = ("agent", "ai", "browser-relay", "coding-agent", "natives", "tui", "a", "b", "c", "e", "f", "g", "h", "i")
        if root_name:
            names = names[:-1] + (root_name,)
        lines = []
        for name in names:
            u, r = (sizes or {}).get(name, (40, 40))
            text = "# Changelog\n\n" + clog_section("Unreleased", u) + clog_section("1.0.0", r)
            rel = f"packages/{name}/CHANGELOG.md"
            kept, code = (short or {}).get(name, (len(text), 0))
            if name in missing:
                kept, code = None, 1
            lines.append(f"{code}\t{len(text)}\t{rel}\n")
            if kept is None:
                continue
            os.makedirs(os.path.join(root, "packages", name))
            with open(os.path.join(root, rel), "w") as f:
                f.write(text[:kept])
            if name in unreadable:
                os.chmod(os.path.join(root, rel), 0)
        copies = os.path.join(root, "copies.tsv")
        with open(copies, "w") as f:
            f.writelines(lines)
        return root, copies

    def clog(text, code, diff_text="", write_exit="0", tree=None, ceiling="256", files="14"):
        lp, dp = os.path.join(d, "changelog.log"), os.path.join(d, "changelog.diff")
        open(lp, "w").write(text)
        open(dp, "w").write(diff_text)
        before, copies = tree or clog_tree()
        return parse_changelog(lp, code, 1, files, dp, write_exit, before, copies, ceiling)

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
    # A file over the tool's ceiling the tool cannot bring under it: --check exits 0 for a file whose
    # [Unreleased] alone is over (the tool keeps [Unreleased] and the newest release whatever their
    # size), so the row measures each file itself. Over is upstream's `>`: a file of exactly the
    # ceiling passes.
    clean = "Changelogs already clean since v1.0.0.\n"
    r = clog(clean, "0", tree=clog_tree({"coding-agent": (300, 40)}))
    check("changelog: a file over the ceiling only in [Unreleased]",
          (r["status"], r["passed"], r["failed"], r["note"], r["failures"]),
          ("FAIL", 13, 1, "14 CHANGELOGs, clean since v1.0.0; 1 over the tool's 256-byte ceiling",
           ["packages/coding-agent/CHANGELOG.md is over the 256-byte ceiling: 353 bytes, [Unreleased] 300 bytes"]))
    r = clog(clean, "0", tree=clog_tree({"tui": (200, 43)}))
    check("changelog: a file of exactly the ceiling", (r["status"], r["passed"], r["failures"]), ("PASS", 14, []))
    # A file over the ceiling that the tool would collapse: the tool's own line, as before, and the
    # file's size; one failed file, not two.
    r = clog(six, "1", relay_diff, tree=clog_tree({"ai": (100, 200)}))
    check("changelog: a file over the ceiling the tool would collapse",
          (r["status"], r["passed"], r["failed"], r["note"], r["failures"][1], r["failures"][6:]),
          ("FAIL", 8, 6, "6 of 14 CHANGELOGs would be rewritten (since v18.18.6-sami.20261123-214229); "
           "1 over the tool's 256-byte ceiling",
           "packages/ai/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released "
           "duplicate(s), 0 removed empty heading(s), 18 collapsed release(s); the write run left it unchanged",
           ["packages/ai/CHANGELOG.md is over the 256-byte ceiling: 313 bytes, [Unreleased] 100 bytes"]))
    # The ceiling is what bun read from the tool's export (changelog.sh), as the tool itself sees it:
    # anything but a whole number of bytes (bun failed, the export is gone or not a number) is no
    # reading, and so is a copy that failed or stopped part way, or fewer copies than the row counted.
    for said in ("", "undefined", "262144.5", "bun exit 1: error: Cannot find module"):
        r = clog(clean, "0", ceiling=said)
        check(f"changelog: the ceiling bun read was {said!r}", (r["status"], r["note"]),
              ("UNKNOWN", f"the sizes not read: no ceiling (MAX_CHANGELOG_BYTES read {said!r})"))
    r = clog(clean, "0", tree=clog_tree(missing=("tui",)))
    check("changelog: a copy that failed", (r["status"], r["note"]),
          ("UNKNOWN", "the sizes not read: packages/tui/CHANGELOG.md: cp exit 1"))
    r = clog(clean, "0", tree=clog_tree(short={"coding-agent": (20, 1)}))
    check("changelog: a copy that stopped part way", (r["status"], r["note"]),
          ("UNKNOWN", "the sizes not read: packages/coding-agent/CHANGELOG.md: cp exit 1"))
    r = clog(clean, "0", tree=clog_tree(short={"coding-agent": (20, 0)}))
    check("changelog: a short copy cp did not report", (r["status"], r["note"]),
          ("UNKNOWN", "the sizes not read: packages/coding-agent/CHANGELOG.md: the copy has 20 of 93 bytes"))
    r = clog(clean, "0", tree=clog_tree(sizes={"coding-agent": (300, 40)}, short={"coding-agent": (20, 1)}))
    check("changelog: an oversize file whose copy stopped part way", (r["status"], r["failures"]),
          ("UNKNOWN", []))
    r = clog(clean, "0", files="15")
    check("changelog: fewer copies than counted", (r["status"], r["note"]),
          ("UNKNOWN", "the sizes not read: 14 of the 15 CHANGELOGs the tool listed were copied"))
    r = clog(clean, "0", tree=clog_tree(unreadable=("tui",)))
    check("changelog: a copy that cannot be read", (r["status"], r["note"]),
          ("UNKNOWN", "the sizes not read: packages/tui/CHANGELOG.md: the copy could not be read (Permission denied)"))
    # The files are the tool's own list (changelog.sh asks bun for it): a list of none is no reading.
    root0, copies0 = clog_tree()
    open(copies0, "w").close()
    r = clog(clean, "0", tree=(root0, copies0), files="0")
    check("changelog: the tool listed no CHANGELOG", (r["status"], r["note"]),
          ("UNKNOWN", "the sizes not read: the tool listed no CHANGELOG"))
    # bun could not list the files (changelog.sh then counts none) but --check ran: its rewrites stay
    # the row's faults, and no count goes below zero.
    r = clog(six, "1", relay_diff, tree=(root0, copies0), files="0")
    check("changelog: the tool's rewrites when it listed no CHANGELOG", (r["status"], r["passed"], r["failed"], r["note"]),
          ("FAIL", 0, 6, "6 of 0 CHANGELOGs would be rewritten (since v18.18.6-sami.20261123-214229); "
           "the sizes not read: the tool listed no CHANGELOG"))
    # A size over the ceiling that was read is a fault whatever else the row could not read: the
    # tool stopped or failed, another file's copy failed, or the tool already found a fault.
    over = {"coding-agent": (300, 40)}
    line = "packages/coding-agent/CHANGELOG.md is over the 256-byte ceiling: 353 bytes, [Unreleased] 300 bytes"
    r = clog(six, "124", tree=clog_tree(over))
    check("changelog: an oversize file when the time bound ended the tool",
          (r["status"], r["passed"], r["failed"], r["note"], r["failures"]),
          ("FAIL", 0, 1, "exit 124: the time bound or a signal ended it; 1 over the tool's 256-byte ceiling", [line]))
    r = clog("Failed with exit code 128\n", "1", tree=clog_tree(over))
    check("changelog: an oversize file when the tool failed", (r["status"], r["failures"]), ("FAIL", [line]))
    r = clog(clean, "0", tree=clog_tree(over, missing=("tui",)))
    check("changelog: an oversize file when another file's copy failed",
          (r["status"], r["passed"], r["failed"], r["note"], r["failures"]),
          ("FAIL", 13, 1, "14 CHANGELOGs, clean since v1.0.0; 1 over the tool's 256-byte ceiling; "
           "the sizes not all read: packages/tui/CHANGELOG.md: cp exit 1", [line]))
    r = clog(clean, "0", tree=clog_tree(over, unreadable=("tui",)))
    check("changelog: an oversize file when another copy cannot be read",
          (r["status"], r["passed"], r["failed"], r["note"], r["failures"]),
          ("FAIL", 13, 1, "14 CHANGELOGs, clean since v1.0.0; 1 over the tool's 256-byte ceiling; "
           "the sizes not all read: packages/tui/CHANGELOG.md: the copy could not be read (Permission denied)", [line]))
    r = clog(six, "1", relay_diff, ceiling="undefined")
    check("changelog: the tool's fault when no ceiling was read", (r["status"], r["failed"], r["note"]),
          ("FAIL", 6, "6 of 14 CHANGELOGs would be rewritten (since v18.18.6-sami.20261123-214229); "
           "the sizes not read: no ceiling (MAX_CHANGELOG_BYTES read 'undefined')"))
    r = clog("Failed with exit code 128\n", "1", tree=clog_tree(missing=("tui",)))
    check("changelog: the tool failed and a copy failed", (r["status"], r["note"]),
          ("UNKNOWN", "exit 1: Failed with exit code 128; the sizes not read: packages/tui/CHANGELOG.md: cp exit 1"))
    # A file over the ceiling is one finding at every cut while its size moves, whatever its path.
    for path in ("packages/x/CHANGELOG.md", "packages/probe name/CHANGELOG.md"):
        check(f"changelog: an oversize file's finding without its sizes ({path})",
              finding_keys("changelog", f"{path} is over the 262144-byte ceiling: 334803 bytes, [Unreleased] 306176 bytes"),
              finding_keys("changelog", f"{path} is over the 262144-byte ceiling: 329558 bytes, [Unreleased] 300931 bytes"))
    r = clog(clean, "0", tree=clog_tree({"probe name": (300, 40)}, root_name="probe name"))
    check("changelog: an oversize file whose path has a space", r["failures"],
          ["packages/probe name/CHANGELOG.md is over the 256-byte ceiling: 353 bytes, [Unreleased] 300 bytes"])
    # An internal compiler error: the level rustc's JSON gives one (rustc_errors Level::Bug).
    ice = json.dumps({"reason": "compiler-message", "package_id": "omp-shell", "message": {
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
    check("summary: docs and changelog rows pass", ("| rustdoc intra-doc links (omp-shell) | **PASS** | 2 / 0 / 0 / 0 |" in out,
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
          ("| rustdoc intra-doc links (omp-shell) | **FAIL** | 0 / 0 / 2 / 0 |" in out,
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
    planted_fmt = "crates/ast/src/lib.rs:90: fn sc_rustfmt_plant(){}"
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
    # The clippy row: a crate that did not lint every unit names each one UNKNOWN beside the finding
    # it read; one whose every failure is known reads UNKNOWN, not KNOWN, beside a unit not linted.
    clippy_title = next(t for t, k in ROWS if k == "clippy")
    vfs_file = next(f for f in os.listdir(res2) if f.endswith(".json")
                    and (json.load(open(os.path.join(res2, f)))["row"], json.load(open(os.path.join(res2, f)))["unit"]) == ("clippy", "omp-vfs"))
    json.dump(lib_stopped, open(os.path.join(res2, vfs_file), "w"))
    rc, out = summary2(rows_env="clippy")
    check("summary: a clippy crate whose lib stopped names its finding FAILED and each unit it did not lint UNKNOWN",
          (f"| {clippy_title} | **FAIL** | 5 / 0 / 1 / 0 |" in out,
           f"`omp-vfs` (runner): FAILED `crates/vfs/src/lib.rs:12: clippy::too_long_first_doc_paragraph: {long_doc}`" in out,
           f'`omp-vfs` (runner): UNKNOWN: 3 unit(s) not linted, so their findings are not known: {skipped}: `bin "vb" test`, '
           '`test "ta"`, `test "tb"`' in out, "fewer here than in the clippy baseline" in out, rc), (True, True, True, False, 1))
    known_c = write("known-clippy.txt", f"clippy\trunner\tomp-vfs\tcrates/vfs/src/lib.rs:12: clippy::too_long_first_doc_paragraph: "
                                        f"{long_doc}\tbeing fixed\n")
    rc, out = summary2(rows_env="clippy", known_path=known_c)
    check("summary: a clippy crate whose every failure is known reads UNKNOWN beside units it did not lint",
          (f"| {clippy_title} | **UNKNOWN** | 5 / 0 / 0 / 1 |" in out,
           "`omp-vfs` (runner): UNKNOWN: every failure is known, but 3 unit(s) of the crate were not linted, each named below" in out),
          (True, True))
    json.dump(result("clippy", "omp-vfs", "runner", "PASS", "0", 1, 1), open(os.path.join(res2, vfs_file), "w"))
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
           f"### omp-shell memory bench, release (benches/memory.rs: its PASS/MISS targets): `{MEMBENCH_UNIT}` read FAIL, exit 0" in out,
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
          ("| omp-shell memory bench, release (benches/memory.rs: its PASS/MISS targets) | **FAIL** |" in out,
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
                               f"@@//crates/shell/Cargo.toml: the lock records sha256 {a64[:12]}, the file is {c64[:12]}"]),
              open(os.path.join(res2, blk), "w"))
    rc, out = summary2(rows_env="bazel-lock", plant_env="bazel-lock")
    check("summary: a planted bazel-lock run whose failures name other Cargo files only",
          (f"**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `@@//Cargo.toml:`: "
           f"`{BAZEL_LOCK_UNIT}`." in out, rc), (True, 1))
    json.dump(result("bazel-lock", BAZEL_LOCK_UNIT, "runner", "PASS", "0", 1, 19), open(os.path.join(res2, blk), "w"))
    # The ts-native row's control: each of its units must read FAIL naming the needle, the drift unit
    # with the result it gives the planted tree above; a drift unit that misses the package is a control
    # that failed, named.
    tn = {}
    for f in os.listdir(res2):
        r = json.load(open(os.path.join(res2, f)))
        if r["row"] == "ts-native":
            tn[r["unit"]] = f
    tn_units = [u for u, *_ in TS_NATIVE] + [TS_DRIFT_UNIT]
    planted_case = "sc-planted-failing-test.test.ts::" + TS_PLANT_TEST.split('"')[1]
    for u, *_ in TS_NATIVE:
        json.dump(result("ts-native", u, "runner", "FAIL", "1", 1, 3, 1, failures=[planted_case]), open(os.path.join(res2, tn[u]), "w"))
    json.dump(planted_drift, open(os.path.join(res2, tn[TS_DRIFT_UNIT]), "w"))
    rc, out = summary2(rows_env="ts-native", plant_env="ts-native")
    check("summary: a planted ts-native run that each unit names, the drift unit by the planted package",
          (f"The control caught it: the row reads FAIL, and each of its units ({', '.join(f'`{u}`' for u in tn_units)}) "
           f"names `{TS_PLANT}`." in out, rc), (True, 1))
    json.dump(result("ts-native", TS_DRIFT_UNIT, "runner", "PASS", 0, 0, 1), open(os.path.join(res2, tn[TS_DRIFT_UNIT]), "w"))
    rc, out = summary2(rows_env="ts-native", plant_env="ts-native")
    check("summary: a planted ts-native run whose drift unit does not name the planted package",
          (f"**THE CONTROL FAILED**: the row reads FAIL, and these units do not read FAIL naming `{TS_PLANT}`: `{TS_DRIFT_UNIT}`."
           in out, rc), (True, 1))
    for u in tn_units:
        json.dump(result("ts-native", u, "runner", "PASS", 0, 1, passed=1), open(os.path.join(res2, tn[u]), "w"))
    rc, out = summary2(drop=[f for f in docs_i.values() if os.path.exists(os.path.join(res2, f))] + log_i)
    check("summary: no docs or changelog result", ("| rustdoc intra-doc links (omp-shell) | **UNKNOWN** | 0 / 0 / 0 / 2 |" in out,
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
    # here. The bazel-lock row has no result at the previous cut (a row new at this cut), and
    # rust_test failed here and passed there. Only the plant, the test that passed, the two CHANGELOG
    # findings, the other panic, the bazel-lock unit and the Rust row are first seen.
    res3, prev3, known3 = os.path.join(d, "res3"), os.path.join(d, "prev3"), os.path.join(d, "known3.txt")
    os.makedirs(res3)
    open(known3, "w").write("# none\n")
    units3 = expected_units(build2)[0]
    at3 = {u: os.path.join(res3, f"{i}.json") for i, u in enumerate(units3)}
    set3 = next(u for u in units3 if u[0] == "set-runner")
    ca3 = [u for u in units3 if u[0] == "ts-ca"]
    docs3, docs3p = ("docs", "public", "runner"), ("docs", "private", "runner")
    link = "crates/shell/src/{}.rs:{}:{}: unresolved link to '{}' (no item named '{}' in scope)"
    planted3 = link.format("lib", 36, 1, "NoSuchItemPlanted", "NoSuchItemPlanted")
    log3 = "packages/x/CHANGELOG.md: 0 promoted item(s), {} collapsed release(s); from line {}: -## [1.0.0]"
    clog3 = ("packages/y/CHANGELOG.md: 0 promoted item(s), 0 merged duplicate heading(s), 0 dropped released duplicate(s), "
             "{} removed empty heading(s), 3 collapsed release(s); from line 7: -### Planted empty heading")
    panic3 = "exit 101: thread 'main' panicked at crates/shell/benches/memory.rs:{}:2: assertion failed: {}"
    bench3 = ("membench", MEMBENCH_UNIT, "runner")
    lock3 = ("bazel-lock", BAZEL_LOCK_UNIT, "runner")
    lint3 = "crates/vfs/src/lib.rs:{}:{}: clippy::needless_return: unneeded 'return' statement"
    here3 = {set3: ["standing::t", "newly::t"], docs3: [planted3, link.format("a", 3372, 8, "Job::facts", "Job")],
             ca3[0]: ["moved::t"], ("changelog", "changelogs", "runner"): [log3.format(29, 1713), clog3.format(1)],
             bench3: [panic3.format(251, "every idle vproc frees its frame")],
             ("macos", PLATFORM_CRATES, "runner"): ["omp-shell::slow::t (TIMEOUT)"], ("clippy", "omp-vfs", "runner"): [lint3.format(12, 5)],
             lock3: ["@@//Cargo.toml: the lock records sha256 0123456789ab, the file is 89abcdef0123; Bazel names it",
                     "@@//crates/a/Cargo.toml: the lock records sha256 a1b2c3d4e5f6, the file is 6f5e4d3c2b1a"]}
    there3 = {set3: ["standing::t"], docs3: [link.format("a", 3370, 8, "Job::facts", "Job")], ca3[1]: ["moved::t"],
              ("changelog", "changelogs", "runner"): [log3.format(28, 1719), clog3.format(0)], ("macos", PLATFORM_CRATES, "runner"): ["omp-shell::slow::t"],
              ("clippy", "omp-vfs", "runner"): [lint3.format(10, 9)], bench3: [panic3.format(249, "the shell stays under its bound")]}

    def unit3(u, failures, passed=("t",)):
        return result(*u, "FAIL" if failures else "PASS", 1 if failures else 0, 1, passed=len(passed), failed=len(failures),
                      failures=failures, tests=[(t, 1.0) for t in list(passed) + list(failures)])

    for u in units3:
        json.dump(unit3(u, here3.get(u, [])), open(at3[u], "w"))
    prev_units3 = [unit3(u, there3.get(u, []), ("t", "newly::t") if u == set3 else ("t",)) for u in units3 if u != lock3]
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

    def summary3(previous, plant_env="", rows_env=None, rust_env="rust_test=failure rust_test_macos=success"):
        """cmd_summary on res3 against PREVIOUS (SC_PREVIOUS; None: unset): (its summary, its verdict record)."""
        env = dict(SC_PLANT=plant_env, SC_VERDICT=vfile, SC_ROWS=rows_env, SC_RUST_TESTS=rust_env, SC_PREVIOUS=previous)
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
             ("unit", "bazel-lock", BAZEL_LOCK_UNIT, "2 failure(s)", None, "the previous cut's report has no result for its unit"),
             ("row", "rust_test", None, "the row reads FAIL", None, "it read PASS at the previous cut, and no unit of it "
              "could be read here, so its findings were not compared")]
    out, rec = summary3(previous3(prev_units3, about={"from": from3, "why": None}))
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
          [(2, here3[lock3])])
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
              ("macos", "omp-shell::a::b (TIMEOUT)", "omp-shell::a::b"),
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
              ("rustfmt", "crates/b/src/a.rs:1: fn a() {", "crates/b/src/a.rs:1: fn b() {"),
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
    fmt3 = [u for u in units3 if u[0] == "rustfmt"]
    plant3 = {u: f"{os.path.dirname(u[1]) or 'crates/ast'}/src/lib.rs:90: {PLANTS['rustfmt'][1]}" for u in fmt3}
    many = [f"crates/ast/src/a.rs:{i}: fn f{i}(){{}}" for i in range(1, FIRST_SEEN_NAMED + 2)]
    for u in fmt3:
        json.dump(unit3(u, (many if u == fmt3[0] else []) + [plant3[u]]), open(at3[u], "w"))
    out, rec = summary3(previous3([r for r in prev_units3 if r["row"] != "rustfmt"]), plant_env="rustfmt", rows_env="rustfmt")
    check("first seen: a plant past the tenth failure of a unit with no previous result is named in its entry",
          (rec.get("plant_caught"), rec.get("plant_first_seen"),
           [(e["unit"], e["failed"], e["failures"]) for e in rec.get("first_seen", [])] if isinstance(rec.get("first_seen"), list) else None),
          (True, True, [(fmt3[0][1], FIRST_SEEN_NAMED + 2, many[:FIRST_SEEN_NAMED] + [plant3[fmt3[0]]])]
           + [(u[1], 1, [plant3[u]]) for u in fmt3[1:]]))
    for u in fmt3:
        json.dump(unit3(u, []), open(at3[u], "w"))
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
    check("previous-report: the run the dispatch input names", fetch(dict(good, **{"repos/o/r/actions/runs/97": gh_run(97, "a")}), "97"),
          (97, None, ["about.json", "results.json"]))
    check("previous-report: a named run that is not there", fetch(good, "7")[:2],
          (None, "the previous run could not be found: gh api repos/o/r/actions/runs/7 exited 1: gh: Not Found (HTTP 404)"))
    check("previous-report: a named run that is no run id", fetch(good, "latest")[:2], (None, "the dispatch input previous ('latest') is no run id"))

    # The Rust rows, finding by finding (.github/sami/findings.sh, RUST_FINDING_STEPS). The measured
    # case: crates/shell/BUILD.bazel named a test file upstream had deleted, so from Cut15 the row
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
    no_result = ("finding", "Rust tests", "//crates/shell:shell_integration_tests_tests/zle_vi_pty_test is a test target, "
                 "but bazel test has no result for it: skipped as incompatible with the runner, left out by a test filter, or "
                 "not built")
    standing = ("finding", "Rust tests", "//crates/shell:shell_test bash::vm::ended_subshell_output::"
                "a_cancel_runs_no_trap_in_an_ended_subshell failed and is not in .github/sami/rust-test-known-failures.txt")
    listed = ("finding", "Rust test skips", "//crates/shell:shell_test (main) reported 4310 tests and filtered out 2, "
              "but its binary lists 4313")
    listed_moved = ("finding", "Rust test skips", "//crates/shell:shell_test (main) reported 4330 tests and filtered out "
                    "3, but its binary lists 4334")
    printed = ("finding", "Rust test printed", "crates/shell/src/sys/fs.rs:12: a doctest rustdoc runs prints (println!)")
    printed_moved = ("finding", "Rust test printed", "crates/shell/src/sys/fs.rs:40: a doctest rustdoc runs prints (println!)")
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
               ("finding", "Rust tests", "//crates/shell:shell_test bash::vm::another::test failed and is not in "
                ".github/sami/rust-test-known-failures.txt"))}, there4)[1]))),
          ([], ["Rust tests: //crates/shell:shell_test bash::vm::another::test failed and is not in "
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

    if fails:
        for f in fails:
            print(f"SELFTEST FAIL {f}")
        sys.exit(1)
    print("SELFTEST OK: libtest (60 s warning, hang, kill, self-skip), nextest, bun and clippy counters, a JUnit "
          "report damaged by bytes that are not UTF-8 (with a failure, with none, broken, every failure known), the "
          "platform report reader, the tree's real skip lines and partial passes, the shard assignment and "
          "per-user weights, the summary's UNKNOWN for a unit no job or two jobs reported, its exit (0 PASS, 1 FAIL, "
          "2 UNKNOWN, a fault outranking a row that could not be read, 2 for a summary that stopped), the known and flaky "
          "entries, skip-forms and skip-lines with their controls, the gVisor rows and their known skips, the "
          "docs and changelog rows with their planted controls, the bazel-lock row's reading of Bazel and its "
          "plant, the ts-native row's pin of the CI surface, "
          "what it follows from upstream's CI (imports, named paths and the paths a process call runs) and its reviewed "
          "sites, and its runner's dry runs (PASS, a suite no row runs, "
          "UNKNOWN for a pinned file or field that changed or a site no one reviewed, none for what it does not pin, or "
          "output it cannot read whole) and both TypeScript rows' plants, "
          "the Rust tests' rows from their jobs' conclusions, the row selection (its jobs from the "
          "workflow's needs, the cut's every row, a control on a row that does not run), the summary's NOT RUN "
          "rows and verdict line, its first-seen comparison "
          "with the previous cut's report (a new finding listed, one at both cuts not, UNKNOWN for a report that "
          "is missing or does not parse, the plant's control, and the run previous-report fetches), and that "
          "comparison over the Rust rows' own findings (a findings file read whole, or UNKNOWN with the reason; a "
          "step that did not run told from one that wrote no file; a finding first made at a cut named though the "
          "row read FAIL at the cut before; one whose counts or place moved not named; and a row no step of which "
          "could be read compared by its verdict and named as not compared)")


# The docs row (docs.sh): `cargo doc --no-deps -p omp-shell` with -D rustdoc::broken_intra_doc_links,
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
# The tool's per-file ceiling is its export MAX_CHANGELOG_BYTES as bun reads it (changelog.sh), a whole
# number of bytes; a release heading as the tool reads one (its isReleaseHeading).
CHANGELOG_CEILING = re.compile(r"[1-9]\d*")
CHANGELOG_RELEASE = re.compile(rb"^## \[[^\]]+\]")
# Each row's control, the dispatch input `plant`: row key -> (the file, the line the job adds to it
# before it runs, the words a failure of the row must then hold). omp-shell's first public module
# gets a doc comment that links to no item; a small CHANGELOG gets an empty category heading after
# its first `## [` heading ([Unreleased] in this tree), which fix-changelogs removes; each cargo
# workspace the rustfmt row checks gets a function rustfmt would space out at the end of its first
# target root (rustfmt_plant_target), so each unit of the row must name it; the memory bench's shell
# gets a 1 MiB reserve in a list its kernel keeps (Shell::create, just after the kernel is made),
# which the shell's drop frees, so the bench's shell line must read MISS; each unit of a TypeScript
# row gets a test that fails, and the ts-native row's drift unit a suite no row runs.
# The TypeScript rows' control (plant_ts): one test that fails, its name holding TS_PLANT, in each bun
# unit of the row where the unit's `bun test` arguments find it: at the end of the test file they name,
# under a namespace import of its own so that it cannot clash with the file's imports, or else in a
# new file in the directory they name. The ts-native row's drift unit gets TS_PLANT_PACKAGE first in
# TS_PLANT_LIST of upstream's runner: a package that runner's workspace mode then prints and no row
# runs, which the drift unit must name.
TS_PLANT = "sc-planted-failing-test"
TS_PLANT_IMPORT = 'import * as scPlant from "bun:test";'
TS_PLANT_TEST = f'scPlant.test("{TS_PLANT}: the row\'s control", () => scPlant.expect("planted").toBe("caught"));'
TS_PLANT_PACKAGE = f"packages/{TS_PLANT}"
TS_PLANT_LIST = "fastWorkspacePackages"
PLANTS = {
    "docs": ("crates/shell/src/lib.rs", "/// See [`NoSuchItemPlanted`].", "NoSuchItemPlanted"),
    "changelog": ("packages/browser-relay/CHANGELOG.md", "### Planted empty heading", "Planted empty heading"),
    "rustfmt": ("the first target root of each cargo workspace the row checks", "fn sc_rustfmt_plant(){}", "sc_rustfmt_plant"),
    "membench": ("crates/shell/src/bash/vm/mod.rs", "k.callout_labels.reserve_exact(1 << 17);", "memory shell:"),
    # One comment line at the end of the root Cargo.toml, a file the lock records by its sha256: Bazel
    # must then name it, and the row's failure for it starts `@@//Cargo.toml:`.
    "bazel-lock": ("Cargo.toml", "# sami-checks plant: bazel-lock", "@@//Cargo.toml:"),
    "ts-small": (f"the end of each unit's test file, or a new {TS_PLANT}.test.ts where the unit's `bun test` looks",
                 TS_PLANT_TEST, TS_PLANT),
    "ts-native": (f"the end of each bun unit's test file, or a new {TS_PLANT}.test.ts where the unit's `bun test` looks "
                  f"(and {TS_PLANT_PACKAGE} to {TS_PLANT_LIST} in {TS_RUNNER}, for the drift unit)",
                  TS_PLANT_TEST, TS_PLANT),
}
# The line of Shell::create the membench plant goes after: the kernel the shell owns is made there.
MEMBENCH_PLANT_AT = "let mut k = Kernel::new("
# The memory bench row (membench.sh): omp-shell's benches/memory.rs, built by `cargo bench --no-run`
# (cargo's bench profile, which inherits release) and run once, as `cargo bench` runs it. A target
# line holds `(target …) PASS` or `(target …) MISS` (benches/common's verdict after the target's
# bound); the bench's other lines hold numbers too, and the summary lists every line it printed,
# its stderr too (a panic, an assertion's values).
MEMBENCH_UNIT = "crates/shell/benches/memory.rs"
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
    """One run of omp-shell's memory bench: OUT its stdout, ERR its stderr, EXIT and SECS the run's;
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


def changelog_sizes(before, copies):
    """The CHANGELOGs changelog.sh copied into BEFORE before any run (the files the tool reads), by
    COPIES, its list of them (`<cp's exit>\t<the source's bytes>\t<path>`, one line a file):
    ({path: (bytes, bytes of its [Unreleased] or None)} of each copy that cp finished, that sc.py
    could read and that has its source's bytes, [the other files, each with why]). [Unreleased] runs
    from its heading to the next release heading, or to the end of the file."""
    lines = read_lines(copies)
    if lines is None:
        return {}, [f"no list of the copies ({copies})"]
    out, bad = {}, []
    for line in lines:
        code, src, path = (line.split("\t", 2) + ["", ""])[:3]
        copy = os.path.join(before, path)
        if code != "0":
            bad.append(f"{path}: cp exit {code}")
            continue
        if not path or not os.path.isfile(copy):
            bad.append(f"{path or line!r}: no copy")
            continue
        try:
            with open(copy, "rb") as f:
                data = f.read()
        except OSError as e:
            bad.append(f"{path}: the copy could not be read ({e.strerror or e})")
            continue
        if src != str(len(data)):
            bad.append(f"{path}: the copy has {len(data)} of {src} bytes")
            continue
        start = unreleased = None
        off = 0
        for text in data.splitlines(keepends=True):
            if CHANGELOG_RELEASE.match(text):
                if start is not None:
                    unreleased = off - start
                    break
                if text.startswith(b"## [Unreleased]"):
                    start = off
            off += len(text)
        if start is not None and unreleased is None:
            unreleased = len(data) - start
        out[path] = (len(data), unreleased)
    return out, bad


def parse_changelog(log, exit_code, secs, files, diff, write_exit, before, copies, ceiling,
                    row="changelog", unit="changelogs"):
    """The changelog row: fix-changelogs.ts --check (parse_changelog_check), then each CHANGELOG
    changelog.sh copied into BEFORE before any run (COPIES, its list) over CEILING, the tool's
    MAX_CHANGELOG_BYTES as bun read it. The tool cannot bring under its ceiling a file whose
    [Unreleased] and newest release alone are over it, and its --check then passes, so the row measures
    each file itself: one over is a failure (`path is over the N-byte ceiling: B bytes, [Unreleased] U
    bytes`) beside the tool's own line for it, whatever else the row could not read (the tool stopped
    or failed, another copy failed). A ceiling that is not a whole number, a copy cp did not finish,
    that sc.py could not read or that lacks bytes of its source, fewer copies than FILES (the files
    the tool listed), or no file listed, is a size not read: UNKNOWN when nothing else found a fault."""
    r = parse_changelog_check(log, exit_code, secs, files, diff, write_exit, row, unit)
    n = int(files)
    sizes, why = changelog_sizes(before, copies)
    if n == 0:
        why.append("the tool listed no CHANGELOG")
    elif len(sizes) + len(why) != n:
        why.append(f"{len(sizes) + len(why)} of the {n} CHANGELOGs the tool listed were copied")
    if not CHANGELOG_CEILING.fullmatch(ceiling):
        why.insert(0, f"no ceiling (MAX_CHANGELOG_BYTES read {ceiling!r})")
        sizes = {}
    why = ", ".join(why)[:400]
    over = [(p, b, u) for p, (b, u) in sizes.items() if b > int(ceiling)]
    if not over:
        if not why:
            return r
        if r["status"] == "PASS":
            return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note=f"the sizes not read: {why}")
        return dict(r, note=f"{r['note']}; the sizes not read: {why}")
    listed = {f.partition(": ")[0] for f in r["failures"]}
    new = sum(p not in listed for p, _, _ in over)
    fails = r["failures"] + [f"{p} is over the {ceiling}-byte ceiling: {b} bytes, "
                             + (f"[Unreleased] {u} bytes" if u is not None else "no [Unreleased]") for p, b, u in over]
    note = f"{r['note']}; {len(over)} over the tool's {ceiling}-byte ceiling" + (f"; the sizes not all read: {why}" if why else "")
    return result(row, unit, "runner", "FAIL", exit_code, secs, max(r["passed"] - new, 0), r["failed"] + new,
                  failures=fails, note=note)


def parse_changelog_check(log, exit_code, secs, files, diff, write_exit, row, unit):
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
        return result(row, unit, "runner", "FAIL", exit_code, secs, max(n - len(listed), 0), len(listed), failures=fails,
                      note=note)
    said = " / ".join(line.strip() for line in text.splitlines() if line.strip())
    return result(row, unit, "runner", "UNKNOWN", exit_code, secs, note=f"exit {exit_code}: {said[:400] or 'no output'}")


# The rustfmt row (rustfmt.sh): `cargo fmt --all --check -v` in each cargo workspace the gate builds,
# the root one and each one .github/sami/rust-test-cargo-workspaces.txt lists (rust-test-parity.sh
# fails while a tracked Cargo.toml outside the root workspace is missing there; the Rust tests run
# each one listed). rustfmt reads the rustfmt.toml nearest each file, so a workspace with none of its
# own takes the root's, as a developer's `cargo fmt` there does.
RUSTFMT_WORKSPACES_LIST = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sami", "rust-test-cargo-workspaces.txt")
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


def rustfmt_workspaces(path=RUSTFMT_WORKSPACES_LIST):
    """The manifests of the cargo workspaces the rustfmt row checks, relative to the tree: Cargo.toml,
    then the first word of each entry line of the list (as rust-test-lists.sh's list_entries reads
    it), in its order. None when the list cannot be read."""
    lines = read_lines(path)
    if lines is None:
        return None
    out = ["Cargo.toml"]
    for line in lines:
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
        # Not at the top of the file: the ubuntu-22.04 rust_test job loads this file with Python 3.10,
        # which has no tomllib.
        import tomllib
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


def parse_rustfmt(unit, log, exit_code, secs, tree, base_log="-", base_exit="-", base_tree="-", base_sha="-", fork_diff="-"):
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
        res = result("rustfmt", unit, "runner", status, exit_code, secs, passed, len(failures), failures=failures, note=note)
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
    tree, omp-ast's lib.rs for the root workspace, outside rustfmt.toml's ignore), relative to TREE.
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
    workspaces = rustfmt_workspaces()
    if workspaces is None:
        sys.exit(f"::error::no list of cargo workspaces at {RUSTFMT_WORKSPACES_LIST} for the rustfmt plant")
    for m in workspaces:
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


# How upstream's runner labels each command its --dry-run prints (printCommandHeader: `==> <label>`,
# then `$ <argv>`), and so the directory that command runs in: a coding-agent chunk
# (codingAgentTestCommands), the project tool's test, run from the root (projectToolTestCommand), and a
# package, whose label is its directory (workspaceTestCommand). A command whose label has another form
# is one the drift unit cannot place.
TS_RUNNER_LABELS = (
    (re.compile(r"(packages/coding-agent) \(.*\)"), r"\1"),
    (re.compile(r"\.omp/tests \(project-local TUI debug tool\)"), "."),
    (re.compile(r"([\w.-]+(?:/[\w.-]+)*)"), r"\1"),
)
# The `bun test` flags a dry run's command may pass, by kind: "value" takes one (`--f=v` or `--f v`),
# "optional" one only as `--f=v`, "switch" none (https://bun.com/docs/test,
# https://bun.com/docs/test/parallel); each is one the runner's dry runs or a TypeScript unit passes at
# 85c1c4ce, beside --cwd, which moves a suite. Any other flag reads UNKNOWN.
BUN_TEST_FLAGS = {"--only-failures": "switch", "--isolate": "optional", "--parallel": "optional", "--timeout": "value",
                  "--cwd": "value"}
# The files ts.sh ca and ts.sh sql select between them: each *.test.ts and *.test.tsx file under this directory.
TS_CA_TESTS = "packages/coding-agent/test"
# A word whose value the shell gives only when it runs (a variable, a command, a glob, a home directory).
SHELL_EXPANDS = re.compile(r"[$`*?\[~]")
# The CI surface TS_DRIFT_PIN records: what decides which tests run beside what a pinned mode of the
# runner prints, and that no reader can follow whole, so that someone reads each change and pins it
# again. Every file under TS_WHOLE_DIRS is pinned whole, each package.json by its `scripts` and
# `workspaces`, and each bunfig.toml by its [test] section, so that a dependency bump is no change. From
# upstream's CI entry surface (its workflows and local actions, root scripts/, and the helpers a package
# script names) the unit follows each local import, each path a step, an action or a shell script names,
# and each path a followed TypeScript or JavaScript file's process call runs (its program, a runner's script
# or a module it preloads), and pins what it reaches whole; a helper (TS_HELPER_DIRS) is followed in turn, a
# product file is not. So a suite added through product code (code outside root scripts/ and packages'
# scripts/ and bench/ that a CI helper or a product entrypoint imports) reads PASS until someone pins again;
# upstream's runner dry run stays the precise check for suites. The site reader models shell and TypeScript
# and is not a parser: it does not see what a wrapper function's callers pass it, a process call inside a
# template's ${...}, one made through globalThis or a re-export, or a call's cwd: option. Where a followed
# file runs or imports a path it builds only at run time, a person reads that site once: the pin lists it
# with the files it reaches.
TS_WHOLE_DIRS = (".github", "scripts")
# The fork's own files, pinned whole and never followed, so that what they name (Cargo.lock, say) is no
# part of the pin: its gate tooling under .github, and each file under scripts/ that the fork added (the
# files under scripts/ at 85c1c4ce that upstream's tree at its base eb1436866133 does not have).
TS_OURS_PREFIXES = (".github/sami/", ".github/sami-checks/", ".github/platform-checks/", ".github/workflows/sami-",
                    ".github/workflows/platform-checks", ".github/CODEOWNERS")
TS_OURS_FILES = frozenset((
    "scripts/ci-release-publish.test.ts", "scripts/find-stranded-eval-runners.ts",
    "scripts/gvisor-fifo-rendezvous/make-job.py", "scripts/gvisor-fifo-rendezvous/probe.py",
    "scripts/gvisor-fifo-rendezvous/test_probe.py", "scripts/ruff.ts", "scripts/test-preload.fixture.ts",
    "scripts/test-preload.test.ts", "scripts/test-preload.ts", "scripts/test-preload.worker.ts",
))
# The directories of CI's helpers: root scripts/, and a scripts/ or bench/ directory in a package.
TS_HELPER_DIRS = ("scripts", "bench")
TS_PIN_COMMENT = ("The CI surface that someone read at the commit that holds this file (sc.py ts-drift-pin): a change to "
                  "any file listed here reads UNKNOWN in the ts-native row's drift unit until it is read and pinned again.")
# A word that may be a path: the text between spaces, quotes, `=` and shell operators. It only chooses
# files to pin, so it may take words that are no path.
TS_SCRIPT_WORD = re.compile(r"""[^\s"'`;&|()<>=]+""")
# Where an import's specifier starts, at a quote, in text whose comments and literals ts_blank blanked:
# after `from`, `import`, `import(` or `require(` that is no property of that name.
TS_IMPORT = re.compile(r"""(?<![.\w$])(?:from|import\s*\(|require\s*\(|import)\s*(?=["'`])""")
# A dynamic import or a require whose argument is no literal (ts_blank marks a template that holds ${...}
# with a `T`).
TS_DYNAMIC = re.compile(r"""(?<![.\w$])(?:import|require)\s*\(\s*(?![\s"'`)])""")
TS_EXTENSIONS = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json")
# The calls that start a process, by the module whose import or require gives them (Bun is also a
# global), and what each is given: an argv array or {cmd: argv} (argv), a program and an argument array
# (file), a module node runs and an argument array (module), a command line a shell reads (command), or
# a template Bun's shell reads (template).
TS_PROCESS_CALLS = {
    "bun": {"spawn": "argv", "spawnSync": "argv", "$": "template"},
    "child_process": {"spawn": "file", "spawnSync": "file", "execFile": "file", "execFileSync": "file", "fork": "module",
                      "exec": "command", "execSync": "command"},
}
TS_PROCESS_IMPORT = re.compile(r"""\bimport\s+([\w$\s{},*]+?)\s*from\s*(["'])(?:node:)?(child_process|bun)\2""")
TS_PROCESS_REQUIRE = re.compile(
    r"""\b(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*require\s*\(\s*(["'])(?:node:)?(child_process|bun)\2\s*\)""")
# The words that may stand before a shell command and leave its words as they are.
TS_SHELL_LEADERS = frozenset(("then", "do", "else", "elif", "if", "while", "until", "!", "{", "time", "exec", "nohup", "command"))
# The programs that run the script their first argument names (`bun run` or `bun test`: the next one).
TS_SHELL_RUNNERS = frozenset(("source", ".", "bash", "sh", "zsh", "dash", "bun", "bunx", "node", "deno", "npx", "tsx",
                              "python", "python3"))
# The options that name a module a runner loads before its script (Bun's --preload and -r, and the aliases
# --require and --import that Node takes too), as `--opt value` or `--opt=value`.
TS_PRELOAD_FLAGS = frozenset(("--preload", "-r", "--require", "--import"))
# A shell word that is a variable's value and nothing more: as a command word, a program the shell knows
# only when it runs.
TS_SHELL_VARIABLE = re.compile(r'"?\$(?:\w+|\{[^}]*\}|[@*#?$!])"?')
# A PowerShell call of a program by a value (`& $x`, `. $x`), as a pwsh step runs a path it computes.
TS_PWSH_CALL = re.compile(r"^[ \t]*[&.][ \t]+\S*\$", re.M)


def read_flags(args, kinds, what):
    """The flags at the start of ARGS, read by KINDS (BUN_TEST_FLAGS): ({flag: value or True}, the words after
    them), or (None, why) for a flag it does not read, one that lacks its value, or a value the shell expands."""
    flags, k = {}, 0
    while k < len(args) and args[k].startswith("-"):
        flag, eq, value = args[k].partition("=")
        kind = kinds.get(flag)
        if kind is None:
            return None, f"the {what} flag {flag}, which it does not read"
        if kind == "switch" and eq:
            return None, f"the {what} flag {flag}, which takes no value"
        if kind == "value" and not eq:
            if k + 1 >= len(args):
                return None, f"the {what} flag {flag} has no value"
            value, k = args[k + 1], k + 1
        if SHELL_EXPANDS.search(value):
            return None, f"the {what} flag {flag}'s value {value!r} is a word the shell expands"
        flags[flag] = value if (eq or kind == "value") else True
        k += 1
    return (flags, args[k:]), None


def bun_test_selector(args, cwd):
    """What `bun test ARGS`, run in CWD, runs: (cwd, the paths it names, its filters), relative to the
    tree, as bun reads them: a positional argument that starts with `./` or `/` is a path, any other a
    filter. (None, why) for a flag BUN_TEST_FLAGS does not hold, a word the shell expands, an absolute
    path or one that names no test file, or both paths and filters, whose mix it does not model."""
    paths, filters, positional, rest = [], [], [], list(args)
    while rest:
        read, why = read_flags(rest, BUN_TEST_FLAGS, "`bun test`")
        if why:
            return None, why
        flags, rest = read
        if "--cwd" in flags:
            cwd = os.path.normpath(os.path.join(cwd, flags["--cwd"]))
        positional += rest[:1]
        rest = rest[1:]
    for w in positional:
        if SHELL_EXPANDS.search(w):
            return None, f"`bun test` argument {w!r}, a word the shell expands"
        if w.startswith("/"):
            return None, f"`bun test` path {w!r}, which is absolute"
        if w.startswith("./"):
            if not BUN_TEST_FILE.search(w):
                return None, f"`bun test` path {w!r}, which names no test file"
            paths.append(os.path.normpath(os.path.join(cwd, w)))
        else:
            filters.append(w)
    if paths and filters:
        return None, "`bun test` with both paths and filters, whose mix it does not model"
    return (cwd, tuple(sorted(paths)), tuple(sorted(filters))), None


def ts_runner_output(tree, mode):
    """Upstream's runner's `--dry-run` of MODE in TREE, with TS_RUNNER_ENV: (exit, stdout, stderr), the
    exit None when it could not be started (stderr then says why)."""
    try:
        p = subprocess.run(["bun", TS_RUNNER, mode, "--dry-run"], cwd=tree, capture_output=True, text=True,
                           env=dict(os.environ, **TS_RUNNER_ENV))
    except OSError as e:
        return None, "", str(e)
    return p.returncode, p.stdout, p.stderr


def ts_runner_suites(exit_code, out, err):
    """The suites one dry run of upstream's runner printed: ([(label, suite)], None), each suite as
    bun_test_selector gives it; (None, why) when it did not end 0, printed no command, or printed a line
    that is not a command it can place."""
    if exit_code != 0:
        said = [line.strip() for line in err.splitlines() if line.strip()]
        why = next((line for line in said if "error" in line.lower()), said[-1] if said else "nothing on stderr")
        return None, (f"it could not be started: {why}" if exit_code is None else f"it ended {exit_code}: {why}")[:400]
    suites, label = [], None
    for n, line in enumerate(out.splitlines(), 1):
        if label is None:
            if line.startswith("==> "):
                label = line[len("==> "):]
            elif line.strip():
                return None, f"its line {n} is no command header: {line[:200]!r}"
            continue
        if not line.startswith("$ "):
            return None, f"its line {n} is not the command of {label!r}: {line[:200]!r}"
        cwd = next((os.path.normpath(m.expand(template)) for pattern, template in TS_RUNNER_LABELS
                    for m in [pattern.fullmatch(label)] if m), None)
        if cwd is None or cwd.startswith(".."):
            return None, f"its command {label!r}, a label that names no directory it knows"
        try:
            argv = shlex.split(line[2:])
        except ValueError as e:
            return None, f"its line {n} cannot be split ({e})"
        if argv[:2] != ["bun", "test"]:
            return None, f"its command {label!r} is no `bun test`: {line[2:202]!r}"
        suite, why = bun_test_selector(argv[2:], cwd)
        if why:
            return None, f"its command {label!r}: {why}"
        suites.append((label, suite))
        label = None
    if label is not None:
        return None, f"its last command header {label!r} has no command"
    return (suites, None) if suites else (None, "it printed no command")


def bun_finds(rel, filters):
    """Whether `bun test` with FILTERS finds the file REL, relative to the directory it runs in: a test
    file by name, outside node_modules and hidden directories, whose path holds one of the filters."""
    parts = rel.split("/")
    return (bool(BUN_TEST_FILE.search(parts[-1])) and not any(p.startswith(".") or p == "node_modules" for p in parts[:-1])
            and (not filters or any(f in rel for f in filters)))


def ts_unit_selectors(units):
    """[(unit, its suite as bun_test_selector reads it)] of UNITS (TS_SMALL, TS_NATIVE), or (None, why)
    for one whose arguments it cannot model."""
    out = []
    for unit, d, _, args in units:
        suite, why = bun_test_selector(args, os.path.normpath(d))
        if why:
            return None, f"the unit {unit}: {why}"
        out.append((unit, suite))
    return out, None


def ts_row_runs_file(path, selectors):
    """Whether a row runs the test file PATH (relative to the tree): a file ts.sh ca or ts.sh sql selects
    (TS_CA_TESTS), a path a unit names, or a file a unit's discovery finds in its directory."""
    if path.startswith(TS_CA_TESTS + "/") and path.endswith((".test.ts", ".test.tsx")):
        return True
    for _, (cwd, paths, filters) in selectors:
        if paths:
            if path in paths:
                return True
        elif cwd == "." or path.startswith(cwd + "/"):
            if bun_finds(path if cwd == "." else path[len(cwd) + 1:], filters):
                return True
    return False


def bun_test_files(tree, cwd, listed):
    """The test files `bun test` finds under TREE/CWD, relative to the tree: by name, outside
    node_modules and hidden directories, through links to directories but not round a cycle. LISTED
    keeps each directory's list."""
    if cwd not in listed:
        found, seen = [], set()
        for dp, dirs, files in os.walk(os.path.join(tree, cwd), followlinks=True):
            real = os.path.realpath(dp)
            if real in seen:
                dirs[:] = []
                continue
            seen.add(real)
            dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "node_modules")
            found += [os.path.relpath(os.path.join(dp, f), tree) for f in sorted(files) if BUN_TEST_FILE.search(f)]
        listed[cwd] = found
    return listed[cwd]


def ts_suite_gaps(tree, suite, selectors, listed):
    """What of SUITE (cwd, paths, filters) no row runs: each path no row runs; for a directory or
    filters, nothing when a unit runs the same directory with the same filters or with none, else each
    file bun finds there that no row runs, or the suite itself when bun finds none."""
    cwd, paths, filters = suite
    if paths:
        return [p for p in paths if not ts_row_runs_file(p, selectors)]
    if any(c == cwd and not p and f in ((), filters) for _, (c, p, f) in selectors):
        return []
    files = [p for p in bun_test_files(tree, cwd, listed) if bun_finds(p if cwd == "." else p[len(cwd) + 1:], filters)]
    if not files:
        return [cwd + (f" (filters: {', '.join(filters)})" if filters else "")]
    return [p for p in files if not ts_row_runs_file(p, selectors)]


def ts_suite_name(suite):
    """A suite for the note: its paths, or its directory and its first two filters."""
    cwd, paths, filters = suite
    more = f", and {len(filters) - 2} more" if len(filters) > 2 else ""
    return ", ".join(paths) if paths else cwd + (f" (filters: {', '.join(filters[:2])}{more})" if filters else "")


def read_json(path):
    """The JSON at PATH: (its value, None), or (None, why) when it cannot be read as JSON."""
    try:
        return json.load(open(path, encoding="utf-8")), None
    except OSError as e:
        return None, e.strerror or str(e)
    except ValueError as e:
        return None, str(e)


def sha256_json(value):
    """The sha256 of VALUE as canonical JSON (sorted keys, no spaces), so that order and layout are no change."""
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def ts_workspaces(tree):
    """{name: directory} of the workspace packages that TREE's root package.json `workspaces` names."""
    root, _ = read_json(os.path.join(tree, "package.json"))
    patterns = root.get("workspaces") if isinstance(root, dict) else None
    if isinstance(patterns, dict):
        patterns = patterns.get("packages")
    out = {}
    for pattern in patterns if isinstance(patterns, list) else []:
        for d in sorted(glob.glob(os.path.join(tree, str(pattern)), recursive=True)):
            pj, _ = read_json(os.path.join(d, "package.json"))
            if isinstance(pj, dict) and isinstance(pj.get("name"), str):
                out.setdefault(pj["name"], os.path.relpath(d, tree))
    return out


def ts_export_target(value):
    """The path an `exports` value gives bun: the value itself, or under the first condition bun reads."""
    if isinstance(value, dict):
        for condition in ("bun", "import", "default", "require"):
            if condition in value:
                return ts_export_target(value[condition])
        return None
    return value if isinstance(value, str) else None


def ts_export(tree, d, sub):
    """The path, relative to TREE, that the workspace package in D gives for SUB ("" for the package
    itself): by its package.json `exports` (an exact key, else the pattern with the longest prefix, as
    Node and bun choose), else its `main`, or SUB in D; (None, why) when its exports give none."""
    pj, why = read_json(os.path.join(tree, d, "package.json"))
    if not isinstance(pj, dict):
        return None, f"{d}/package.json cannot be read ({why or 'it is no object'})"
    key, exports = "./" + sub if sub else ".", pj.get("exports")
    if exports is None:
        return os.path.normpath(os.path.join(d, sub or str(pj.get("main") or "index"))), None
    if not (isinstance(exports, dict) and all(k.startswith(".") for k in exports)):
        exports = {".": exports}
    if key in exports:
        target = ts_export_target(exports[key])
    else:
        patterns = [k for k in exports if k.count("*") == 1 and len(key) >= len(k) - 1
                    and key.startswith(k.split("*")[0]) and key.endswith(k.split("*")[1])]
        target = None
        if patterns:
            k = max(patterns, key=lambda k: (len(k.split("*")[0]), len(k)))
            prefix, suffix = k.split("*")
            target = ts_export_target(exports[k])
            target = target.replace("*", key[len(prefix):len(key) - len(suffix)]) if target else None
    if target is None:
        return None, f"{d}/package.json exports no {key} it can read"
    return os.path.normpath(os.path.join(d, target)), None


def ts_resolve(tree, spec, importer, workspaces):
    """The files of TREE that SPEC, imported by IMPORTER, may load, relative to TREE: ([path], None), each
    file bun may choose; ([], None) for a module outside the tree (node:, bun:, or a package that is no
    workspace package); (None, why) when it finds no file of the tree for it."""
    if spec.startswith(("node:", "bun:")) or spec == "bun":
        return [], None
    if spec.startswith("/"):
        return None, f"{importer} imports {spec}, an absolute path"
    if spec.startswith(("./", "../")) or spec in (".", ".."):
        base = os.path.normpath(os.path.join(os.path.dirname(importer), spec))
    else:
        n = 2 if spec.startswith("@") else 1
        name, sub = "/".join(spec.split("/")[:n]), "/".join(spec.split("/")[n:])
        if name not in workspaces:
            return [], None
        base, why = ts_export(tree, workspaces[name], sub)
        if why:
            return None, f"{importer} imports {spec}: {why}"
    stems = [base] + ([base[:-3]] if base.endswith(".js") else [])
    names = [base] + [s + e for s in stems for e in TS_EXTENSIONS] + [os.path.join(base, "index" + e) for e in TS_EXTENSIONS]
    found = [p for p in dict.fromkeys(names) if not p.startswith("..") and os.path.isfile(os.path.join(tree, p))]
    if not found:
        return None, f"{importer} imports {spec}, which is no file of the tree"
    return found, None


def ts_ours(path):
    """Whether PATH is one of the fork's own files (TS_OURS_PREFIXES, TS_OURS_FILES)."""
    return path.startswith(TS_OURS_PREFIXES) or path in TS_OURS_FILES


def ts_helper(path):
    """Whether PATH is a CI helper (in root scripts/, or a package's TS_HELPER_DIRS), which is followed."""
    parts = path.split("/")
    return parts[0] == "scripts" or (parts[0] == "packages" and any(p in TS_HELPER_DIRS for p in parts[2:-1]))


def ts_ci_file(path):
    """Whether PATH is a workflow (a YAML file in .github/workflows) or a local action's action.yml."""
    return (os.path.dirname(path) == ".github/workflows" and path.endswith((".yml", ".yaml"))) \
        or os.path.basename(path) in ("action.yml", "action.yaml")


def ts_quote_end(text, i):
    """The index of the quote that closes the string or template literal whose quote is at I in TypeScript or
    JavaScript TEXT (a template's ${...} may hold quotes of its own), or of the line end where a string stops."""
    c, j, depth, n = text[i], i + 1, 0, len(text)
    while j < n and (text[j] != c or depth) and (c == "`" or text[j] != "\n"):
        if text[j] == "\\":
            j += 1
        elif c == "`" and text.startswith("${", j):
            depth += 1
            j += 1
        elif c == "`" and text[j] == "}" and depth:
            depth -= 1
        j += 1
    return min(j, n - 1)


def ts_blank(text):
    """TypeScript or JavaScript TEXT at the same offsets with each comment, string, template and regular
    expression literal blanked (its newlines kept); a template that holds ${...} starts with `T` in place of
    its first quote, so that what an import or a process call is given shows whether it was a literal."""
    out, i, n, prev = [], 0, len(text), ""

    def blank(s):
        return re.sub(r"[^\n]", " ", s)

    while i < n:
        c = text[i]
        if text.startswith("//", i) or text.startswith("/*", i):
            j = text.find("\n", i) if text[i + 1] == "/" else text.find("*/", i + 2)
            j = n if j < 0 else j + (2 if text[i + 1] == "*" else 0)
            out.append(blank(text[i:j]))
            i = j
            continue
        if c in "\"'`":
            j = ts_quote_end(text, i)
            body = text[i:j + 1]
            out.append(("T" if c == "`" and "${" in body else c) + blank(body[1:-1]) + body[-1:])
            i, prev = j + 1, c
            continue
        if c == "/":
            k = i - 1
            while k >= 0 and text[k] in " \t":
                k -= 1
            w = k
            while w >= 0 and (text[w].isalnum() or text[w] in "_$"):
                w -= 1
            if prev in ("", "\n") or prev in "(,=:[!&|?{};+-*%<>~^" or text[w + 1:k + 1] in ("return", "typeof", "case", "of", "in",
                                                                                         "yield", "await"):
                j, klass = i + 1, False
                while j < n and text[j] != "\n" and (text[j] != "/" or klass):
                    klass = (klass or text[j] == "[") and text[j] != "]"
                    j += 2 if text[j] == "\\" else 1
                if j < n and text[j] == "/":
                    out.append("/" + blank(text[i + 1:j]) + "/")
                    i, prev = j + 1, "/"
                    continue
        out.append(c)
        prev = c if not c.isspace() else (prev if c != "\n" else "\n")
        i += 1
    return "".join(out)


def shell_commands(text):
    """The simple commands of shell TEXT: [(the line it starts on, [(word, whether it expands)])]. A quote
    may span lines; a comment, a here-document's body and a redirection's target are left out; `$(`, a
    backtick, a process substitution, `(`, `)`, `;`, `&`, `|` and a line end end a command, and each
    $(...) inside double quotes is read as commands too; `x=(...)`, `$((...))` and `[[ ... ]]` are one
    word, and `((...))` is no command."""
    out, cmd, word, expands, start, line, i, n, heredocs, target = [], [], "", False, 1, 1, 0, len(text), [], False

    def end_word():
        nonlocal word, expands, target
        if word and target:
            target = False
        elif word:
            cmd.append((start, word, expands))
        word, expands = "", False

    def end_command():
        nonlocal cmd
        end_word()
        if cmd:
            out.append((cmd[0][0], [(w, e) for _, w, e in cmd]))
        cmd = []

    def quoted_end(j):
        """The index of the quote that closes the one at J (a double quote's own $(...), backticks and
        backslashes hold quotes of their own), and the spans of the $(...) inside a double quote."""
        if text[j] == "'":
            k = text.find("'", j + 1)
            return (n - 1 if k < 0 else k), []
        k, subs = j + 1, []
        while k < n and text[k] != '"':
            if text[k] == "\\":
                k += 2
            elif text.startswith("$(", k):
                e = bracket_end(k + 1, "(", ")")
                subs += [] if text.startswith("$((", k) else [(k + 2, e)]
                k = e + 1
            elif text[k] == "`":
                e = text.find("`", k + 1)
                k = n if e < 0 else e + 1
            else:
                k += 1
        return min(k, n - 1), subs

    def bracket_end(j, opener, closer):
        depth = 0
        while j < n:
            if text[j] in "\"'":
                j = quoted_end(j)[0]
            elif text[j] == "\\":
                j += 1
            elif text[j] == opener:
                depth += 1
            elif text[j] == closer:
                depth -= 1
                if not depth:
                    return j
            j += 1
        return n - 1

    while i < n:
        c = text[i]
        if not word:
            start = line
        if c == "\\" and i + 1 < n:
            line += text[i + 1] == "\n"
            word += text[i:i + 2] if text[i + 1] != "\n" else ""
            i += 2
        elif c in "\"'":
            j, subs = quoted_end(i)
            for a, b in subs:
                at = line + text.count("\n", i, a) - 1
                out += [(at + sub_line, words) for sub_line, words in shell_commands(text[a:b])]
            seg = text[i:j + 1]
            word, expands = word + seg, expands or (c == '"' and re.search(r"[$`]", seg) is not None)
            line, i = line + seg.count("\n"), j + 1
        elif c == "$" and text.startswith("$((", i) or c == "$" and text.startswith("${", i):
            j = bracket_end(i + 1, text[i + 1], ")" if text[i + 1] == "(" else "}")
            word, expands, line, i = word + text[i:j + 1], True, line + text.count("\n", i, j + 1), j + 1
        elif c == "$" and text.startswith("$(", i) or c == "`" or c in "<>" and text.startswith("(", i + 1):
            end_command()
            target, i = False, i + (1 if c == "`" else 2)
        elif c == "$":
            word, expands, i = word + c, True, i + 1
        elif c == "#" and not word:
            i = text.find("\n", i) % (n + 1) or n
        elif c in " \t\r":
            end_word()
            i += 1
        elif c == "\n":
            end_command()
            line, i = line + 1, i + 1
            for delimiter, tabs in heredocs:
                while i < n:
                    j = text.find("\n", i) % (n + 1) or n
                    body, i, line = text[i:j], j + 1, line + 1
                    if (body.lstrip("\t") if tabs else body) == delimiter:
                        break
            heredocs = []
        elif c == "[" and not word and re.match(r"\[\[\s", text[i:i + 3]):
            j = text.find("]]", i + 2)
            j = n - 2 if j < 0 else j
            word, line, i = text[i:j + 2], line + text.count("\n", i, j + 2), j + 2
        elif c == "(" and re.fullmatch(r"[A-Za-z_]\w*(\[[^]]*\])?\+?=", word):
            j = bracket_end(i, "(", ")")
            word, line, i = word + text[i:j + 1], line + text.count("\n", i, j + 1), j + 1
        elif c == "(" and text.startswith("((", i) and not word:
            j = bracket_end(i, "(", ")")
            line, i = line + text.count("\n", i, j + 1), j + 1
        elif c in ";&|()":
            end_command()
            i += 1
        elif c in "<>":
            if word.isdigit():
                word = ""
            end_word()
            m = re.match(r"<<(-?)[ \t]*(['\"]?)([^\s'\";&|()<>]+)\2", text[i:i + 200])
            if m and not text.startswith("<<<", i):
                heredocs.append((m[3], m[1] == "-"))
                i += m.end()
            else:
                m = re.match(r"[<>]+&?\d*-?|<<<", text[i:i + 8])
                target = not re.fullmatch(r"[<>]+&\d*-?", m[0])
                i += m.end()
        else:
            word, i = word + c, i + 1
    end_command()
    return out


def shell_run(words):
    """What a command of WORDS ([(word, whether it expands)]) runs: (the index of its command word, past the
    leaders, assignments and timeout's own words before it; that word's basename; the index of the script
    a runner (TS_SHELL_RUNNERS) is given, or None when it is no runner or is given its code inline; the
    indexes of the words that name a module a runner preloads (TS_PRELOAD_FLAGS), its code inline or not),
    or None when the command has no command word."""
    k = 0
    assignment = r"[A-Za-z_]\w*(\[[^]]*\])?\+?=.*"
    while k < len(words) and (words[k][0] in TS_SHELL_LEADERS or re.fullmatch(assignment, words[k][0], re.S)):
        k += 1
        while words[k - 1][0] == "exec" and k < len(words) and words[k][0].startswith("-"):
            k += 2 if words[k][0] == "-a" else 1
    if k < len(words) and words[k][0] == "timeout":
        k += 1
        while k < len(words) and (words[k][0].startswith("-") or re.fullmatch(r"[\d.]+[smhd]?", words[k][0])):
            k += 1
    if k >= len(words):
        return None
    runner = os.path.basename(words[k][0].strip("\"'"))
    preloads, taken = [], set()
    for i in range(k + 1, len(words)) if runner in TS_SHELL_RUNNERS else ():
        word = words[i][0].strip("\"'")
        if word in TS_PRELOAD_FLAGS and i + 1 < len(words):
            preloads.append(i + 1)
            taken.add(i + 1)
        elif "=" in word and word.split("=", 1)[0] in TS_PRELOAD_FLAGS:
            preloads.append(i)
    args = [i for i in range(k + 1, len(words)) if not words[i][0].startswith("-") and i not in taken]
    if runner == "bun" and args and words[args[0]][0] in ("run", "test", "x", "exec"):
        args = args[1:]
    # `-c` and `-e` give a runner its code inline, in the followed file's own text.
    inline = any(w in ("-c", "-e", "--eval", "-p", "--print") for w, _ in words[k + 1:])
    return k, runner, args[0] if runner in TS_SHELL_RUNNERS and args and not inline else None, preloads


def ts_shell_sites(text):
    """[(line, kind)] of each command of shell TEXT that runs a program or a script it knows only when it
    runs: a command word that is a variable (TS_SHELL_VARIABLE), or a runner (TS_SHELL_RUNNERS) whose
    script argument or preloaded module (TS_PRELOAD_FLAGS) expands."""
    sites = []
    for line, words in shell_commands(text):
        run = shell_run(words)
        if run is None:
            continue
        k, runner, script, preloads = run
        if TS_SHELL_VARIABLE.fullmatch(words[k][0]):
            sites.append((line, "a command word given only when it runs"))
        elif script is not None and words[script][1]:
            sites.append((line, f"{runner} of a path given only when it runs"))
        sites += [(line, f"{runner} preload of a path given only when it runs") for p in preloads if words[p][1]]
    return sites


def ts_literal(text, a, b):
    """The value of TEXT[a:b] when it is one string or template literal of TypeScript or JavaScript, with each
    ${...} of a template as the shell word $X, and whether it holds one: (value, whether), or None."""
    if b - a < 2 or text[a] not in "\"'`" or ts_quote_end(text, a) != b - 1:
        return None
    body = text[a + 1:b - 1]
    if text[a] != "`" or "${" not in body:
        return body, False
    out, i = [], 0
    while i < len(body):
        if body.startswith("${", i):
            depth, j = 1, i + 2
            while j < len(body) and depth:
                depth += {"{": 1, "}": -1}.get(body[j], 0)
                j += 1
            out.append("$X")
            i = j
        else:
            step = 2 if body[i] == "\\" else 1
            out.append(body[i:i + step])
            i += step
    return "".join(out), True


def ts_args(bare, at):
    """The spans of the items in the bracket at AT of BARE (ts_blank text): a call's arguments, an array's
    elements, each without its outer spaces: [(start, end)]."""
    spans, depth, start = [], 0, at + 1
    for j in range(at, len(bare)):
        depth += 1 if bare[j] in "([{" else -1 if bare[j] in ")]}" else 0
        if (bare[j] == "," and depth == 1) or not depth:
            seg = bare[start:j]
            if seg.strip():
                spans.append((start + len(seg) - len(seg.lstrip()), start + len(seg.rstrip())))
            start = j + 1
            if not depth:
                break
    return spans


def ts_process_names(text, bare):
    """The names TypeScript or JavaScript TEXT (BARE: ts_blank(TEXT)) starts a process through: ({name: what it
    is given (TS_PROCESS_CALLS)}, {namespace: its module}), from each import or require in its code of a
    module TS_PROCESS_CALLS lists, and the global Bun."""
    names, spaces = {}, {"Bun": "bun"}
    for rx, alias in ((TS_PROCESS_IMPORT, r"\s+as\s+"), (TS_PROCESS_REQUIRE, r"\s*:\s*")):
        for m in rx.finditer(text):
            if bare[m.start()] != text[m.start()]:
                continue
            calls = TS_PROCESS_CALLS[m[3]]
            braces = re.search(r"\{([^}]*)\}", m[1])
            for item in braces[1].split(",") if braces else []:
                parts = re.split(alias, item.strip())
                if parts[0] in calls:
                    names[parts[-1]] = calls[parts[0]]
            for name in re.findall(r"[\w$]+", re.sub(r"\{[^}]*\}|\*\s*as\b", "", m[1])):
                spaces[name] = m[3]
    return names, spaces


def ts_process_sites(text, bare):
    """The process calls of TypeScript or JavaScript TEXT (BARE: ts_blank(TEXT)), each command read as
    shell_run reads one: ([(line, kind)] of each call whose argv or command line is no literal, whose
    command word holds what it knows only when it runs (an expression, a ${...}, a shell variable), or whose
    runner's script or preloaded module does, [each literal word it runs]: a command word, a runner's script,
    a preloaded module)."""
    names, spaces = ts_process_names(text, bare)
    calls = [(m.end(), what) for name, what in names.items()
             for m in re.finditer(rf"(?<![.\w$]){re.escape(name)}\s*", bare)]
    for name, module in spaces.items():
        # A lone `$` first: before a template that holds ${...}, ts_blank's `T` follows it.
        for m in re.finditer(rf"(?<![.\w$]){re.escape(name)}\s*\.\s*(\$|[A-Za-z_][\w$]*)\s*", bare):
            if m[1] in TS_PROCESS_CALLS[module]:
                calls.append((m.end(), TS_PROCESS_CALLS[module][m[1]]))
    sites, runs = [], []

    def line(at):
        return bare.count("\n", 0, at) + 1

    def command(words, lines):
        run = shell_run(words)
        if run is None:
            return
        k, runner, script, preloads = run
        if words[k][1]:
            sites.append((lines[k], "a command word given only when it runs"))
        elif script is not None and words[script][1]:
            sites.append((lines[script], f"{runner} of a path given only when it runs"))
        sites.extend((lines[p], f"{runner} preload of a path given only when it runs") for p in preloads if words[p][1])
        runs.extend(words[i][0] for i in (k, script, *preloads) if i is not None and not words[i][1])

    def shell(body, at):
        for sub_line, words in shell_commands(body):
            command(words, [line(at) + sub_line - 1] * len(words))

    def element(a, b):
        value = ts_literal(text, a, b)
        return (*value, a) if value else ("$X", True, a)

    def array(at):
        return [element(a, b) for a, b in ts_args(bare, at)]

    for at, what in sorted(calls):
        if what == "template":
            value = ts_literal(text, at, ts_quote_end(text, at) + 1) if text[at:at + 1] == "`" else None
            if value:
                shell(value[0], at)
            continue
        args = ts_args(bare, at) if bare[at:at + 1] == "(" else []
        if not args:
            continue
        a, b = args[0]
        words = None
        if what == "argv":
            cmd = re.search(r"(?<![\w$.])cmd\s*:\s*\[", bare[a:b]) if bare[a] == "{" else None
            a = a + cmd.end() - 1 if cmd else a
            words = array(a) if bare[a] == "[" else None
        elif what == "command":
            value = ts_literal(text, a, b)
            if value:
                shell(value[0], a)
                continue
        else:
            more = args[1][0] if len(args) > 1 else None
            rest = [] if more is None or bare[more] == "{" else array(more) if bare[more] == "[" else [("$X", True, more)]
            words = ([("node", False, a)] if what == "module" else []) + [element(a, b)] + rest
        if words is None:
            sites.append((line(a), "a process call of a command given only when it runs"))
        else:
            command([(w, e) for w, e, _ in words], [line(x) for _, _, x in words])
    return sites, runs


def ts_is_shell(path, text):
    """Whether PATH, its text TEXT, is a shell script: by its name, or by a shebang that names a shell."""
    return path.endswith((".sh", ".bash")) or re.match(r"#![^\n]*\b(ba|z|da)?sh\b", text) is not None


def ts_named(tree, text, dirs):
    """The files of TREE that a word of TEXT (TS_SCRIPT_WORD) names, relative to one of DIRS."""
    out = []
    for word in dict.fromkeys(TS_SCRIPT_WORD.findall(text)):
        for d in dirs:
            p = os.path.normpath(os.path.join(d, word))
            parts = p.split("/")
            if not (os.path.isabs(p) or parts[0] == ".." or "node_modules" in parts or ".git" in parts) \
                    and os.path.isfile(os.path.join(tree, p)):
                out.append(p)
    return list(dict.fromkeys(out))


def ts_yaml(tree, path):
    """TREE's YAML file PATH as yq reads it: (its data, None), or (None, why)."""
    try:
        return json.loads(subprocess.run(["yq", "-o=json", ".", os.path.join(tree, path)], capture_output=True, text=True,
                                         check=True).stdout), None
    except subprocess.CalledProcessError as e:
        return None, f"yq could not read it: {first_line(e.stderr) or e}"
    except (OSError, ValueError) as e:
        return None, f"yq could not read it: {e}"


def ts_steps(data):
    """The steps of a workflow or an action (DATA, as yq gives it), in order: {run, shell, wd, uses}, a job
    that calls a workflow as {uses}, and each script a node action runs (pre, main, post) as {script}.
    Their shell and working directory are the step's, else its job's or its workflow's defaults, else
    bash (pwsh on a Windows runner) and the root, as Actions gives them."""
    def run_defaults(body):
        run = (body.get("defaults") or {}).get("run") if isinstance(body.get("defaults"), dict) else None
        return run if isinstance(run, dict) else {}

    def step(s, defaults, shell):
        return {"run": s.get("run"), "uses": s.get("uses"), "shell": str(s.get("shell") or defaults.get("shell") or shell),
                "wd": str(s.get("working-directory") or defaults.get("working-directory") or ".")}

    out = []
    if not isinstance(data, dict):
        return out
    jobs = data.get("jobs") if isinstance(data.get("jobs"), dict) else {}
    for job in jobs.values():
        if isinstance(job, dict):
            out += [{"uses": job["uses"]}] if isinstance(job.get("uses"), str) else []
            defaults = {**run_defaults(data), **run_defaults(job)}
            shell = "pwsh" if "windows" in str(job.get("runs-on", "")).lower() else "bash"
            out += [step(s, defaults, shell) for s in job.get("steps") or [] if isinstance(s, dict)]
    runs = data.get("runs") if isinstance(data.get("runs"), dict) else {}
    out += [step(s, {}, "bash") for s in runs.get("steps") or [] if isinstance(s, dict)]
    out += [{"script": runs[k]} for k in ("pre", "main", "post") if isinstance(runs.get(k), str)]
    return out


def ts_surface(tree, reviewed=()):
    """TREE's CI surface as TS_DRIFT_PIN records it, found by walks that leave node_modules and .git out:
    ({path: (what of it is pinned, its sha256, or None when it cannot be read)}, [why] for each workflow
    or action it cannot read, [site]), relative to TREE. A site (path, line, kind, text, sha256 of the
    text, and reaches and review from the REVIEWED pin entry with its path and text, reaches None when
    there is none) is a place on the followed surface that runs or imports what it knows only when it
    runs, or imports what it cannot find; the files a reviewed one reaches are pinned whole. The tree's
    own copy of the pin is no part of it."""
    entries, why, sites, todo, followed = {}, [], [], [], set()
    workspaces = ts_workspaces(tree)

    def walk(top):
        for dp, dirs, files in os.walk(os.path.join(tree, top)):
            dirs[:] = sorted(x for x in dirs if x not in ("node_modules", ".git"))
            yield from (os.path.relpath(os.path.join(dp, f), tree) for f in sorted(files))

    def whole(path, what, follow):
        if path == TS_DRIFT_PIN_PATH:
            return
        if path not in entries:
            try:
                entries[path] = (what, hashlib.sha256(open(os.path.join(tree, path), "rb").read()).hexdigest())
            except OSError as e:
                entries[path] = (f"{what}, which cannot be read ({e.strerror or e})", None)
        if follow and path not in followed and not ts_ours(path):
            followed.add(path)
            todo.append(path)

    def site(path, lines, line, kind):
        text = lines[line - 1].strip() if 0 < line <= len(lines) else ""
        sites.append({"path": path, "line": line, "kind": kind, "text": text,
                      "sha256": hashlib.sha256(text.encode()).hexdigest()})

    for top in TS_WHOLE_DIRS:
        for path in walk(top):
            whole(path, "whole file", top == "scripts" or ts_ci_file(path))
    packages = {}
    for path in walk("."):
        name = os.path.basename(path)
        if name == "package.json":
            pj, w = read_json(os.path.join(tree, path))
            if isinstance(pj, dict):
                packages[path] = pj
            elif path not in entries:
                entries[path] = (f"cannot be read as JSON ({w or 'it is no object'})", None)
        elif name == "bunfig.toml" and path not in entries:
            import tomllib  # not at the top of the file: see newline_violations
            try:
                section = tomllib.loads(open(os.path.join(tree, path), encoding="utf-8").read()).get("test")
            except (OSError, ValueError) as e:
                entries[path] = (f"cannot be read as TOML ({e})", None)
                continue
            entries[path] = ("[test]" if section is not None else "no [test] section", sha256_json(section))
    for path, pj in packages.items():
        if path not in entries:
            fields = {k: pj[k] for k in ("scripts", "workspaces") if k in pj}
            entries[path] = (", ".join(sorted(fields)) or "no scripts or workspaces", sha256_json(fields))
    for path, pj in packages.items():
        scripts = pj.get("scripts")
        for script in scripts.values() if isinstance(scripts, dict) else []:
            for p in ts_named(tree, script, [os.path.dirname(path)]) if isinstance(script, str) else []:
                whole(p, f"whole file, which {path}'s scripts name", ts_helper(p))
    while todo:
        path = todo.pop(0)
        try:
            text = open(os.path.join(tree, path), encoding="utf-8", errors="replace").read()
        except OSError:
            continue
        lines = text.splitlines()
        if path.endswith(TS_EXTENSIONS[:-1]):
            bare = ts_blank(text)
            for m in TS_DYNAMIC.finditer(bare):
                site(path, lines, bare.count("\n", 0, m.start()) + 1, "a dynamic import or require of a computed path")
            for m in TS_IMPORT.finditer(bare):
                q = m.end()
                end = bare.find(bare[q], q + 1)
                found, _ = ts_resolve(tree, text[q + 1:end] if end > q else "", path, workspaces)
                if found is None:
                    site(path, lines, bare.count("\n", 0, q) + 1, "an import it cannot resolve")
                for p in found or []:
                    if "node_modules" not in p.split("/"):
                        whole(p, f"whole file, which {path} imports", ts_helper(p))
            found, runs = ts_process_sites(text, bare)
            for line, kind in found:
                site(path, lines, line, kind)
            for p in ts_named(tree, "\n".join(runs), [".", os.path.dirname(path)]):
                whole(p, f"whole file, which {path} runs", ts_helper(p))
        elif ts_ci_file(path):
            data, w = ts_yaml(tree, path)
            if w:
                why.append(f"{path}: {w}")
                continue
            at = 0
            for step in ts_steps(data):
                if isinstance(step.get("script"), str):
                    p = os.path.normpath(os.path.join(os.path.dirname(path), step["script"]))
                    if os.path.isfile(os.path.join(tree, p)):
                        whole(p, f"whole file, which {path} runs", True)
                    else:
                        why.append(f"{path} runs {step['script']}, which is no file of the tree")
                uses = step.get("uses")
                if isinstance(uses, str) and uses.startswith("./"):
                    d = os.path.normpath(uses)
                    targets = [d] if ts_ci_file(d) else [os.path.join(d, f) for f in ("action.yml", "action.yaml")]
                    targets = [p for p in targets if os.path.isfile(os.path.join(tree, p))]
                    for p in targets:
                        whole(p, f"whole file, which {path} uses", True)
                    if not targets:
                        why.append(f"{path} uses {uses}, which has no action.yml or workflow in the tree")
                run = step.get("run")
                if not isinstance(run, str):
                    continue
                body = [i for i, l in enumerate(run.splitlines()) if l.strip()]
                head = next((k for k in range(at, len(lines)) if body and run.splitlines()[body[0]].strip() in lines[k]), at)
                at = head + 1
                run = re.sub(r"\$\{\{\s*github\.action_path\s*\}\}|\$\{?GITHUB_ACTION_PATH\}?", os.path.dirname(path), run)
                shown = re.sub(r"\$\{\{[^}]*\}\}", "$EXPR", run)
                found = ts_shell_sites(shown) if step["shell"].split()[0] in ("bash", "sh") else \
                    [(shown.count("\n", 0, m.start()) + 1, "a pwsh call of a path given only when it runs")
                     for m in TS_PWSH_CALL.finditer(shown)]
                if "${{" in step["wd"]:
                    found.append((body[0] + 1 if body else 1, "a working directory given only when it runs"))
                for line, kind in found:
                    site(path, lines, head + line - (body[0] if body else 0), kind)
                for p in ts_named(tree, run, [step["wd"]]):
                    whole(p, f"whole file, which {path} names", ts_helper(p))
        elif ts_is_shell(path, text):
            for line, kind in ts_shell_sites(text):
                site(path, lines, line, kind)
            for p in ts_named(tree, text, [".", os.path.dirname(path)]):
                whole(p, f"whole file, which {path} names", ts_helper(p))
    left = {}
    for e in reviewed:
        if isinstance(e.get("reaches"), list):
            left.setdefault((e["path"], e["sha256"]), []).append(e)
    for s in sorted(sites, key=lambda s: (s["path"], s["line"])):
        match = left.get((s["path"], s["sha256"])) or [None]
        e = match.pop(0)
        s["reaches"], s["review"] = (e["reaches"], e.get("review", "")) if e else (None, "not reviewed")
        for p in s["reaches"] or []:
            whole(p, f"whole file, which the reviewed site {s['path']}:{s['line']} reaches", False)
    return entries, why, sorted(sites, key=lambda s: (s["path"], s["line"]))


def read_pin(path):
    """The pin at PATH: ({"modes": [mode], "files": {path: sha256}, "sites": [entry]}, None), or (None, why)."""
    pin, why = read_json(path)
    name = os.path.basename(path)
    if why:
        return None, f"the pin {name} cannot be read ({why})"
    modes = pin.get("modes") if isinstance(pin, dict) else None
    files = pin.get("files") if isinstance(pin, dict) else None
    sites = pin.get("sites", []) if isinstance(pin, dict) else None
    if not (isinstance(modes, list) and modes and all(isinstance(m, str) for m in modes) and isinstance(files, list)
            and all(isinstance(e, dict) and isinstance(e.get("path"), str) and isinstance(e.get("sha256"), str) for e in files)
            and isinstance(sites, list)
            and all(isinstance(e, dict) and isinstance(e.get("path"), str) and isinstance(e.get("sha256"), str)
                    and (e.get("reaches") is None or isinstance(e.get("reaches"), list)) for e in sites)):
        return None, f"the pin {name} holds no runner modes, files and sites it can read"
    return {"modes": modes, "files": {e["path"]: e["sha256"] for e in files}, "sites": sites}, None


def cmd_ts_drift_pin(tree, modes, path=TS_DRIFT_PIN):
    """Writes the pin at PATH from TREE's CI surface (ts_surface) with MODES, the runner modes the
    workflows run as whoever pins reads them there (no reader can tell them whole), or PATH's own modes
    when none are given; each site keeps the review PATH holds for its file and text. One entry a line,
    sorted by path, so that a re-pin's diff names each change. Stops, writing nothing, when a file of the
    surface cannot be read; stops after writing when a site is not reviewed, for a person to read it and
    fill in what it reaches and why, then pin again."""
    pin, why = read_pin(path)
    if not modes:
        if why:
            sys.exit(f"::error::no runner mode given, and {why}")
        modes = pin["modes"]
    entries, why, sites = ts_surface(tree, pin["sites"] if pin else ())
    why += [f"{p}: {what}" for p, (what, sha) in sorted(entries.items()) if sha is None]
    if why:
        sys.exit("::error::the CI surface cannot be pinned: " + "; ".join(why))

    def block(name, rows, last):
        end = "" if last else ","
        return [f'  "{name}": []{end}'] if not rows else \
            [f'  "{name}": ['] + [f"    {r}," for r in rows[:-1]] + [f"    {rows[-1]}", f"  ]{end}"]

    site_rows = [json.dumps({k: s[k] for k in ("path", "line", "kind", "text", "sha256", "reaches", "review")}, ensure_ascii=False)
                 for s in sites]
    rows = [json.dumps({"path": p, "pinned": what, "sha256": sha}, ensure_ascii=False) for p, (what, sha) in sorted(entries.items())]
    lines = ["{", f'  "comment": {json.dumps(TS_PIN_COMMENT)},', f'  "modes": {json.dumps(list(modes))},']
    lines += block("sites", site_rows, False) + block("files", rows, True) + ["}"]
    open(path, "w", encoding="utf-8").write("\n".join(lines) + "\n")
    print(f"PIN {path}: {len(rows)} files, {len(sites)} sites; modes {', '.join(modes)}")
    unreviewed = [f"{s['path']}:{s['line']}: {s['text']}" for s in sites if s["reaches"] is None]
    if unreviewed:
        sys.exit(f"::error::{len(unreviewed)} sites are not reviewed (fill in their reaches and review in {path}, then pin "
                 "again): " + "; ".join(unreviewed))


def ts_drift(tree, runner=ts_runner_output, pin_path=TS_DRIFT_PIN):
    """The ts-native row's unit TS_DRIFT_UNIT. Each suite that a mode of upstream's runner the pin names
    runs (RUNNER: its dry run in TREE) and no row runs (ts_suite_gaps) is a failure. A file of TREE's CI
    surface (ts_surface) that differs from the pin, is new, is gone or cannot be read, or a site no one
    has reviewed, makes the unit UNKNOWN, named, as does a dry run it cannot read whole, a unit it cannot
    model or a pin it cannot read, unless a suite fails it; PASS names each suite it compared."""
    start = time.monotonic()
    unread, suites = [], []
    selectors, why = ts_unit_selectors(TS_SMALL + TS_NATIVE)
    if why:
        unread.append(f"the TypeScript rows: {why}")
    pin, pin_why = read_pin(pin_path)
    entries, why, sites = ts_surface(tree, pin["sites"] if pin else ())
    unread += why + ([pin_why] if pin_why else [])
    pinned = pin["files"] if pin else {}
    for path in sorted(set(entries) | set(pinned)):
        what, sha = entries.get(path, (None, None))
        if path in entries and sha is None:
            unread.append(f"{path}: {what}")
        elif pin is None:
            continue
        elif path not in entries:
            unread.append(f"{path}, which the pin records, is no longer in the tree's CI surface")
        elif path not in pinned:
            unread.append(f"{path} ({what}) is new since the pin")
        elif sha != pinned[path]:
            unread.append(f"{path} ({what}) differs from the pin")
    unread += [f"{s['path']}:{s['line']}: {s['kind']} that no one has reviewed: {s['text']}"
               for s in sites if pin and s["reaches"] is None]
    for mode in pin["modes"] if pin else []:
        got, why = ts_runner_suites(*runner(tree, mode))
        if why:
            unread.append(f"{TS_RUNNER}'s --dry-run of {mode}: {why}")
        else:
            suites += [(mode, suite) for _, suite in got]
    fails, groups, listed = [], {}, {}
    for mode, suite in suites:
        groups.setdefault(mode, []).append(ts_suite_name(suite))
        for gap in ts_suite_gaps(tree, suite, selectors, listed) if selectors is not None else []:
            f = f"upstream's {TS_RUNNER} {mode} runs {gap}, which no sami-checks row runs"
            if f not in fails:
                fails.append(f)
    status = "FAIL" if fails else "UNKNOWN" if unread else "PASS"
    compared = [f"{TS_RUNNER} {mode} ({len(s)}: {'; '.join(s[:12])}{f', and {len(s) - 12} more' if len(s) > 12 else ''})"
                for mode, s in groups.items()]
    note = "; ".join(([f"not read: {'; '.join(unread)}"] if unread else [])
                     + ([f"each suite of the pinned modes is one a sami-checks row runs, and the {len(entries)} files and "
                         f"{len(sites)} reviewed sites of the CI surface are as pinned"] if status == "PASS" else [])
                     + ["compared " + "; ".join(compared) if compared else "nothing compared"])
    return result("ts-native", TS_DRIFT_UNIT, "runner", status, 0, time.monotonic() - start, int(status == "PASS"), len(fails),
                  failures=fails, note=note)


def plant_ts(row, tree):
    """The ts-small or ts-native row's plant (TS_PLANT_TEST) in each bun unit of the row: at the end of
    the first test file its arguments name, else in a new file in the first directory they name (the
    unit's own when they name none); for ts-native also TS_PLANT_PACKAGE, first in upstream's runner's
    TS_PLANT_LIST. A place that is not there stops the job, so the control cannot pass quietly."""
    for unit, d, _, args in TS_SMALL if row == "ts-small" else TS_NATIVE:
        files = [a for a in args if BUN_TEST_FILE.search(a)]
        if files:
            path = os.path.normpath(os.path.join(d, files[0]))
            p = os.path.join(tree, path)
            if not os.path.isfile(p):
                sys.exit(f"::error::{path}, the test file of the {row} unit {unit}, is not in the tree: no place for its plant")
            body = open(p, encoding="utf-8").read()
            body += ("" if body.endswith("\n") else "\n") + f"\n{TS_PLANT_IMPORT}\n{TS_PLANT_TEST}\n"
        else:
            where = os.path.normpath(os.path.join(d, *[a for a in args if not a.startswith("-")][:1]))
            if not os.path.isdir(os.path.join(tree, where)):
                sys.exit(f"::error::{where}, where the {row} unit {unit} looks for tests, is not in the tree: no place for its plant")
            path = os.path.join(where, f"{TS_PLANT}.test.ts")
            p = os.path.join(tree, path)
            body = f"{TS_PLANT_IMPORT}\n\n{TS_PLANT_TEST}\n"
        open(p, "w", encoding="utf-8").write(body)
        print(f"PLANT {row}: {unit}: {path}:{body.count(chr(10))}: {TS_PLANT_TEST}")
    if row == "ts-native":
        p = os.path.join(tree, TS_RUNNER)
        text = open(p, encoding="utf-8").read() if os.path.isfile(p) else ""
        m = re.search(rf"^[ \t]*const[ \t]+{TS_PLANT_LIST}\b[^=\n]*=[ \t]*\[", text, re.M)
        if m is None:
            sys.exit(f"::error::{TS_RUNNER} has no array {TS_PLANT_LIST} for the ts-native plant")
        line = f'"{TS_PLANT_PACKAGE}",'
        open(p, "w", encoding="utf-8").write(f"{text[:m.end()]}\n\t{line}{text[m.end():]}")
        print(f"PLANT ts-native: {TS_DRIFT_UNIT}: {TS_RUNNER}:{text[:m.end()].count(chr(10)) + 2}: {line}")


def cmd_plant(what, tree):
    """Puts a row's planted fault (PLANTS) in TREE and prints where."""
    if what == "rustfmt":
        return plant_rustfmt(tree)
    if what == "bazel-lock":
        return plant_bazel_lock(tree)
    if what in ("ts-small", "ts-native"):
        return plant_ts(what, tree)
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


def main(argv):
    if not argv:
        sys.exit(__doc__)
    c, a = argv[0], argv[1:]
    # libtest, nextest, gv-control and retried take a trailing `--absent DIR`: the unit's run's directory of absence
    # records (absent_records), which a gVisor row's run names.
    absent_dir = None
    if c in ("libtest", "nextest", "gv-control", "retried") and len(a) >= 2 and a[-2] == "--absent":
        a, absent_dir = a[:-2], a[-1]
    if c == "plan":
        cmd_plan()
    elif c == "shard":
        cmd_shard(*a)
    elif c == "ts-small":
        cmd_ts_units(TS_SMALL)
    elif c == "ts-native":
        cmd_ts_units(TS_NATIVE)
    elif c == "ts-drift":
        tree, = a
        print(json.dumps(ts_drift(tree)))
    elif c == "ts-drift-pin":
        cmd_ts_drift_pin(a[0], a[1:])
    elif c == "libtest":
        print(json.dumps(parse_libtest(*a, absent_dir=absent_dir)))
    elif c == "nextest":
        junit, ex, secs, row, unit, who = a
        print(json.dumps(parse_junit(junit, ex, secs, row, unit, who, (0,), (100,), absent_dir=absent_dir)))
    elif c == "gv-control":
        print(json.dumps(gv_control(*a, absent_dir=absent_dir)))
    elif c == "bun":
        print(json.dumps(parse_bun(*a)))
    elif c == "bun-parts":
        print(json.dumps(parse_bun_parts(a[0], a[1], a[2:])))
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
    elif c == "publish":
        cmd_publish(*a)
    elif c == "withhold":
        cmd_withhold(*a)
    elif c == "verdict-of":
        cmd_verdict_of(*a)
    elif c == "skip-forms":
        print(json.dumps(cmd_skip_forms(*a)))
    elif c == "skip-lines":
        print(json.dumps(cmd_skip_lines(*a)))
    elif c == "flaky-failed":
        for f in flaky_failed(*a):
            print(f)
    elif c == "retried":
        # `--exit N`: the exit of the command that wrote the retry's report, which every script passes.
        if "--exit" not in a[:-1]:
            sys.exit("retried: --exit <the exit of the command that wrote the retry's report> is required")
        i = a.index("--exit")
        print(record_retry(*a[:i], *a[i + 2:], exit_code=a[i + 1], absent_dir=absent_dir))
    elif c == "junit-merge":
        print(f"{junit_merge(a[0], a[1:])} test cases in {a[0]}")
    elif c == "docs":
        print(json.dumps(parse_docs(*a)))
    elif c == "changelog":
        print(json.dumps(parse_changelog(*a)))
    elif c == "rustfmt-workspaces":
        ws = rustfmt_workspaces()
        if ws is None:
            sys.exit(f"::error::no list of cargo workspaces at {RUSTFMT_WORKSPACES_LIST}")
        print("\n".join(ws))
    elif c == "rustfmt":
        print(json.dumps(parse_rustfmt(*a)))
    elif c == "membench-bin":
        exe = bench_executable(a[0])
        if exe is None:
            sys.exit(f"cargo named no executable of the memory bench in {a[0]}")
        print(exe)
    elif c == "membench":
        print(json.dumps(parse_membench(*a)))
    elif c == "plant":
        cmd_plant(*a)
    elif c == "bazel-lock":
        print(json.dumps(parse_bazel_lock(*a)))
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
