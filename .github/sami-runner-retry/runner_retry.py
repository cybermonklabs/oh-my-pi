#!/usr/bin/env python3
"""runner_retry: whether a run of sami checks or Build sami branch lost jobs to GitHub's shortage of hosted
runners and can be rerun without hiding a fault, so that .github/workflows/sami-runner-retry.yml reruns its failed
jobs, once; and the sweep that reports a retried run whose attempt 2 lost runners again.

  runner_retry.py decide     the run of the workflow_run event (GITHUB_EVENT_PATH), whose workflow files at its
                             commit are under RR_TREE: the decision as GITHUB_OUTPUT `decision=rerun|none|unknown`,
                             the step summary, and a warning on UNKNOWN. Exits 0, or 2 on UNKNOWN.
  runner_retry.py sweep      each run the workflow's rerun job asked GitHub to rerun (its POST of the last
                             SWEEP_WINDOW_HOURS) whose attempt 2 lost runners again, that no earlier failed sweep
                             reported (its log's REPORTED lines), and that has not passed since: an error
                             annotation, a step-summary row and a REPORTED line each, written as soon as it is
                             found. Exits 1 when it reported one, else 2 when a read failed or was not made by
                             its deadline (a listing refused or incomplete), else 0 (also for a complete
                             listing of no run: listed: 0).
  runner_retry.py selftest   both, and the rerun job's step, against recorded API answers (fixtures/)

Both only read the API with `gh api` (GH_TOKEN): the rerun itself is the workflow's `rerun` job, which runs
none of this file. decide reads GitHub's records only: the attempt's jobs (conclusions, runners, steps), their
check-run annotations, and the `needs:` of the run's own workflow files at its commit (the called ones, `uses:
./.github/workflows/...`, among them). It reads no artifact, no job log, no script of the run and no job's display
name: each job that ran is the identity it states (IDENTITY_TITLE, the notice the first step of every job of the
sami workflows writes, sami's .github/sami-checks/job-identity.py): its call path, its matrix entry and its
strategy index and total. The jobs API names a job only by its display name, which two jobs can share, which a name
made of an expression alone does not pin down, and which a called job keeps whoever calls it.

What a rerun can hide. GitHub's rerun-failed-jobs runs the failed and cancelled jobs again, and every job that needs
one of them, directly or through other jobs; a matrix job's other runs keep their attempt-1 result (in 49883823365
attempt 2, build head and leg 2 kept their attempt-1 runners). A fault in a job it does not run again is read again
by attempt 2's judges, so it cannot hide. Only a fault in a job it does run again can: a flaky failure that passes
the second time. So the decision is `rerun` only on attempt 1, when at least one job lost its runner, and every job
the rerun runs again is one of the kinds below. Which jobs it runs again: each job that failed or was cancelled, and
each job that ran and needs one that may have. A job that lost its runner states no identity, and nor does one that
ran nothing, so a node (a call path) is accounted for only when every entry of it (its stated total) ran and passed;
while a job that failed or was cancelled states none, every node not accounted for may hold it, and the jobs that
need one are judged. A node did lose a runner (it excuses a judge's or a leg's failure, below) only when some of its
entries ran and passed while the rest stated nothing (GitHub decides `if:` for a whole matrix job, so the rest were
started and never ran), or when GitHub had to start it and it stated nothing: every enclosing call was entered (a job
under it ran, or its call job's `if:` is decided true and, with no status function in it, every node the call needs
passed), and its own `if:` is decided true (gate_value) and, with no status function in it, every node its own `needs:`
names passed (a called job's `if:` does not read its call job's needs: those gate the call).
An `if:` is decided only from what the run recorded: `!cancelled()` and `always()`, the state of a needed job, sami's
plan notice of the jobs it scheduled (SAMI_PLAN_TITLE), the platform plan's notice of its legs (PLAN_LEGS_TITLE), the
run's event, and a called file's input of a literal value in its call job's `with:`; strings compare, and contains()
matches, ignoring case, as GitHub's do. Any other term leaves it undecided, and an undecided node is never a loss. A
node that ran nothing because its `if:` was false, or because a job it needs did not pass, is never one. What stays
out: a lost job under an `if:` the recorded plans cannot decide (rust tests macOS: `needs.build.outputs.listings`; set,
builtins, workspace and gVisor: `needs.build.outputs.archive`; any job of a run with no plan notice) reads as a skipped
one, so a judge that needs only it is not excused. Every lost node takes failed jobs that state no identity: the
missing entries of a partially observed matrix job, and at least one for a node no entry of which ran; more than there
are such jobs is UNKNOWN, so an error in this model of which jobs GitHub started reads UNKNOWN, not rerun.
- `acquisition`: it lost its runner. It ended failed or cancelled without having run, and one of its check-run
  annotations says GitHub's "not acquired by Runner of type hosted" (ACQUISITION). The runner fields alone cannot
  tell a loss from a person's cancel: 49805025439's build head has the same fields and "The run was canceled by
  @sjawhar-agent[bot]", and reads `cancelled`.
- a job that ran nothing: it has no runner (runner_id, runner_name) and no step with a conclusion (ran). A job
  skipped for want of a lost one is this.
- `passed`: it ran and has no fault to hide. That is its conclusion, success, for a job whose conclusion is its
  verdict: one that fails as a job on a fault of its own (BY_CONCLUSION). A job of ROWS_OF writes its results for the
  summary and passes as a job whatever its tests did, and so does a platform test leg (leg.sh exits 0 once nextest
  ran): such a job passed only when the summary's own verdict (VERDICT_TITLE, the notice that carries its
  verdict.json's rows, taken as the summary wrote them) reads PASS for each row of its own work the summary ran; any
  other verdict makes it `failed`, and a verdict that cannot be read, or lacks one of its rows, `unknown`. A platform
  test leg is read by its platform's row only when its call's plan lists it among the legs the report reads
  (PLAN_LEGS_TITLE); a leg the plan does not list, or a plan with no such notice, is `unknown`.
- Every job of every workflow file the run uses (sami-checks.yml or sami-build.yml, and every file they call, at any
  depth) is named by its call path in exactly one of ROWS_OF (by matrix entry for a matrix job), BY_CONCLUSION, LEGS,
  CANNOT_RUN and NO_IDENTITY; a job that calls a workflow is only a call, and no job inherits another call's or
  another entry's rows. Any job that ran (whatever its conclusion, and whether or not it runs again) and states no
  identity, or states one its run's workflow files do not have, makes the run `unknown`: the accounting needs every job
  that ran placed. So once this file lands, a run of a commit without sami's job-identity step reads `unknown` on any
  loss. A job that runs again, ran and passed is `unknown` when it is on no judging list (ROWS_OF, BY_CONCLUSION,
  LEGS) or is a matrix entry ROWS_OF does not name, naming it. On sami checks, whenever a job that runs again ran and
  passed, every row of the summary's
  verdict must be a row of a listed job's own work or a platform row (LEGS); a row on no list makes each such job
  `unknown`, naming the row. These files live on the sami branch and these lists on main, so a job, an entry or a row
  added there is judged by nothing until it is listed here.
- `consequence`: it failed only because it could not read a lost job's output, by that job's own contract, and
  needs a node that did lose a runner (above); a node that ran nothing or was skipped excuses no failure. A judge (JUDGES)
  that failed in its judging step alone, with its exit for a missing input as its
  one error annotation: the summary's exit 2 (sc.py summary found no fault, but a row could not be read; it exits 1
  on a fault, and every degraded path of its step writes an ::error of its own), and the platform report's exit 1
  only beside a summary that is a consequence (pc.py report exits 1 on a missing leg and on a real failure alike;
  the summary reads its verdicts and exits 1 on a FAIL among them). A judge has no fault of its own, and it judges
  again. A platform test leg that failed in its step Tests (LEG_STEP) alone with leg.sh's error "no archive of
  <tree>: its build failed or did not run" (NO_ARCHIVE) as an annotation: it stopped before it ran a test. A job of
  these whose steps hold no step of that name was renamed: `unknown`, so the decider is brought up to date.
A job the rerun runs again that ran and failed, or was cancelled for a reason other than a lost runner, is `failed`
or `cancelled`, and the run is not rerun.

On sami checks, a summary that did not run (no job of the attempt that ran states it is SUMMARY_JOB: it lost its
runner, was skipped, was cancelled before it had a runner, or the run's sami-checks.yml has no job `summary`) while
another job of the attempt ran judged nothing, and the decision is `unknown`: "the summary did not run, so the run's
faults cannot be read" (SUMMARY_NOT_RUN). The summary is the check; a person reads such a run and reruns it by hand.
Where no job ran at all (the plan lost its runner, and every other job was skipped) there is nothing to read, and the
rules above apply.

A later attempt is never rerun and decide reads nothing for it; the sweep reports attempt 2 of a retried run that
lost runners again. A read that fails (an HTTP error, a rate limit, an answer of the wrong shape, a workflow file yq
cannot read, an identity notice that is missing, doubled or does not parse) is `unknown` and nothing is rerun.

What decide depends on, and reads `none` or `unknown` when it changes: the identity notice; the job ids `summary`,
`report` and `legs` and the call paths ROWS_OF, BY_CONCLUSION and LEGS name; the step names `Summary`, `Verdicts` and
`Tests`; the Summary step's exit contract and its verdict notice; leg.sh's no-archive line; the matrix entries' names.
The lists together must name every job of both watched workflows at every depth, and their rows every row the summary
writes (the selftest checks both ways against the recorded workflow files, sc.py row_work's output and verdicts).

The verdict notice is verdict.json, from which decide reads `rows` and ignores the rest. The runner cuts an
annotation message at 4,096 characters and keeps 10 notices of a step (actions/runner
src/Runner.Worker/ExecutionContext.cs:143, 145, 810-812 and 846 at 55f52e57). The summary of run 50195605049 (job
154810548102) wrote 2,836 characters, 1,260 under the cut, and its first_seen lists grow with failures; its rows take
653. A cut notice does not parse and reads `unknown`, never a rerun. The bound belongs to sami-checks.yml's Summary
step on the sami branch: the member fix/sami-checks-verdict-notice (679eaa0d) writes a notice of the verdict's
commit, verdict, subset and rows alone, which decide reads unchanged.

The sweep tracks by run id. The workflow's run name says which run and attempt each of its runs was for
(RETRY_TITLE, the `run-name:` of sami-runner-retry.yml). For a run for attempt 1 of a run that did not
pass, the sweep reads its rerun job in every attempt of it (a person may rerun a retry run): after its POST
that job writes the notice REQUESTED naming the run (the receipt), and when it posted nothing (the run had
moved on, or its read before the POST failed) it writes NOT_RERUN instead. A rerun job that ran and wrote
neither is UNKNOWN; it does not undo a receipt another attempt confirmed. For each receipt, the sweep reads
attempt 2 of that run (actions/runs/{id}/attempts/2) and that attempt's jobs, whatever later attempts did.
It reports each loss once by what earlier sweeps recorded, not by when they ran: a run whose REPORTED line
is in the log of an earlier sweep job that failed (GitHub notified it), in any attempt of a sweep run whatever
its latest conclusion, is not reported again. A sweep job that was cancelled or timed out (a job past its
timeout-minutes ends cancelled), or that failed before it found a loss, recorded nothing, so the loss is
reported; a log it cannot read is UNKNOWN, and its losses are reported again (twice rather than never).
Every request of a sweep shares one deadline, SWEEP_READ_SECONDS after its job's first step starts (that step
records the time, before the checkout and Python's start, which come out of the deadline), and gets the time
left as its timeout, so the sweep's reads end by then. The clock starts at the job's first step, not at the
runner's initialization: the time GitHub takes to set up the job before that step is not counted, and comes
out of the SWEEP_RESERVE_SECONDS the job keeps of its timeout-minutes, beside the time to write its reports. No
run has measured that setup time. A loss found by then is reported (twice rather than never), and what it did
not read is UNKNOWN. A listing GitHub answers in full with no run is a true zero.
"""
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures")
REPO = "cybermonklabs/oh-my-pi"
# The words of GitHub's check-run annotation on a job no hosted runner took (failure level), beside its
# notice "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times."
ACQUISITION = "not acquired by Runner of type hosted"
FAILED = ("failure", "cancelled", "timed_out", "startup_failure")
PASSED = ("success", "skipped", "neutral")
PER_PAGE = 100
MAX_PAGES = 20
# How deep `uses: ./.github/workflows/...` calls nest before the reader gives up (GitHub allows 10 levels).
MAX_DEPTH = 10
SAMI_CHECKS = ".github/workflows/sami-checks.yml"
# A job's identity: the one notice titled IDENTITY_TITLE that its first step writes (sami's
# .github/sami-checks/job-identity.py), whose message is {"job": <call path>, "matrix": <toJSON(matrix)>, "index":
# <strategy.job-index>, "total": <strategy.job-total>}. The call path is each caller job's file:job from the run's
# workflow down, joined by ">", then the job's own file:job; a file is named by its name (every reusable workflow is in
# .github/workflows). The jobs API names a job only by its display name, which two jobs may share, which a name made of
# an expression does not pin down, and which a called job keeps whoever calls it, so decide reads no display name: a job
# is the identity it states. A job that ran and states none, or states a path its run's workflow files do not have, is
# UNKNOWN.
IDENTITY_TITLE = "sami job identity"
S, P, PP = "sami-checks.yml", "platform-checks.yml", "platform-checks-platform.yml"
RT, GV, B = "sami-rust-test.yml", "sami-checks-gvisor.yml", "sami-build.yml"
# The workflows whose runs decide reads. sami-runner-retry.yml's workflow_run trigger names them by name ("sami checks",
# "Build sami branch"), which another file can share; decide reads a run only when its file is one of these, so its
# jobs' call paths are rooted at the file the lists name (a standalone platform-checks.yml dispatch states
# platform-checks.yml:<job>, and is no run of these).
WATCHED = (SAMI_CHECKS, f".github/workflows/{B}")
# The judges (by call path), from the workflow files at 9ae88b95: jobs that run no tests and only read the results of
# the jobs they need. Each with its judging step and the exit that step ends with when a result it reads is missing,
# which GitHub writes as the job's one error annotation "Process completed with exit code N.": sc.py summary exits 2
# when a row could not be read and it found no fault (sami-checks.yml's Summary step: 2 "is never the code of a fault");
# pc.py report exits 1 whenever the run did not pass, so the report counts only beside a summary that does (the module's
# docstring).
SUMMARY_JOB = f"{S}:summary"
REPORT = f"{S}:platforms>{P}:report"
JUDGES = {SUMMARY_JOB: ("Summary", 2), REPORT: ("Verdicts", 1)}
SUMMARY_NOT_RUN = "the summary did not run, so the run's faults cannot be read"
# The platform test legs (platform-checks-platform.yml's legs under each platform's call, at 9ae88b95), with the row of
# the summary that reads each: its platform's, which reads the platform report's verdict for the head tree and the
# runner's user only (sc.py platform_results), so a leg of another tree or user (its matrix's tree and who) is in no row
# (LEG_ROW). LEG_STEP runs leg.sh, which writes NO_ARCHIVE (`fail`, as an ::error:: annotation) when the archive of its
# tree is missing, before it runs a test: "no archive of $PC_TREE: its build failed or did not run".
PLATFORMS = ("macos", "windows", "ubuntu")
# sc.py at 9ae88b95 has a row for macos and windows only (its PLATFORMS), so an ubuntu leg is read by no row.
LEGS = {f"{S}:platforms>{P}:{p}>{PP}:legs": (p if p != "ubuntu" else None) for p in PLATFORMS}
LEG_ROW = ("head", "user")
# The jobs sami-checks.yml's plan scheduled: sami's plan job writes, after its Plan step, the notice SAMI_PLAN_TITLE, one
# compact JSON object of its outputs jobs (a list of job ids), seed and seed_control, which the `if:` of most of its jobs
# reads (contains(fromJSON(needs.plan.outputs.jobs), '<job>'), needs.plan.outputs.seed == 'build').
SAMI_PLAN_TITLE = "sami plan jobs"
# The legs the platform report reads: sami's platform-checks.yml plan job writes them, after its Inputs step, as the
# notice PLAN_LEGS_TITLE, one compact JSON list of [platform, tree, who, first leg, last leg], one item for each run of
# consecutive leg numbers of a platform, tree and runner user in needs.plan.outputs.legs (the list pc.py report opens;
# at most 200 legs, so a list of each leg could pass the runner's 4,096-character cut). A leg a row would read passes
# only when the plan of its own call lists it.
PLAN_LEGS_TITLE = "platform plan legs"
LEG_STEP = "Tests"
NO_ARCHIVE = re.compile(r"no archive of [^\s:]+: its build failed or did not run")
# The summary's verdict as it wrote it: sami-checks.yml's Summary step writes verdict.json as the job's notice
# (`::notice title=sami-checks verdict::...`), whose `rows` give each row's verdict, or NOT RUN.
VERDICT_TITLE = "sami-checks verdict"
# The jobs whose conclusion is not their verdict, by call path, at 9ae88b95 (and a333e181 for subagent-memory): each
# writes its results for the summary and passes as a job whatever its tests found (changelog.sh exits 0 beside a FAIL
# result, a Rust job passes beside a step's finding), with the summary's rows its own work writes, as sc.py row_work
# gives them: for a job with no matrix, a tuple; for a matrix job, {its matrix entry's name (matrix.name, which sc.py's
# plan gives every entry): rows}. An entry no key names is UNKNOWN. A row may belong to several jobs (skipforms reads
# every test job's output; rust_test folds the seeded and cold Rust jobs, the drift job and the comparison).
SET_ROWS = ("lib4", "set-root", "set-runner", "skipforms")
GV_SET_ROWS = ("gv-lib4-root", "gv-lib4-uid1000", "gv-orphan-root", "gv-orphan-uid1000", "gv-set-root", "gv-set-uid1000",
               "skipforms")
GV_BUILTINS_ROWS = ("gv-builtins-root", "gv-builtins-uid1000", "skipforms")
ROWS_OF = {
    f"{S}:set": {f"set-{w}-{n}": SET_ROWS for w in ("root", "runner") for n in range(1, 5)},
    f"{S}:builtins": {f"builtins-{w}": ("builtins", "skipforms") for w in ("root", "runner")},
    f"{S}:workspace": {f"workspace-{w}-{n}": ("skipforms", "workspace") for w in ("root", "runner") for n in (1, 2)},
    f"{S}:ts-ca": {f"ts-ca-{n}": ("skipforms", "ts-ca") for n in range(1, 11)},
    f"{S}:gvisor>{GV}:gvisor": {**{f"gv-set-{w}-{n}": GV_SET_ROWS for w in ("root", "uid1000") for n in range(1, 5)},
                                **{f"gv-builtins-{w}": GV_BUILTINS_ROWS for w in ("root", "uid1000")}},
    f"{S}:ts-small": ("skipforms", "ts-small"),
    f"{S}:skip-forms": ("skipforms",),
    **{f"{S}:{j}": (j,) for j in ("checkts", "clippy", "docs", "changelog", "rustfmt", "membench", "builtins-lint",
                                  "bazel-lock", "subagent-memory")},
    **{f"{S}:{j}": ("rust_test",) for j in ("rust-test-drift", "rust-test-compare")},
    **{f"{S}:{c}>{RT}:rust_test": ("rust_test",) for c in ("rust-test", "rust-test-cold")},
    f"{S}:rust-test-macos>{RT}:rust_test_macos": ("rust_test_macos",),
}
# The jobs whose conclusion is their verdict, by call path, at 9ae88b95. In sami-checks.yml: the builds and seeds fail
# as a job when they do not build, and the summary is a judge. In the platforms call: platform-checks.yml's plan (its
# classifier selftests fail the job), controls (real nextest controls, which fail the job), report (a judge: pc.py's exit
# fails its Verdicts step) and cache prune (it tests nothing), and each platform's build (fails when the tree does not
# build). In sami-build.yml (Build sami branch): bazel_lock (needs no job, so it runs again only when it ended failed
# itself), bazel_lock_commit (tests nothing), carry, version, release_binary (builds and smoke-tests; fails as a job),
# release_cache_prune (tests nothing) and publish (checks the attestations); attest states no identity (its file says
# why), so it reads UNKNOWN whenever it would count.
BY_CONCLUSION = frozenset({
    *(f"{S}:{j}" for j in ("plan", "tools", "build", "natives", "seed-linux", "seed-macos", "summary")),
    *(f"{S}:platforms>{P}:{j}" for j in ("plan", "controls", "report", "cache-prune")),
    *(f"{S}:platforms>{P}:{p}>{PP}:build" for p in PLATFORMS),
    *(f"{B}:{j}" for j in ("bazel_lock", "bazel_lock_commit", "carry", "version", "release_binary", "release_cache_prune",
                           "publish")),
})
# The call paths whose job its own `if:` keeps from running under that call: each sami-rust-test.yml call runs the job
# its input `job` names (rust_test for linux, rust_test_macos for macos). Such a job that ran and passed is UNKNOWN.
CANNOT_RUN = frozenset({*(f"{S}:{c}>{RT}:rust_test_macos" for c in ("rust-test", "rust-test-cold")),
                        f"{S}:rust-test-macos>{RT}:rust_test"})
# sami-build.yml's attest: no step of its can state its identity (sami's job-identity.py, NO_STEP).
NO_IDENTITY = frozenset({f"{B}:attest"})
LISTED_ROWS = frozenset(r for v in ROWS_OF.values() for rows in (v.values() if isinstance(v, dict) else (v,))
                        for r in rows) | frozenset(v for v in LEGS.values() if v)
UNLISTED = object()
# The sweep. RETRY is this workflow's file, whose `run-name:` RETRY_TITLE reads; RERUN_JOB its rerun job's
# name; REQUESTED the notice that job writes once its POST succeeded (the receipt), and NOT_RERUN the warning
# it writes when it posted nothing (the run had moved on, or the read before the POST failed). SWEEP_JOB is
# the sweep's job, which writes REPORTED_LINE in its log for each run it reports; a later sweep reads it there
# (REPORTED) to report each run once.
# SWEEP_WINDOW_HOURS: the sweep tracks each receipt whose POST (its rerun job's end) is that recent. The
# longest `needs:` chain of the watched workflows at 9ae88b95, by timeout-minutes (360, GitHub's cap for a
# hosted job, where a job sets none), is 1,440 minutes (sami-build.yml: carry, version, release_binary,
# attest), and GitHub gave up on a runner-less job after 15 to 23 minutes on 2026-12-16; so an attempt 2
# ends within about 26 hours of the POST plus the time its jobs wait for a runner, and 48 hours leaves the
# rest for that wait and for late or dropped hourly sweeps. An attempt 2 still not completed when its POST is
# within SWEEP_EDGE_HOURS of leaving the window is UNKNOWN, never dropped in silence. The listing selects by a
# retry run's creation, so it reaches LISTING_SLACK_HOURS further back, beyond the decide and rerun jobs'
# timeouts (15 minutes) and their wait for a runner; a receipt from a person's later rerun of a retry run
# created before that is not seen. A sweep that reported a run did so after that run's POST, so the earlier
# sweeps it reads are those created since the same point.
RETRY = "sami-runner-retry.yml"
RETRY_TITLE = re.compile(r"runner retry of run (?P<run>\d+) attempt (?P<attempt>\d+) \((?P<conclusion>[a-z_]+)\)")
RERUN_JOB = "rerun the jobs that lost their runner"
REQUESTED = re.compile(r"rerun-failed-jobs requested for run (\d+) attempt 1")
NOT_RERUN = re.compile(r"run (\d+) is at attempt and status '[^']*', not '1 completed': not rerun")
SWEEP_JOB = "report retries that lost runners again"
SWEEP_EVENTS = ("schedule", "workflow_dispatch")
REPORTED_LINE = "runner retry reported run {run} attempt 2"
# A whole line of a job's log as GitHub serves it: a timestamp, a space, then what the step printed, once the
# terminal escape sequences (ESCAPE) GitHub writes into some lines are read away.
REPORTED = re.compile(r"^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?runner retry reported run (\d+) attempt 2\r?$", re.M)
ESCAPE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")
SWEEP_WINDOW_HOURS = 48
SWEEP_EDGE_HOURS = 2
LISTING_SLACK_HOURS = 1
# GH_SECONDS: the most one `gh api` request may take (gh_get and gh_text stop gh then). The sweep job's
# timeout is 10 minutes. Every request of a sweep shares one deadline, SWEEP_READ_SECONDS after the job's first
# step started (job_started: that step records the time, before the checkout and Python's start, which come out
# of the deadline), and is given the time left as its timeout; with less than SWEEP_LAST_REQUEST_SECONDS left it
# makes none. So its reads end by then. The clock starts at the job's first step, not at the runner's
# initialization: SWEEP_RESERVE_SECONDS is what the job keeps for GitHub's setup of the job before that step
# (not counted by the clock, and not measured) and for writing what it found; a loss found by the deadline is
# reported (twice rather than never).
GH_SECONDS = 120
SWEEP_READ_SECONDS = 480
SWEEP_RESERVE_SECONDS = 120
SWEEP_LAST_REQUEST_SECONDS = 5


class ApiError(Exception):
    """A GitHub read that gave no data: never read as an empty answer."""


class GraphError(Exception):
    """The run's workflow files could not be read into its jobs' `needs:`."""


def parse_response(text, returncode, ok=200):
    """The data of one `gh api -i` answer (status line, headers, a blank line, the body). Anything but an
    `ok` status (200 for a read) with a JSON body and exit 0 raises ApiError naming the status and GitHub's
    message: a 403 {"message": "API rate limit exceeded ..."} is an error, never an empty list."""
    m = re.match(r"HTTP/[\d.]+ (\d{3})[^\n]*\n(.*?)\r?\n\r?\n(.*)\Z", text or "", re.S)
    if not m:
        raise ApiError(f"no HTTP answer (gh exit {returncode})")
    status, body = int(m.group(1)), m.group(3)
    try:
        data = json.loads(body)
    except ValueError:
        data = None
    if status != ok:
        said = data.get("message") if isinstance(data, dict) else body.strip()[:200]
        raise ApiError(f"HTTP {status}: {said or 'no message'}")
    if returncode != 0:
        raise ApiError(f"HTTP {status} but gh exited {returncode}")
    if data is None:
        raise ApiError(f"HTTP {status} with a body that is not JSON")
    return data


def gh_get(path, timeout=GH_SECONDS):
    """GET path through `gh api -i` (GH_TOKEN), its data or ApiError; gh is stopped after `timeout` seconds."""
    try:
        p = subprocess.run(["gh", "api", "-i", "-X", "GET", path], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ApiError(f"gh api {path} did not run ({e})") from e
    try:
        return parse_response(p.stdout, p.returncode)
    except ApiError as e:
        raise ApiError(f"{path}: {e}{'; ' + p.stderr.strip()[:200] if p.stderr.strip() else ''}") from None


def gh_text(path, timeout=GH_SECONDS):
    """The text of a job's log (GET repos/.../actions/jobs/{id}/logs, which GitHub answers with a redirect
    that gh follows), or ApiError; gh is stopped after `timeout` seconds. gh exits non-zero on an HTTP error;
    an empty log is no log (a job's log always holds its setup lines), never one that names nothing. A job's
    log holds terminal escape sequences (GitHub colours a step's script), which GitHub CLI 2.106 refuses to
    print without --allow-escape-sequences ("the response contains terminal escape sequences"); readers strip
    them (ESCAPE)."""
    try:
        p = subprocess.run(["gh", "api", "--allow-escape-sequences", "-X", "GET", path], capture_output=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise ApiError(f"gh api {path} did not run ({e})") from e
    if p.returncode != 0 or not p.stdout.strip():
        said = p.stderr.decode("utf-8", "replace").strip()[:200] or "an empty answer"
        raise ApiError(f"{path}: no log (gh exit {p.returncode}): {said}")
    return p.stdout.decode("utf-8", "replace")


def read_jobs(api, repo, run_id, attempt):
    """Every job of the run attempt, or ApiError: each page must be a jobs answer, and together they must
    hold total_count jobs."""
    jobs, total = [], None
    for page in range(1, MAX_PAGES + 1):
        d = api(f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page={PER_PAGE}&page={page}")
        if not (isinstance(d, dict) and isinstance(d.get("jobs"), list) and isinstance(d.get("total_count"), int)):
            raise ApiError(f"the jobs of run {run_id} attempt {attempt}, page {page}, are not a jobs answer")
        total = d["total_count"]
        jobs += d["jobs"]
        if len(jobs) >= total or not d["jobs"]:
            break
    if len(jobs) != total:
        raise ApiError(f"run {run_id} attempt {attempt}: {len(jobs)} jobs read of the {total} GitHub counts")
    return jobs


def read_annotations(api, repo, job_id):
    d = api(f"repos/{repo}/check-runs/{job_id}/annotations?per_page={PER_PAGE}")
    if not isinstance(d, list):
        raise ApiError(f"the annotations of check run {job_id} are not a list")
    if len(d) >= PER_PAGE:
        raise ApiError(f"check run {job_id} has {len(d)} annotations or more, not all read")
    return d


def workflow_jobs(tree, path):
    """{job id: body} of the workflow file `path` under `tree`, read with yq (mikefarah's yq v4, on the
    ubuntu-24.04 runner image, as sc.py reads sami-checks.yml)."""
    f = os.path.join(tree, path)
    try:
        out = subprocess.run(["yq", "-o=json", ".jobs", f], capture_output=True, text=True, check=True).stdout
        jobs = json.loads(out)
    except (OSError, subprocess.CalledProcessError, ValueError) as e:
        raise GraphError(f"the jobs of {path} could not be read with yq: {e}") from e
    if not isinstance(jobs, dict) or not jobs:
        raise GraphError(f"{path} has no jobs to read")
    return jobs


def build_graph(tree, path):
    """(nodes, deps, gates, calls) of the workflow file `path` under `tree` and the files it calls: nodes is the set of
    the call paths of its jobs that run steps (a job that calls a workflow is only a call, not a node); deps maps each
    node to the nodes it needs directly (a job that needs a call needs each of the called workflow's jobs, and each of
    those needs what the call needs), which choose the jobs a rerun runs again; gates maps each node to its job's `if:`
    (None for none), the call prefix ("path>") of each enclosing call job, and the nodes its own `needs:` names in its
    own file, which GitHub's implicit success() of that `if:` reads (a called job does not inherit its call job's needs
    there: those gate the call job); calls maps each call prefix to that call job's `if:`, the nodes it needs, and its
    `with:` inputs."""
    nodes, deps, gates, calls_of = set(), {}, {}, {}

    def expand(path, key, depth, calls):
        if depth > MAX_DEPTH:
            raise GraphError(f"{path}: workflow calls nest deeper than {MAX_DEPTH}")
        jobs = workflow_jobs(tree, path)
        leaves = {}
        for jid, body in jobs.items():
            if not isinstance(body, dict):
                raise GraphError(f"{path}: job {jid} is not a mapping")
            node = f"{key}{os.path.basename(path)}:{jid}"
            uses = body.get("uses")
            if uses is None:
                nodes.add(node)
                deps[node] = set()
                gates[node] = (body.get("if"), calls, set())
                leaves[jid] = {node}
                continue
            if not (isinstance(uses, str) and uses.startswith("./.github/workflows/")):
                raise GraphError(f"{path}: job {jid} calls {uses!r}, which is not a workflow of this repository")
            calls_of[node + ">"] = [body.get("if"), set(), body.get("with") if isinstance(body.get("with"), dict) else {}]
            leaves[jid] = expand(uses[2:].split("@", 1)[0], node + ">", depth + 1, calls + (node + ">",))
        for jid, body in jobs.items():
            needs = body.get("needs") or []
            for k in [needs] if isinstance(needs, str) else needs:
                if k not in leaves:
                    raise GraphError(f"{path}: job {jid} needs {k!r}, which the file does not have")
                for leaf in leaves[jid]:
                    deps[leaf] |= leaves[k]
                if body.get("uses") is None:
                    gates[f"{key}{os.path.basename(path)}:{jid}"][2].update(leaves[k])
                else:
                    calls_of[f"{key}{os.path.basename(path)}:{jid}>"][1] |= leaves[k]
        return set().union(*leaves.values()) if leaves else set()

    expand(path.split("@", 1)[0], "", 0, ())
    return nodes, deps, gates, {c: (v[0], v[1], v[2]) for c, v in calls_of.items()}


def upstream(graph, node):
    """Every node `node` needs, directly or through other nodes."""
    seen, todo = set(), list(graph[1].get(node, ()))
    while todo:
        n = todo.pop()
        if n not in seen:
            seen.add(n)
            todo += graph[1].get(n, ())
    return seen


def messages(notes):
    return [str(a.get("message", "")) for a in notes if isinstance(a, dict)]


def identity_of(notes):
    """(identity, None) of a job's check-run annotations `notes`, or (None, why): its one IDENTITY_TITLE notice, read as
    {"job": path, "matrix": object or null, "index": int, "total": int}."""
    said = [a.get("message") for a in notes if isinstance(a, dict) and a.get("title") == IDENTITY_TITLE
            and a.get("annotation_level") == "notice"]
    if len(said) != 1:
        return None, f"it wrote {len(said)} identity notices ({IDENTITY_TITLE}), not 1"
    try:
        idt = json.loads(str(said[0]))
        ok = (isinstance(idt, dict) and isinstance(idt.get("job"), str) and idt["job"]
              and (idt.get("matrix") is None or isinstance(idt.get("matrix"), dict))
              and all(type(idt.get(k)) is int for k in ("index", "total")) and 0 <= idt["index"] < idt["total"])
    except ValueError:
        ok = False
    if not ok:
        return None, f"its identity notice does not read as one: {str(said[0])[:200]}"
    return idt, None


def ran(j):
    """Whether the job ran: GitHub gave it a runner (runner_id or runner_name), or a step of it has a conclusion."""
    return bool(j.get("runner_id") or j.get("runner_name")) or any(
        isinstance(s, dict) and s.get("conclusion") is not None for s in j.get("steps") or [])


def job_row(j, kind=None, detail=""):
    """A row of the decision's jobs: the job's id, name and conclusion, whether it ran, the names of its steps that
    did not pass (a step with no conclusion among them), and every step's name."""
    steps = j.get("steps") or []
    return {"id": j.get("id"), "name": j.get("name"), "conclusion": j.get("conclusion"), "ran": ran(j),
            "steps": [str(s.get("name")) if isinstance(s, dict) else repr(s) for s in steps
                      if not isinstance(s, dict) or s.get("conclusion") not in PASSED],
            "all_steps": [str(s.get("name")) for s in steps if isinstance(s, dict)], "kind": kind, "detail": detail}


def own_reading(jobs, api, repo):
    """job_row of each job that failed or was cancelled (or ended in a way this does not know: kind unknown), from
    the job alone: `acquisition`, `failed`, `cancelled` or `unknown`."""
    out = []
    for j in jobs:
        c = j.get("conclusion")
        if c in PASSED:
            continue
        row = job_row(j)
        out.append(row)
        if c not in FAILED:
            row["kind"], row["detail"] = "unknown", f"status {j.get('status')}, conclusion {c}"
        elif not row["ran"]:
            said = messages(read_annotations(api, repo, j["id"]))
            if any(ACQUISITION in s for s in said):
                row["kind"], row["detail"] = "acquisition", next(s for s in said if ACQUISITION in s)
            else:
                row["kind"] = "cancelled" if c == "cancelled" else "failed"
                row["detail"] = "; ".join(said)[:300] or "no runner, and no annotation"
        elif c == "failure":
            row["kind"] = "failed"
            row["detail"] = "failed in " + (", ".join(row["steps"]) or "no step it names")
        else:
            row["kind"] = "cancelled" if c == "cancelled" else "failed"
            row["detail"] = f"{c} after it ran"
    return out


class VerdictError(Exception):
    """The summary's verdict notice is missing, or does not read as verdict.json."""


def summary_verdict(notes):
    """{row: verdict} of the summary's verdict notice among its check-run annotations `notes` (VERDICT_TITLE: its
    verdict.json, as the summary wrote it), or VerdictError."""
    said = [a.get("message") for a in notes if isinstance(a, dict) and a.get("title") == VERDICT_TITLE
            and a.get("annotation_level") == "notice"]
    if len(said) != 1:
        raise VerdictError(f"the summary wrote {len(said)} verdict notices ({VERDICT_TITLE}), not 1")
    try:
        rows = json.loads(str(said[0]))["rows"]
    except (ValueError, KeyError, TypeError) as e:
        raise VerdictError(f"the summary's verdict notice does not read as verdict.json ({type(e).__name__}: {e})") from None
    if not (isinstance(rows, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in rows.items())):
        raise VerdictError("the summary's verdict notice gives no row verdicts")
    return rows


def plan_jobs(notes):
    """({"jobs": set, "seed": str, "seed_control": str}, None) of a sami plan job's SAMI_PLAN_TITLE notice among its
    annotations, or (None, why)."""
    said = [a.get("message") for a in notes if isinstance(a, dict) and a.get("title") == SAMI_PLAN_TITLE
            and a.get("annotation_level") == "notice"]
    if len(said) != 1:
        return None, f"the plan wrote {len(said)} notices of the jobs it scheduled ({SAMI_PLAN_TITLE}), not 1"
    try:
        got = json.loads(str(said[0]))
        ok = (isinstance(got, dict) and isinstance(got.get("jobs"), list) and all(isinstance(j, str) for j in got["jobs"])
              and all(isinstance(got.get(k), str) for k in ("seed", "seed_control")))
    except ValueError:
        ok = False
    if not ok:
        return None, f"the plan's notice of the jobs it scheduled does not parse: {str(said[0])[:200]}"
    return {"jobs": set(got["jobs"]), "seed": got["seed"], "seed_control": got["seed_control"]}, None


STATUS_ATOMS = ("!cancelled()", "always()")


def gate_value(cond, scope, facts):
    """(value, status) of a job's or a call job's `if:` `cond`, in the job `scope` (its call path, the call job's for a
    call), from what the run shows: value True or False where every term of the `&&` chain is decided, None where one
    is not (and no term is False); status is whether a term is a status function (`!cancelled()`, `always()`), which
    lifts GitHub's implicit `success()` of the needs. A term is decided from: `!cancelled()` and `always()` (true: a
    cancel is read as `cancelled`, which blocks the rerun anyway); `needs.<job>.result == 'success'` (the state of that
    job's nodes); `contains(fromJSON(needs.plan.outputs.jobs), '<job>')` and `needs.plan.outputs.seed|seed_control ==
    '<v>'` (sami's plan notice); `needs.plan.outputs.legs_<platform> != '[]'` and `inputs.head != ''` (the platform
    plan's notice of its legs: a listed leg of that platform, a listed leg of the head tree); `inputs.<x> == '<v>'`
    (a literal value of `<x>` in the `with:` of the call job that called the file); `github.event_name == '<v>'` (the
    run's event). Strings compare ignoring case, as GitHub's do; a comparison where either side is not plain ASCII (where
    GitHub's OrdinalIgnoreCase and Python's lower() can differ) is left undecided. Any other term is not decided."""
    if cond is None:
        return True, False
    text = str(cond).strip()
    if text.startswith("${{") and text.endswith("}}"):
        text = text[3:-2].strip()
    if "||" in text:
        return None, False
    values, status = [], False
    for term in (t.strip() for t in text.split("&&")):
        if term in STATUS_ATOMS:
            values.append(True)
            status = True
            continue
        values.append(facts(term, scope))
    if False in values:
        return False, status
    return (None if None in values else True), status


def planned_legs(notes):
    """({(platform, tree, who, leg)}, None) of a platform plan job's PLAN_LEGS_TITLE notice among its annotations, each
    [platform, tree, who, first, last] item read as its legs first to last, or (None, why)."""
    said = [a.get("message") for a in notes if isinstance(a, dict) and a.get("title") == PLAN_LEGS_TITLE
            and a.get("annotation_level") == "notice"]
    if len(said) != 1:
        return None, f"its call's plan wrote {len(said)} notices of the legs the report reads ({PLAN_LEGS_TITLE}), not 1"
    try:
        runs = json.loads(str(said[0]))
        ok = isinstance(runs, list) and all(isinstance(x, list) and len(x) == 5 and all(isinstance(v, str) for v in x[:3])
                                            and all(type(v) is int for v in x[3:]) and 1 <= x[3] <= x[4] for x in runs)
        legs = {(x[0], x[1], x[2], n) for x in runs for n in range(x[3], x[4] + 1)} if ok else set()
    except (ValueError, TypeError):
        ok = False
    if not ok:
        return None, f"its call's plan's notice of the legs the report reads does not parse: {str(said[0])[:200]}"
    return legs, None


def rows_of(path, matrix):
    """(rows, None) for a job whose conclusion is not its verdict: the summary's rows that read its own work (ROWS_OF by
    its call path, and for a matrix job by its entry's name; a platform test leg by LEGS and its tree and who); (None,
    None) for a job whose conclusion is its verdict (BY_CONCLUSION); (UNLISTED, why) for any other job or entry. No job
    is judged by another's lists: a call path names one call, and an entry one entry."""
    if path in BY_CONCLUSION:
        return None, None
    if path in LEGS:
        m = matrix if isinstance(matrix, dict) else {}
        return ((LEGS[path],) if LEGS[path] and (m.get("tree"), m.get("who")) == LEG_ROW else ()), None
    listed = ROWS_OF.get(path)
    if listed is None:
        why = ("its job's own if: keeps it from running under this call (CANNOT_RUN)" if path in CANNOT_RUN else
               "it is on no list (ROWS_OF, BY_CONCLUSION, LEGS)")
        return UNLISTED, f"{path}: {why}, so whether its conclusion is its verdict is not known (the decider needs updating)"
    if isinstance(listed, dict):
        entry = matrix.get("name") if isinstance(matrix, dict) else None
        if entry not in listed:
            return UNLISTED, (f"{path}'s matrix entry {entry!r} is not one ROWS_OF names, so which rows read its work is "
                              "not known (the decider needs updating)")
        return listed[entry], None
    if matrix is not None:
        return UNLISTED, f"{path} ran as a matrix entry, and ROWS_OF lists it as a job with no matrix (the decider needs updating)"
    return listed, None


def classify(jobs, api, repo, tree, run):
    """own_reading's rows; then, when a job lost its runner, every job that ran is identified by the identity it states
    (identity_of; one that passed and states none is `unknown`), and a row is added for each job the rerun would run
    again (it failed or was cancelled, or it needs a job that may have: a job no identity accounts for, since a job that
    lost its runner states none) and that ran, with what it is (the module's docstring): a failed judge or leg is a
    `consequence` when it failed only for want of a lost job's output, by that job's contract; a job that passed is
    `passed`, by its conclusion or, for one of ROWS_OF and a platform leg, by the summary's verdict of its rows (`failed`
    on another verdict), and on sami checks only while every row of that verdict is listed; a job or entry on no list is
    `unknown`. On sami checks, a summary that did not run while another job ran makes the run `unknown`
    (SUMMARY_NOT_RUN), and nothing more is read."""
    out = own_reading(jobs, api, repo)
    if not any(r["kind"] == "acquisition" for r in out):
        return out
    graph = build_graph(tree, run["path"])
    rows = {r["id"]: r for r in out}
    notes, ident = {}, {}

    def notes_of(job_id):
        if job_id not in notes:
            notes[job_id] = read_annotations(api, repo, job_id)
        return notes[job_id]

    for j in jobs:
        if not ran(j):
            continue
        idt, why = identity_of(notes_of(j.get("id")))
        if idt is not None and idt["job"] not in graph[0]:
            idt, why = None, f"it states {idt['job']}, which its run's workflow files do not have as a job"
        if idt is not None:
            ident[j.get("id")] = idt
            continue
        r = rows.get(j.get("id"))
        if r is None:
            out.append(r := job_row(j))
        r["kind"], r["detail"] = "unknown", f"{why}, so which job it is is not known" + (f" ({r['detail']})" if r["detail"] else "")
    # Each node's instances that state it: a node every instance of which ran and passed is accounted for. A job that
    # failed or was cancelled and states no identity (it lost its runner, or never had one) may be an instance of any
    # node that is not accounted for.
    inst = {}
    for j in jobs:
        if j.get("id") in ident:
            inst.setdefault(ident[j.get("id")]["job"], []).append(j)
    state = {}
    for node, mine in inst.items():
        idts = [ident[j.get("id")] for j in mine]
        totals, indices = {i["total"] for i in idts}, [i["index"] for i in idts]
        if len(totals) != 1 or len(set(indices)) != len(indices):
            r = next((rows[j.get("id")] for j in mine if j.get("id") in rows), None)
            if r is None:
                out.append(r := job_row(mine[0]))
            r["kind"], r["detail"] = "unknown", f"the jobs that state {node} state totals {sorted(totals)} and indices {sorted(indices)}"
            continue
        state[node] = ("failed" if any(j.get("conclusion") in FAILED for j in mine) else
                       "passed" if len(mine) == totals.pop() else "open")
    if any(r["kind"] == "unknown" for r in out):
        return out
    # While a job that failed or was cancelled states no identity, every node not accounted for may hold it: the jobs
    # that need one may run again, so they are judged (failed). Only a node that did lose a runner excuses a judge's or a
    # leg's failure (lost): one some of whose entries ran and passed while the rest stated nothing (GitHub decides `if:`
    # for a whole matrix job, so its missing entries were started and never ran), or one that GitHub had to start and
    # that stated nothing (started: its enclosing calls entered, its own `if:` decided true by gate_value, and, with no
    # status function in that `if:`, every node its own `needs:` names passed). A node that ran nothing because its
    # `if:` was false, or was skipped, is never one. Every lost node takes failed jobs that state no identity: its
    # missing entries, or at least one for a node no entry of which ran (UNKNOWN when they outnumber those jobs).
    nameless = [j for j in jobs if j.get("conclusion") in FAILED and j.get("id") not in ident]
    # The entries a node misses, whatever the state of those that stated (every matrix job sets fail-fast: false, and a
    # fail-fast cancel is a cancelled job that states nothing too).
    short = {n: ident[inst[n][0].get("id")]["total"] - len(inst[n]) for n in state}
    possible = {n for n in graph[0] if state.get(n, "open") == "open"} if nameless else set()
    failed = {n for n, s in state.items() if s == "failed"} | possible
    gates, call_gates, plan_facts = graph[2], graph[3], {}

    def sibling(scope, job):
        return f"{scope.rsplit(':', 1)[0]}:{job}"

    def plan_notice(plan, reader):
        """What `reader` reads of the plan node `plan`'s notice (read once), or None when that plan did not run once or
        wrote none that parses."""
        if (plan, reader) not in plan_facts:
            mine = inst.get(plan, [])
            plan_facts[(plan, reader)] = reader(notes_of(mine[0]["id"]))[0] if len(mine) == 1 else None
        return plan_facts[(plan, reader)]

    def facts(term, scope):
        m = re.fullmatch(r"needs\.([\w-]+)\.result == 'success'", term)
        if m:
            under = [x for x in graph[0] if x == sibling(scope, m.group(1)) or x.startswith(sibling(scope, m.group(1)) + ">")]
            seen = [state.get(x) for x in under]
            return True if under and all(v == "passed" for v in seen) else False if "failed" in seen else None
        # GitHub compares strings, and contains() an array's items, ignoring case (OrdinalIgnoreCase); an operand that is
        # not ASCII is not decided, since Python's lower() does not fold case as OrdinalIgnoreCase does.
        m = re.fullmatch(r"contains\(fromJSON\(needs\.plan\.outputs\.jobs\), '([\w-]+)'\)", term)
        if m and scope.rsplit(">", 1)[-1].startswith(f"{S}:"):
            got = plan_notice(sibling(scope, "plan"), plan_jobs)
            if got is None or not all(x.isascii() for x in got["jobs"] | {m.group(1)}):
                return None
            return m.group(1).lower() in {j.lower() for j in got["jobs"]}
        m = re.fullmatch(r"needs\.plan\.outputs\.(seed|seed_control) (==|!=) '([\w-]*)'", term)
        if m and scope.rsplit(">", 1)[-1].startswith(f"{S}:"):
            got = plan_notice(sibling(scope, "plan"), plan_jobs)
            if got is None or not (got[m.group(1)].isascii() and m.group(3).isascii()):
                return None
            return (got[m.group(1)].lower() == m.group(3).lower()) == (m.group(2) == "==")
        m = re.fullmatch(r"needs\.plan\.outputs\.legs_(\w+) != '\[\]'", term)
        if m and scope.rsplit(">", 1)[-1].startswith(f"{P}:"):
            got = plan_notice(sibling(scope, "plan"), planned_legs)
            return None if got is None else any(x[0] == m.group(1) for x in got)
        if term == "inputs.head != ''" and scope.rsplit(">", 1)[-1].startswith(f"{P}:"):
            got = plan_notice(sibling(scope, "plan"), planned_legs)
            return True if got and any(x[1] == "head" for x in got) else None
        # A called file's input of a literal value in its call job's `with:` (the call that called the file of `scope`).
        m = re.fullmatch(r"inputs\.([\w-]+) (==|!=) '([\w-]*)'", term)
        if m and ">" in scope:
            given = call_gates.get(scope.rsplit(">", 1)[0] + ">", (None, None, {}))[2].get(m.group(1))
            if isinstance(given, str) and "${{" not in given and given.isascii() and m.group(3).isascii():
                return (given.lower() == m.group(3).lower()) == (m.group(2) == "==")
            return None
        m = re.fullmatch(r"github\.event_name (==|!=) '(\w+)'", term)
        if m and isinstance(run.get("event"), str) and run["event"].isascii() and m.group(2).isascii():
            return (run["event"].lower() == m.group(2).lower()) == (m.group(1) == "==")
        return None

    def opens(cond, scope, needs):
        """Whether GitHub had to start a job (or enter a call) of this `if:` and these needs, by what the run shows."""
        value, status = gate_value(cond, scope, facts)
        return value is True and (status or all(state.get(d) == "passed" for d in needs))

    def entered(c):
        return any(m.startswith(c) for m in inst) or opens(call_gates[c][0], c[:-1], call_gates[c][1])

    def started(n):
        own_if, calls, own_needs = gates[n]
        return all(entered(c) for c in calls) and opens(own_if, n, own_needs)
    lost = ({n for n in possible if n in inst} | {n for n in possible if n not in inst and started(n)}) if nameless else set()
    unentered = sorted(n for n in lost if n not in inst)
    if sum(short.values()) + len(unentered) > len(nameless):
        out.append(job_row({"name": "the attempt's jobs"}, "unknown", (
            f"the jobs that state {', '.join(sorted(n for n in short if short[n]))} are {sum(short.values())} fewer than their "
            f"stated totals, and {len(unentered)} nodes no entry of which ran ({', '.join(unentered)}) count as lost: more than "
            f"the {len(nameless)} jobs that failed or were cancelled stating no identity, so the model of which jobs GitHub "
            "started is wrong for this run")))
        return out
    sami = run["path"].split("@", 1)[0] == SAMI_CHECKS
    if sami and SUMMARY_JOB not in inst and any(ran(j) for j in jobs):
        out.append(job_row({"name": SUMMARY_JOB}, "unknown", f"{SUMMARY_NOT_RUN} (no job of this attempt that ran states it "
                                                           f"is {SUMMARY_JOB})"))
        return out
    judged, verdict = [], []

    def verdict_rows():
        """(rows, None) of the summary's verdict, or (None, why), read once: why, too, when the verdict holds a row
        that is no listed job's and no platform row (LISTED_ROWS)."""
        if not verdict:
            summaries = inst.get(SUMMARY_JOB, [])
            try:
                if len(summaries) != 1:
                    raise VerdictError(f"{len(summaries)} summary jobs ran, not 1")
                got = summary_verdict(notes_of(summaries[0]["id"]))
                extra = sorted(set(got) - LISTED_ROWS)
                if extra:
                    raise VerdictError(f"the summary's verdict has row(s) {', '.join(extra)}, which no listed job writes and "
                                       "which are no platform row, so whose work they read is not known (the decider needs "
                                       "updating)")
                verdict.append((got, None))
            except VerdictError as e:
                verdict.append((None, str(e)))
        return verdict[0]

    for j in jobs:
        idt = ident.get(j.get("id"))
        if idt is None:
            continue
        node = idt["job"]
        above = upstream(graph, node)
        r = rows.get(j.get("id"))
        if r is None and not above & failed:
            continue
        needs = ", ".join(sorted(above & lost))
        if r is None:
            out.append(r := job_row(j))
            fed, why = rows_of(node, idt["matrix"])
            if fed is UNLISTED:
                r["kind"], r["detail"] = "unknown", why
                continue
            if node in LEGS and fed:
                plan = f"{node.split(f'>{P}:', 1)[0]}>{P}:plan"
                plans = inst.get(plan, [])
                legs, why = planned_legs(notes_of(plans[0]["id"])) if len(plans) == 1 else (None, f"{len(plans)} jobs state {plan}")
                m = idt["matrix"] if isinstance(idt["matrix"], dict) else {}
                if legs is None or (m.get("platform"), m.get("tree"), m.get("who"), m.get("leg")) not in legs:
                    r["kind"], r["detail"] = "unknown", (f"{why}, so whether the report read this leg is not known" if legs is None
                                                         else "the report's plan does not list this leg, so no row reads it")
                    continue
            if fed is None:
                got, why = verdict_rows() if sami else ({}, None)
                if got is None:
                    r["kind"], r["detail"] = "unknown", f"it passed, and its conclusion is its verdict; but {why}"
                else:
                    r["kind"], r["detail"] = "passed", "it passed, and its conclusion is its verdict"
                continue
            if not fed:
                r["kind"], r["detail"] = "failed", "it passed as a job, which does not say its tests passed, and no row of the summary reads it"
                continue
            got, why = verdict_rows()
            if got is None:
                r["kind"], r["detail"] = "unknown", f"it passed as a job, which does not say its tests passed; {why}"
                continue
            missing = [x for x in fed if x not in got]
            judged_rows = {x: got[x] for x in fed if got.get(x, "NOT RUN") != "NOT RUN"}
            off = [f"{x} {v}" for x, v in judged_rows.items() if v != "PASS"]
            if missing:
                r["kind"], r["detail"] = "unknown", f"the summary's verdict has no row {', '.join(missing)} (ROWS_OF is stale?)"
            elif not judged_rows:
                r["kind"], r["detail"] = "failed", f"it passed as a job, and the summary ran none of its rows ({', '.join(fed)})"
            elif off:
                r["kind"], r["detail"] = "failed", "it passed as a job, and the summary reads " + ", ".join(off)
            else:
                r["kind"], r["detail"] = "passed", "the summary reads " + ", ".join(f"{x} PASS" for x in judged_rows)
            continue
        if r["kind"] != "failed" or r["conclusion"] != "failure" or not r["ran"]:
            continue
        step = JUDGES[node][0] if node in JUDGES else LEG_STEP if node in LEGS else None
        if step is None or not needs:
            continue
        if step not in r["all_steps"]:
            r["kind"], r["detail"] = "unknown", (f"{r['detail']}; needs {needs}, but none of its steps is named {step} "
                                                 "(renamed?), so what failed is not known")
        elif r["steps"] != [step]:
            r["detail"] = f"{r['detail']}; needs {needs}, but a missing input explains a failure of its step {step} alone"
        else:
            judged.append((r, node, needs))
    # The summary first: the report counts only beside a summary that is a consequence.
    summary_ok = False
    for r, node, needs in sorted(judged, key=lambda x: x[1] != SUMMARY_JOB):
        said = notes_of(r["id"])
        if node in LEGS:
            hit = next((s.strip() for s in messages(said) if NO_ARCHIVE.fullmatch(s.strip())), None)
            if hit:
                r["kind"], r["detail"] = "consequence", f"{hit}: it ran no test; needs {needs}"
            else:
                r["detail"] = f"{r['detail']}; needs {needs}, but no annotation says its archive was missing"
            continue
        exit_line = f"Process completed with exit code {JUDGES[node][1]}."
        errors = [str(a.get("message", "")).strip() for a in said if isinstance(a, dict) and a.get("annotation_level") == "failure"]
        if errors != [exit_line]:
            r["detail"] = f"{r['detail']}; needs {needs}, but its errors are not `{exit_line}` alone: {'; '.join(errors)[:300]}"
        elif node == REPORT and not summary_ok:
            r["detail"] = (f"{r['detail']}; needs {needs}, but the summary, which reads its verdicts, did not fail only for "
                           "a missing result, so its exit may be a failure it found")
        else:
            r["kind"], r["detail"] = "consequence", f"a judge that exited {JUDGES[node][1]} for a missing input; needs {needs}"
            summary_ok = summary_ok or node == SUMMARY_JOB
    return out


def decide(run, attempt, api, repo, tree):
    """{decision: rerun|none|unknown, reason, jobs} for attempt `attempt` of `run` (the event's workflow_run: its
    id, path and head_sha), whose workflow files at head_sha are under `tree`."""
    if run.get("path", "").split("@", 1)[0] not in WATCHED:
        return {"decision": "unknown", "jobs": [],
                "reason": f"the run is of {run.get('path')}, not of {' or '.join(WATCHED)}, which are the runs this decides"}
    if attempt != 1:
        return {"decision": "none", "jobs": [],
                "reason": f"attempt {attempt}: the retry acts on attempt 1 only; the sweep reports a later attempt that lost runners again"}
    try:
        jobs = classify(read_jobs(api, repo, run["id"], attempt), api, repo, tree, run)
    except (ApiError, GraphError) as e:
        return {"decision": "unknown", "reason": str(e), "jobs": []}
    kinds = {r["kind"] for r in jobs}
    lost = [r["name"] for r in jobs if r["kind"] == "acquisition"]
    blocking = [str(r["name"]) for r in jobs if r["kind"] in ("failed", "cancelled")]
    if "unknown" in kinds:
        gone = [r["detail"] for r in jobs if r["kind"] == "unknown" and str(r["detail"]).startswith(SUMMARY_NOT_RUN)]
        return {"decision": "unknown", "jobs": jobs,
                "reason": gone[0] if gone else ", ".join(str(r["name"]) for r in jobs if r["kind"] == "unknown") + " could not be judged"}
    if not jobs:
        reason = "no job failed or was cancelled"
    elif not lost:
        reason = "no job lost its runner"
    elif blocking:
        reason = "beside the lost runners, the rerun would run again " + ", ".join(blocking) + ", which did not pass"
    else:
        return {"decision": "rerun", "jobs": jobs,
                "reason": "a job lost its runner, and every job the rerun runs again lost its runner, ran nothing, passed, "
                          "or failed only for want of a lost job"}
    return {"decision": "none", "reason": reason, "jobs": jobs}


def utc(stamp):
    return datetime.datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)


def stamp(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def read_runs(api, repo, query):
    """Every run of this workflow (RETRY) the listing `query` selects, or ApiError: each page must be a runs
    answer, and together they must hold total_count runs."""
    runs, total = [], None
    for page in range(1, MAX_PAGES + 1):
        d = api(f"repos/{repo}/actions/workflows/{RETRY}/runs?{query}&per_page={PER_PAGE}&page={page}")
        if not (isinstance(d, dict) and isinstance(d.get("workflow_runs"), list) and isinstance(d.get("total_count"), int)):
            raise ApiError(f"the runs of {RETRY} ({query}), page {page}, are not a runs answer")
        total = d["total_count"]
        runs += d["workflow_runs"]
        if len(runs) >= total or not d["workflow_runs"]:
            break
    if len(runs) != total:
        raise ApiError(f"{RETRY} ({query}): {len(runs)} runs read of the {total} GitHub counts")
    return runs


class Late(Exception):
    """The sweep's time to read (SWEEP_READ_SECONDS from its job's start) is over: the request was not made."""


def job_started(environ):
    """The time (Unix seconds) the sweep job started: RR_STARTED, which its first step writes (`date +%s`, before
    the checkout and Python's start). ValueError when it is missing or not a whole number of seconds."""
    value = environ.get("RR_STARTED", "")
    if not re.fullmatch(r"[0-9]+", value):
        raise ValueError(f"RR_STARTED is {value!r}, not the job's start in seconds (the sweep job's first step writes it)")
    return float(value)


def on_time(read, clock, deadline):
    """read(path, timeout=...), made only while clock() is SWEEP_LAST_REQUEST_SECONDS or more before `deadline`
    (else Late), and given the time left (at most GH_SECONDS) as its timeout, so that it ends by the deadline."""
    def timed(path):
        left = deadline - clock()
        if left < SWEEP_LAST_REQUEST_SECONDS:
            raise Late()
        return read(path, timeout=min(GH_SECONDS, left))
    return timed


def reported_before(api, get_text, repo, since):
    """(the run ids earlier sweeps reported, the reads that failed): each run of this workflow created at
    `since` or later that a schedule or a dispatch started (listed by event, whatever its latest attempt's
    conclusion: a sweep that failed and was then rerun to a pass still reported), in each of its attempts whose
    sweep job failed, and the REPORTED lines of that job's log, its escape sequences read away. Only a failed
    sweep job counts: it is what GitHub notified, and one that was cancelled or timed out (a job past its
    timeout-minutes ends cancelled), or passed, reported nothing anyone was told of. A read that fails, or is
    not made by the sweep's deadline (api and get_text raise Late), leaves out what that sweep reported, so its
    runs may be reported again (twice, never not)."""
    reported, failed, runs = set(), [], []
    try:
        for event in SWEEP_EVENTS:
            try:
                runs += read_runs(api, repo, f"event={event}&created=%3E%3D{since}")
            except ApiError as e:
                failed.append(f"the earlier sweeps a {event} started could not be listed ({e}), so a run one of them "
                              "reported may be reported again")
        for r in runs:
            try:
                if r.get("event") not in SWEEP_EVENTS:
                    continue
                for attempt in range(1, int(r["run_attempt"]) + 1):
                    job = [j for j in read_jobs(api, repo, r["id"], attempt) if j.get("name") == SWEEP_JOB]
                    if len(job) != 1:
                        raise ValueError(f"attempt {attempt}: {len(job)} of its jobs are named {SWEEP_JOB!r}, not 1")
                    if job[0].get("conclusion") == "failure":
                        text = ESCAPE.sub("", get_text(f"repos/{repo}/actions/jobs/{job[0]['id']}/logs"))
                        reported |= {int(m.group(1)) for m in REPORTED.finditer(text)}
            except (ApiError, KeyError, TypeError, ValueError, AttributeError) as e:
                failed.append(f"earlier sweep {r.get('id') if isinstance(r, dict) else r}: {e}; a run it reported may be reported again")
    except Late:
        failed.append(f"the earlier sweeps were not all read within {SWEEP_READ_SECONDS} s of this sweep's start, so a "
                      "run one of them reported may be reported again")
    return reported, failed


def receipt(api, repo, retry):
    """(run id, the POST's time, the reads that failed) of one retry run, or None when it asked GitHub for
    nothing: it was for no attempt 1 of a run that did not pass, or in each of its attempts its rerun job was
    skipped (decide did not say rerun) or wrote NOT_RERUN for that run (it posted nothing). The POST's time is
    the end of the rerun job that wrote REQUESTED (the earliest, if two did). An attempt that cannot be read,
    or whose rerun job ran and wrote neither, does not undo a receipt another attempt confirmed: it is one of
    the reads that failed. With no receipt, it raises (ApiError, KeyError, TypeError, ValueError): UNKNOWN
    whether it posted."""
    title = retry.get("display_title")
    m = RETRY_TITLE.fullmatch(str(title))
    if not m:
        raise ValueError(f"its name {title!r} does not say which run it was for ({RETRY}'s run-name)")
    if m["attempt"] != "1" or m["conclusion"] == "success":
        return None
    run_id, posts, seen, failed = int(m["run"]), [], set(), []
    for attempt in range(1, int(retry["run_attempt"]) + 1):
        try:
            rerun = [j for j in read_jobs(api, repo, retry["id"], attempt) if j.get("name") == RERUN_JOB]
            if len(rerun) != 1:
                raise ValueError(f"{len(rerun)} of its jobs are named {RERUN_JOB!r}, not 1")
            job = rerun[0]
            if job.get("id") in seen or job.get("conclusion") == "skipped":
                continue
            seen.add(job.get("id"))
            said = [s.strip() for s in messages(read_annotations(api, repo, job["id"]))]
            asked = {int(x.group(1)) for x in map(REQUESTED.fullmatch, said) if x}
            moved = {int(x.group(1)) for x in map(NOT_RERUN.fullmatch, said) if x}
            if asked:
                if asked != {run_id}:
                    raise ValueError(f"it was for run {run_id}, but its rerun job's notice names run {', '.join(map(str, sorted(asked)))}")
                posts.append(utc(job["completed_at"]))
            elif moved != {run_id}:
                raise ValueError(f"its rerun job ended {job.get('conclusion')} with no receipt and no 'not rerun' "
                                 f"warning for run {run_id}: UNKNOWN whether it asked GitHub to rerun that run")
        except (ApiError, KeyError, TypeError, ValueError, AttributeError) as e:
            failed.append(f"attempt {attempt}: {e}")
    if posts:
        return run_id, min(posts), failed
    if failed:
        raise ValueError("; ".join(failed))
    return None


def sweep(api, repo, now, emit, get_text, clock=time.time, started=None):
    """{since, window, listed, tracked, checked, pending, reported_before, passed_since, reports, unknown}: of
    this workflow's runs created since `since` (listed: how many), each run whose receipt's POST is in the
    window (tracked: run ids); of those, each attempt 2 read (checked, or pending while not completed:
    "run/2"); of the completed ones that did not pass and lost a runner, those an earlier sweep reported
    (reported_before, read from the logs of the earlier sweeps through get_text, only once a loss is found),
    those whose run passed since (passed_since: "run/latest attempt"), and the rest (reports: run, attempt,
    name, url, lost, ended, retry), each given to emit(report) as soon as it is found. Each request, through
    api(path, timeout=) or get_text(path, timeout=), is made only before the sweep's deadline, SWEEP_READ_SECONDS
    of clock() after `started`, the job's start (job_started; None: the sweep's own start), and is given the time
    left (on_time). `unknown`: each read that failed or was not made by that deadline, and each attempt 2 still
    not completed as its POST leaves the window."""
    deadline = (clock() if started is None else started) + SWEEP_READ_SECONDS
    api, get_text = on_time(api, clock, deadline), on_time(get_text, clock, deadline)
    start = now - datetime.timedelta(hours=SWEEP_WINDOW_HOURS)
    edge = start + datetime.timedelta(hours=SWEEP_EDGE_HOURS)
    out = {"since": stamp(start - datetime.timedelta(hours=LISTING_SLACK_HOURS)), "window": stamp(start),
           "listed": None, "tracked": [], "checked": [], "pending": [], "reported_before": [], "passed_since": [],
           "reports": [], "unknown": []}
    earlier = None

    def one(retry, rid):
        nonlocal earlier
        try:
            got = receipt(api, repo, retry)
        except (ApiError, KeyError, TypeError, ValueError, AttributeError) as e:
            out["unknown"].append(f"retry run {rid}: {e}")
            return
        if got is None:
            return
        run_id, posted, failed = got
        out["unknown"] += [f"retry run {rid} (its receipt for run {run_id} stands): {e}" for e in failed]
        if posted < start or run_id in out["tracked"]:
            return
        out["tracked"].append(run_id)
        try:
            a2 = api(f"repos/{repo}/actions/runs/{run_id}/attempts/2")
            if not (isinstance(a2, dict) and a2.get("run_attempt") == 2):
                raise ApiError("the answer is not attempt 2 of the run")
            if a2.get("status") != "completed":
                out["pending"].append(f"{run_id}/2")
                if posted < edge:
                    out["unknown"].append(f"attempt 2 of run {run_id} is still {a2.get('status')}, and its POST ({stamp(posted)}, "
                                          f"retry run {rid}) leaves the sweep's window of {SWEEP_WINDOW_HOURS} hours: UNKNOWN "
                                          "whether it lost runners again")
                return
            out["checked"].append(f"{run_id}/2")
            if a2.get("conclusion") in PASSED:
                return
            jobs = read_jobs(api, repo, run_id, 2)
            ends = [utc(j["completed_at"]) for j in jobs if isinstance(j, dict) and j.get("completed_at")]
            if not ends:
                raise ApiError("its jobs give no end time")
            ended = max(ends)
            lost = [r["name"] for r in own_reading(jobs, api, repo) if r["kind"] == "acquisition"]
            if not lost:
                return
            latest = api(f"repos/{repo}/actions/runs/{run_id}")
            if not (isinstance(latest, dict) and isinstance(latest.get("run_attempt"), int)):
                raise ApiError("the run's latest attempt is not a run answer")
            if latest.get("status") == "completed" and latest.get("conclusion") == "success":
                out["passed_since"].append(f"{run_id}/{latest['run_attempt']}")
                return
        except (ApiError, ValueError) as e:
            out["unknown"].append(f"run {run_id} attempt 2: {e}")
            return
        if earlier is None:
            earlier, failed = reported_before(api, get_text, repo, out["since"])
            out["unknown"] += failed
        if run_id in earlier:
            out["reported_before"].append(f"{run_id}/2")
            return
        report = {"run": run_id, "attempt": 2, "name": a2.get("name"), "lost": lost, "ended": stamp(ended),
                  "url": f"https://github.com/{repo}/actions/runs/{run_id}/attempts/2", "retry": retry.get("html_url")}
        out["reports"].append(report)
        emit(report)

    try:
        retries = read_runs(api, repo, f"event=workflow_run&status=completed&created=%3E%3D{out['since']}")
    except ApiError as e:
        out["unknown"].append(str(e))
        return out
    except Late:
        out["unknown"].append(f"the retry runs were not all listed within {SWEEP_READ_SECONDS} s of this sweep job's start")
        return out
    out["listed"] = len(retries)
    for n, retry in enumerate(retries):
        rid = retry.get("id") if isinstance(retry, dict) else retry
        try:
            one(retry, rid)
        except Late:
            out["unknown"].append(f"the sweep's reads were not all made within {SWEEP_READ_SECONDS} s of its job's start: "
                                  f"{len(retries) - n} of the {len(retries)} retry runs listed, from retry run {rid} on, "
                                  "were not read through (what was found before is reported above)")
            break
    return out


def sweep_exit(s):
    """The sweep's exit: 1 when it reported an attempt 2 that lost runners again (a failed scheduled run is
    what GitHub notifies), else 2 when a read failed or was not made by the deadline (an unread or incomplete
    listing among them), else 0, also for a listing GitHub answered in full with no run (listed: 0)."""
    return 1 if s["reports"] else 2 if s["unknown"] else 0


REPORT_HEADER = ("## Runner retry: attempt 2 lost runners again\n\nEach run below was rerun once and its attempt 2 "
                 "lost runners again; it is left alone, and has not passed since.\n\n"
                 "| run | attempt 2 | ended | jobs that lost their runner | retry run |\n|---|---|---|---|---|\n")


def report_lines(r):
    """(the error annotation, the step-summary row under REPORT_HEADER, the REPORTED_LINE a later sweep reads
    in this one's log) of one report."""
    note = "::error title=runner retry::" + command_text(
        f"run {r['run']} ({r['name']}) attempt 2 lost runners again, is left alone, and has not passed since: "
        f"{', '.join(r['lost'])}. Attempt 2: {r['url']}")
    row = (f"| {cell(r['name'])} {r['run']} | [{r['url']}]({r['url']}) | {r['ended']} | {cell(', '.join(r['lost']))} | "
           f"{r['retry']} |")
    return note, row, REPORTED_LINE.format(run=int(r["run"]))


def summary_md(run, attempt, d):
    url = run.get("html_url", "")
    lines = [f"## Runner retry: {d['decision']}", "",
             f"Run [{run.get('name')} {run.get('id')}]({url}), attempt {attempt}, at `{run.get('head_sha')}`.", "",
             f"Decision: **{d['decision']}**: {d['reason']}."]
    if d["decision"] == "rerun":
        lines.append("The `rerun` job asks for `POST .../actions/runs/{}/rerun-failed-jobs` (the jobs below and the "
                     "jobs that need them), once the run is still at attempt 1 and completed.".format(run.get("id")))
    if d["jobs"]:
        lines += ["", "| job | conclusion | kind | why |", "|---|---|---|---|"]
        for r in d["jobs"]:
            lines.append(f"| [{cell(r['name'])}]({url}/job/{r['id']}) | {r['conclusion']} | {r['kind']} | {cell(r['detail'])} |")
    return "\n".join(lines) + "\n"


def cell(s):
    return str(s).replace("|", "\\|").replace("\n", " ")


def sweep_md(s):
    def named(xs):
        return ", ".join(map(str, xs)) or "none"
    lines = ["## Runner retry sweep", "",
             f"Runs of {RETRY} created since {s['since']} (listed: {s['listed'] if s['listed'] is not None else 'UNKNOWN'}). "
             f"Runs their rerun job asked GitHub to rerun, by a POST since {s['window']}: {named(s['tracked'])}. "
             f"Attempt 2 read: {named(s['checked'])}; not completed yet: {named(s['pending'])}; lost runners again, and "
             f"an earlier sweep that failed reported it: {named(s['reported_before'])}; lost runners again but "
             f"passed since (run/latest attempt): {named(s['passed_since'])}. Reported above, each as it was found: "
             f"{named(r['run'] for r in s['reports'])}."]
    for u in s["unknown"]:
        lines.append(f"\nUNKNOWN: {cell(u)}")
    return "\n".join(lines) + "\n"


def command_text(s):
    """A workflow command's message, escaped as GitHub's runner reads it."""
    return s.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def cmd_decide():
    with open(os.environ["GITHUB_EVENT_PATH"]) as f:
        run = json.load(f)["workflow_run"]
    attempt = int(run["run_attempt"])
    d = decide(run, attempt, gh_get, os.environ["GITHUB_REPOSITORY"], os.environ["RR_TREE"])
    if d["decision"] == "unknown":
        print("::warning title=runner retry::" + command_text(f"run {run['id']} attempt {attempt} is UNKNOWN, not rerun: {d['reason']}"))
    print(json.dumps({"run": run["id"], "attempt": attempt, "decision": d["decision"], "reason": d["reason"],
                      "jobs": [{k: r[k] for k in ("name", "kind")} for r in d["jobs"]]}))
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
        f.write(summary_md(run, attempt, d))
    with open(os.environ["GITHUB_OUTPUT"], "a") as f:
        f.write(f"decision={d['decision']}\n")
    sys.exit(2 if d["decision"] == "unknown" else 0)


def cmd_sweep():
    repo, summary = os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_STEP_SUMMARY"]
    first = True

    def emit(r):
        # Written now, so that a later read that hangs until the job's timeout loses nothing found. The last
        # line is what the next sweep reads in this job's log (REPORTED), once this run has failed.
        nonlocal first
        note, row, mark = report_lines(r)
        print(note, flush=True)
        print(mark, flush=True)
        with open(summary, "a") as f:
            f.write((REPORT_HEADER if first else "") + row + "\n")
        first = False

    try:
        started = job_started(os.environ)
    except ValueError as e:
        print("::error title=runner retry sweep::" + command_text(f"UNKNOWN: nothing read: {e}"))
        sys.exit(2)
    s = sweep(gh_get, repo, datetime.datetime.now(datetime.timezone.utc), emit, gh_text, started=started)
    print(f"listed: {s['listed'] if s['listed'] is not None else 'UNKNOWN'}")
    for u in s["unknown"]:
        print("::warning title=runner retry sweep::" + command_text(f"UNKNOWN: {u}"))
    print(json.dumps(s))
    with open(summary, "a") as f:
        f.write(("\n" if not first else "") + sweep_md(s))
    sys.exit(sweep_exit(s))


def selftest():
    fails = []
    checks = 0

    def check(label, got, want):
        nonlocal checks
        if got != want:
            fails.append(f"{label}: got {got!r}, want {want!r}")
        else:
            checks += 1

    with open(os.path.join(FIXTURES, "api.json")) as f:
        fx = json.load(f)
    with open(os.path.join(FIXTURES, "jobs-404.raw")) as f:
        raw_404 = f.read()
    # The identity each job of the recorded runs that lost a runner would state (fixtures/identities.json: their jobs ran
    # before sami's job-identity step existed; each identity is the job's call path in its run's workflow files, its
    # matrix entry and its index among its node's jobs), served by api_from as the job's notice. A case gives others.
    with open(os.path.join(FIXTURES, "identities.json")) as f:
        recorded_idents = {int(k): v for k, v in json.load(f).items()}
    # sami's job-identity member (fix/sami-checks-job-identity) and the sami checks run of it this file records at 8f0b2634,
    # rows docs, ts-small, macos, rust_test and gv-lib4-uid1000 (PROOF_RUN): its trimmed workflow files at 30a7a5b0, whose
    # jobs are 8f0b2634's (trees/30a7a5b0),
    # and its jobs and their annotations as GitHub served them. PROOF_PLAN and PROOF_SUMMARY are its plan and summary jobs,
    # PROOF_RAN the number of its jobs that ran.
    PROOF_RUN, PROOF_PLAN, PROOF_SUMMARY, PROOF_RAN, MEMBER_TREE = 50229410049, 154915624489, 154944859182, 23, "30a7a5b0"
    # The member's second recorded run, at 30a7a5b0, rows macos (PLAN_PROOF_RUN): its platform plan job (PLAN_PROOF_PLAN)
    # writes the notice of the legs the report reads.
    PLAN_PROOF_RUN, PLAN_PROOF_PLAN = 50252043732, 154989839930
    head_404 = raw_404.split("\n\n", 1)[0]

    def raw(status_line, body, remaining="4999"):
        """An answer as `gh api -i` prints it: the real 404's headers, with this status line and body."""
        lines = head_404.split("\n")
        lines[0] = status_line
        lines = [f"X-Ratelimit-Remaining: {remaining}" if l.startswith("X-Ratelimit-Remaining:") else l for l in lines]
        return "\n".join(lines) + "\n\n" + body

    rate_limited = (raw("HTTP/2.0 403 Forbidden", json.dumps(
        {"message": "API rate limit exceeded for installation ID 12345.",
         "documentation_url": "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api", "status": "403"}),
        remaining="0"), 1)
    bad_gateway = (raw("HTTP/2.0 502 Bad Gateway", '{"message":"Server Error"}'), 1)

    def identity_note(idt):
        """The notice a job's first step writes (sami's job-identity.py), in the shape GitHub serves it."""
        return dict(identity_shape, message=json.dumps(idt, separators=(",", ":")))

    def api_from(overrides=None, asked=None, idents=None, bare=()):
        """GET path -> data, through parse_response: each fixture body as a 200 answer, or the raw answer
        (text, exit) an override gives. A path with neither is a 404, as GitHub answers an unknown run, but a job's
        annotations whose identity is known read as none. A job's annotations get its identity notice (recorded_idents,
        then `idents`), unless they hold one or the job is in `bare`. Each path read is added to `asked`."""
        overrides, table = overrides or {}, {**recorded_idents, **(idents or {})}
        ran_ids = set()  # GitHub gives an identity only to a job that ran: lost and skipped jobs state none

        def api(path):
            if asked is not None:
                asked.append(path)
            m = re.fullmatch(rf"repos/{re.escape(REPO)}/check-runs/(\d+)/annotations\?per_page=100", path)
            jid = int(m.group(1)) if m else None
            if path in overrides:
                text, rc = overrides[path]
            elif path in fx["responses"]:
                text, rc = raw("HTTP/2.0 200 OK", json.dumps(fx["responses"][path])), 0
            elif jid in table:
                text, rc = raw("HTTP/2.0 200 OK", "[]"), 0
            else:
                text, rc = raw_404, 1
            data = parse_response(text, rc)
            if "/jobs?" in path and isinstance(data, dict):
                ran_ids.update(j.get("id") for j in data.get("jobs") or [] if isinstance(j, dict) and globals()["ran"](j))
            if (jid in table and jid in ran_ids and jid not in bare and isinstance(data, list)
                    and not any(isinstance(a, dict) and a.get("title") == IDENTITY_TITLE for a in data)):
                data = data + [identity_note(table[jid])]
            return data
        return api

    def jobs_path(run, attempt, page=1):
        return f"repos/{REPO}/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100&page={page}"

    def ann_path(job):
        return f"repos/{REPO}/check-runs/{job}/annotations?per_page=100"

    def tree(tag):
        return os.path.join(FIXTURES, "trees", tag)

    # The trimmed workflow files of 0069aa56 are identical to those of 1b66a450, 6731c029, 81b40e3d, 844f6c6b,
    # 3c15f726 (49866537291's) and 7623ec0e (50386185710's; each job's name, needs, uses, if, a call's with.job and
    # strategy.matrix), so those runs read trees/0069aa56.
    tree_of = {49883823365: "0069aa56", 49888084102: "0069aa56", 49805025439: "0069aa56", 49810697136: "0069aa56",
               49814906460: "0069aa56", 49882653562: "a333e181", 49882653842: "a333e181", 50096790793: "f5408b3e",
               49866537291: "0069aa56", 50229410049: "30a7a5b0", 50386185710: "0069aa56"}

    def run_case(label, run_id, attempt, want, want_kinds, overrides=None, tree_dir=None, asked=None, idents=None, bare=(),
                 run_fields=None):
        run = dict(fx["runs"][str(run_id)], **(run_fields or {}))
        try:
            d = decide(run, attempt, api_from(overrides, asked, idents, bare), REPO, tree_dir or tree(tree_of[run_id]))
            summary_md(run, attempt, d)  # the step summary renders every case
        except Exception as e:  # a case that raises is a failed case, never a pass
            fails.append(f"{label}: decide raised {type(e).__name__}: {e}")
            return None
        check(f"{label}: decision", d.get("decision"), want)
        if want_kinds is not None:
            check(f"{label}: jobs", {j["name"]: j["kind"] for j in d.get("jobs", [])}, want_kinds)
        return d

    def served(body):
        """A 200 answer with this body, as an override."""
        return (raw("HTTP/2.0 200 OK", json.dumps(body)), 0)

    def jobs_of(run_id, attempt=1):
        """A copy of a recorded jobs answer, to edit into a case."""
        return json.loads(json.dumps(fx["responses"][jobs_path(run_id, attempt)]))

    def set_job(body, job_id, **fields):
        for j in body["jobs"]:
            if j["id"] == job_id:
                j.update(fields)
                return j
        raise KeyError(job_id)

    def said(*messages):
        """Check-run annotations (failure level) with these messages, in the shape of a recorded one."""
        like = fx["responses"][ann_path(153755267593)][0]
        return [dict(like, message=m) for m in messages]

    def steps_of(run_id, job_id, *failing, rename=None):
        """The recorded steps of a job, with the named ones failed (and `rename`, {old: new}, renamed)."""
        steps = json.loads(json.dumps(next(j for j in jobs_of(run_id)["jobs"] if j["id"] == job_id)["steps"]))
        absent = (set(failing) | set(rename or {})) - {s["name"] for s in steps}
        if absent:
            raise KeyError(f"job {job_id} has no step {sorted(absent)}")
        for s in steps:
            s["conclusion"] = "failure" if s["name"] in failing else s["conclusion"]
            s["name"] = (rename or {}).get(s["name"], s["name"])
        return steps

    def with_job(run_id, job_id, **fields):
        """{the run's jobs path: its recorded jobs, the job `job_id` given `fields`}."""
        b = jobs_of(run_id)
        set_job(b, job_id, **fields)
        return {jobs_path(run_id, 1): served(b)}

    def verdict_notes(job_id, rows=None, verdict=None):
        """A summary job's recorded annotations, its verdict notice (sami-checks verdict: verdict.json as sc.py summary
        writes it) given `rows`, or that notice's whole verdict.json `verdict`."""
        out = []
        for a in fx["responses"][ann_path(job_id)]:
            if a.get("title") == VERDICT_TITLE:
                v = verdict if verdict is not None else dict(json.loads(a["message"]))
                if verdict is None:
                    v["rows"] = dict(v["rows"], **(rows or {}))
                a = dict(a, message=json.dumps(v, separators=(",", ":")))
            out.append(a)
        return out

    identity_shape = next(a for a in fx["responses"][ann_path(PROOF_PLAN)] if a.get("title") == IDENTITY_TITLE)

    def ident(path, matrix=None, index=0, total=1):
        return {"job": path, "matrix": matrix, "index": index, "total": total}
    lost_runner = {"conclusion": "cancelled", "runner_id": 0, "runner_name": None, "steps": []}
    ran_ok = {"conclusion": "success", "runner_id": 1003200999, "runner_name": "GitHub Actions 1003200999", "steps": []}
    acq_notes = served(fx["responses"][ann_path(153754787481)])  # GitHub's annotations of a job no runner took
    acq, cons, failed, cancelled, passed = "acquisition", "consequence", "failed", "cancelled", "passed"
    leg1, leg3 = "platforms / macos / test head user 1", "platforms / macos / test head user 3"
    leg2, build_head = "platforms / macos / test head user 2", "platforms / macos / build head"
    report, summary, cache_prune = "platforms / report", "summary", "platforms / keep one cargo cache per platform"
    seed_macos, rust_macos = "build seed (macOS)", "rust tests macOS / Rust tests (bazel, macOS-only tests)"
    rust_linux = "rust tests / Rust tests (bazel)"
    plan_job, summary_job, report_job = 153726290569, 153766294915, 153766085239  # 49883823365 attempt 1's
    changelog_job, docs_job, tools_job, set_job_id = 153728351535, 153728350831, 153728350641, 153728354673
    seed_job, rust_macos_job, drift_job = 153728350492, 153728353680, 153728356071
    exit_2 = "Process completed with exit code 2."

    def quiet(lost=(), ran=(), summary_fields=None, summary_notes=None):
        """Overrides of 49883823365 attempt 1's jobs with each job but the plan and the summary skipped (no runner), the
        jobs `lost` lost their runner (their annotations GitHub's), the jobs `ran` ((id, name)) ran and passed, the
        summary's `summary_fields` set, and its annotations `summary_notes`."""
        b, out = jobs_of(49883823365), {}
        for j in b["jobs"]:
            if j["id"] not in (plan_job, summary_job):
                j.update(conclusion="skipped", runner_id=None, runner_name=None, steps=[])
        for i in lost:
            set_job(b, i, **lost_runner)
            out[ann_path(i)] = acq_notes
        for i, name in ran:
            set_job(b, i, name=name, **ran_ok)
        if summary_fields is not None:
            set_job(b, summary_job, **summary_fields)
        if summary_notes is not None:
            out[ann_path(summary_job)] = served(summary_notes)
        out[jobs_path(49883823365, 1)] = served(b)
        return out

    # 1. The recorded runs, as GitHub served them (fixtures/api.json) with their workflow files (fixtures/trees).
    #    49883823365: macOS legs 1 and 3 lost; the report exits 1 and the summary 2, for want of them. Leg 2 ran, needs
    #    no failed job (only build head, which passed), and keeps its attempt-1 result (its runner in attempt 2 is its
    #    attempt-1 one): the summary's macOS row reads UNKNOWN, and that does not stop the rerun.
    run_case("recorded: 49883823365 attempt 1, macOS legs 1 and 3 lost", 49883823365, 1, "rerun",
             {leg1: acq, leg3: acq, report: cons, summary: cons})
    # Its release cache prune needs release_binary, runs under `!cancelled()`, and passed: its conclusion is its verdict.
    run_case("recorded: Build sami branch 49882653842 attempt 1, the macOS release_binary leg lost", 49882653842, 1, "rerun",
             {"release_binary (macos-15, darwin-arm64, darwin-arm64)": acq, "Keep one release build cache per target": passed})
    # rust test listings needs rust tests (failed), so the rerun runs it again; it passed as a job, and the summary reads
    # its row, rust_test, FAIL.
    run_case("recorded: 49882653562 attempt 1, macOS leg 3 lost and rust tests failed on their own", 49882653562, 1, "none",
             {leg3: acq, rust_linux: failed, report: failed, summary: failed, "rust test listings, early against Bazel's": failed})
    run_case("recorded: 49810697136 attempt 1, a real failure and no loss", 49810697136, 1, "none",
             {rust_linux: failed, summary: failed})
    run_case("recorded: 49805025439 attempt 1, cancelled by a person (its annotation names who)", 49805025439, 1, "none",
             {build_head: cancelled, report: failed,
              "platforms / macos / test ${{ matrix.tree }} ${{ matrix.who }} ${{ matrix.leg }}": cancelled,
              cache_prune: cancelled, summary: failed})
    run_case("recorded: 49814906460 attempt 1, clean", 49814906460, 1, "none", {})
    run_case("recorded: 50096790793 attempt 1 (gvisor-absent's sc.py at f5408b3e), no loss", 50096790793, 1, "none",
             {summary: failed})
    run_case("recorded: 49883823365 attempt 2", 49883823365, 2, "none", {})
    # Only a run of sami-checks.yml or sami-build.yml is read (WATCHED): the workflow_run trigger names workflows by name,
    # which another file can share, and a call path is checked against the graph of the run's own file. 49883823365's jobs
    # as a run of platform-checks.yml (a standalone dispatch states platform-checks.yml:<job>) is unknown, naming the file.
    for other in (".github/workflows/platform-checks.yml", ".github/workflows/sami-checks.yml.disabled"):
        d = decide(dict(fx["runs"]["49883823365"], path=other), 1, api_from(), REPO, tree("0069aa56"))
        check(f"a run of {other}: decision", d.get("decision"), "unknown")
        check(f"a run of {other}: its reason names the file", other in str(d.get("reason")), True)
    # 2. The decisions this rule changes (Main's decisions, 2026-12-18), each with 2ed46bec's answer (that commit's own
    #    selftest pins it) and this rule's. 49888084102: build head lost, each leg ran no test for want of its archive, the
    #    report exits 1 and the summary 2. 2ed46bec read its report, which names two macOS runner images, and said none;
    #    the legs are run again, and attempt 2's report reads its images again. The lost seed: rust tests macOS ran cold
    #    and passed with both its steps unread, and the summary passed; its verdict, as sc.py at 0069aa56 wrote it for
    #    that state (fixtures/verdict-0069aa56-rust-macos.json; sc.py writes the same verdict with the steps read), reads
    #    rust_test_macos PASS, a Rust row's verdict being its job's conclusion. 2ed46bec read the units of that row and
    #    said none.
    with open(os.path.join(FIXTURES, "verdict-0069aa56-rust-macos.json"), encoding="utf-8") as f:
        rust_macos_verdict = json.load(f)
    seed_cold = quiet(lost=(seed_job,), ran=((153728350681, "build the tests"), (rust_macos_job, rust_macos)),
                      summary_fields=dict(ran_ok, runner_id=1003201947, runner_name="GitHub Actions 1003201947"),
                      summary_notes=verdict_notes(summary_job, verdict=rust_macos_verdict)[1:])
    check("the lost seed's summary notes are its verdict notice alone",
          [a.get("title") for a in json.loads(seed_cold[ann_path(summary_job)][0].split("\n\n", 1)[1])], [VERDICT_TITLE])
    for label, old, new, run_id, kinds, overrides in (
            ("49888084102 attempt 1, build head lost, its legs without an archive", "none", "rerun", 49888084102,
             {build_head: acq, leg1: cons, leg2: cons, leg3: cons, report: cons, summary: cons}, None),
            ("the macOS seed lost, rust tests macOS ran cold and passed, its steps unread, the summary passed", "none", "rerun",
             49883823365, {seed_macos: acq, rust_macos: passed, summary: passed}, seed_cold)):
        run_case(f"changed ({old} at 2ed46bec, {new} now): {label}", run_id, 1, new, kinds, overrides=overrides)
    run_case("the macOS seed lost, rust tests macOS ran cold and passed, the summary reads rust_test_macos UNKNOWN", 49883823365, 1,
             "none", {seed_macos: acq, rust_macos: failed, summary: passed},
             overrides=dict(seed_cold, **{ann_path(summary_job): served(verdict_notes(summary_job, verdict=dict(
                 rust_macos_verdict, rows=dict(rust_macos_verdict["rows"], rust_test_macos="UNKNOWN")))[1:])}))
    # 3. One case per rule, each red with that rule taken out (the mutation run).
    # A loss is a runner-less job GitHub's annotation names: the runner fields alone are a person's cancel too.
    run_case("macOS leg 1 cancelled by a person before it had a runner (49805025439's annotation), leg 3 lost", 49883823365, 1,
             "none", {leg1: cancelled, leg3: acq, report: cons, summary: cons},
             overrides={ann_path(153754787481): served(fx["responses"][ann_path(153448615148)])})
    # Only attempt 1 is rerun: attempt 2 given attempt 1's jobs and losses.
    run_case("attempt 2 with attempt 1's jobs and losses", 49883823365, 2, "none", {},
             overrides={jobs_path(49883823365, 2): served(jobs_of(49883823365))})
    # A job the rerun runs again that was cancelled after it ran blocks it (a person, a timeout).
    run_case("macOS legs lost + the summary cancelled after it ran", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: cancelled},
             overrides=with_job(49883823365, summary_job, conclusion="cancelled"))
    # A judge counts only by its contract: its judging step alone, with its exit for a missing input alone.
    run_case("macOS legs lost + the summary exits 1 (a fault it found)", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: failed},
             overrides={ann_path(summary_job): served(said("Process completed with exit code 1.")
                                                      + verdict_notes(summary_job)[1:])})
    run_case("macOS legs lost + the summary exits 2 and names a command its step let fail", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: failed},
             overrides={ann_path(summary_job): served(said(exit_2, "sc.py rust-findings failed, so the Rust rows' findings "
                                                           "were not compared with the previous cut's") + verdict_notes(summary_job)[1:])})
    checkout = "Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
    run_case("macOS legs lost + the summary failed in its checkout and its Summary step", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: failed},
             overrides=with_job(49883823365, summary_job, steps=steps_of(49883823365, summary_job, checkout)))
    run_case("macOS legs lost + the summary's judging step renamed", 49883823365, 1, "unknown",
             {leg1: acq, leg3: acq, report: failed, summary: "unknown"},
             overrides=with_job(49883823365, summary_job, steps=steps_of(49883823365, summary_job, rename={"Summary": "Judge"})))
    run_case("macOS legs lost + the report's errors say more than its exit", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: cons},
             overrides={ann_path(report_job): served(said("Process completed with exit code 1.", "the verdicts could not be written"))})
    run_case("macOS legs lost + the report failed in its verdicts and in another step", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: cons},
             overrides=with_job(49883823365, report_job, steps=steps_of(49883823365, report_job, "Verdicts", "Scan the report")))
    # The report's exit 1 is its exit on a real failure too: it counts only beside a summary that read its verdicts and
    # exited 2. Here the summary passed (constructed).
    summary_passed = jobs_of(49883823365)
    set_job(summary_passed, summary_job, conclusion="success",
            steps=[dict(s, conclusion="success") for s in steps_of(49883823365, summary_job)])
    run_case("macOS legs lost + the report exits 1 + the summary passed", 49883823365, 1, "none",
             {leg1: acq, leg3: acq, report: failed, summary: passed},
             overrides={jobs_path(49883823365, 1): served(summary_passed),
                        ann_path(summary_job): served(verdict_notes(summary_job, {"macos": "PASS"})[1:])})
    # A leg counts only when it failed in Tests alone with leg.sh's missing-archive error as an annotation of its own.
    run_case("build head lost + a head leg failed with another error of leg.sh's", 49888084102, 1, "none",
             {build_head: acq, leg1: cons, leg2: failed, leg3: cons, report: cons, summary: cons},
             overrides={ann_path(153755267593): served(said("Process completed with exit code 1.", "cargo-nextest is not installed"))})
    run_case("build head lost + a leg's annotation only quotes the missing-archive error", 49888084102, 1, "none",
             {build_head: acq, leg1: cons, leg2: failed, leg3: cons, report: cons, summary: cons},
             overrides={ann_path(153755267593): served(said(
                 "Process completed with exit code 1.", "a test printed: no archive of head: its build failed or did not run"))})
    run_case("build head lost + a no-archive leg whose results scan also failed", 49888084102, 1, "none",
             {build_head: acq, leg1: cons, leg2: failed, leg3: cons, report: cons, summary: cons},
             overrides=with_job(49888084102, 153755267593, steps=steps_of(49888084102, 153755267593, "Tests", "Scan the results")))
    run_case("build head lost + a leg's Tests step renamed", 49888084102, 1, "unknown",
             {build_head: acq, leg1: cons, leg2: "unknown", leg3: cons, report: cons, summary: cons},
             overrides=with_job(49888084102, 153755267593, steps=steps_of(49888084102, 153755267593, rename={"Tests": "Test"})))
    # A consequence needs a job no identity accounts for: a leg whose build ran and passed failed on its own, even with
    # leg.sh's no-archive error. 49888084102 with build head run and passed, and the macOS seed lost instead (constructed):
    # the legs need only jobs that ran and passed.
    built = jobs_of(49888084102)
    head_id = next(j["id"] for j in built["jobs"] if j["name"] == build_head)
    seed_49888 = next(j["id"] for j in built["jobs"] if j["name"] == seed_macos)
    set_job(built, head_id, **ran_ok)
    set_job(built, seed_49888, **lost_runner)
    run_case("the macOS seed lost + build head ran and passed + the legs failed for want of an archive", 49888084102, 1, "none",
             {seed_macos: acq, leg1: failed, leg2: failed, leg3: failed, report: failed, summary: failed},
             overrides={jobs_path(49888084102, 1): served(built), ann_path(seed_49888): acq_notes},
             idents={head_id: ident(f"{S}:platforms>{P}:macos>{PP}:build", {"tree": "head"})})
    # The same clause for a judge: a judge's failure is excused only by a node it needs that lost its runner, never by one
    # that ran nothing or was skipped (round 17, GPT's P1). GPT's replay: the docs job lost its runner, every macOS job ran
    # and passed, and the report exited 1 because it lacked the passing build's record (pc.py checks build records apart
    # from test verdicts), beside the summary's exit 2. The report needs the windows and ubuntu jobs, which ran nothing
    # (their calls' `if:` was false), and docs, whose `if:` could have kept it from running, is no node the report
    # needs: none. a885248d read it rerun. The macOS seed lost with the same judges reads none too (rerun at a885248d,
    # none at 4bd37350): the seed's job has an `if:`, so its node is no proven loss.
    every_macos = jobs_of(49883823365)
    for i in (153754787481, 153754787534):
        set_job(every_macos, i, **ran_ok)
    for lost_one, name in ((docs_job, "rustdoc intra-doc links"), (seed_job, seed_macos)):
        b = json.loads(json.dumps(every_macos))
        set_job(b, lost_one, **lost_runner)
        run_case(f"{name} lost + every macOS job ran and passed + the report exits 1 beside the summary's 2", 49883823365, 1,
                 "none", {name: acq, report: failed, summary: failed},
                 overrides={jobs_path(49883823365, 1): served(b), ann_path(lost_one): acq_notes})
    # Round 18's reviews of 56d9baa9: a loss the plan scheduled is proven by what the plan recorded, never by a node that
    # ran nothing. A job whose `if:` holds a status function (`!cancelled()`, `always()`) is one GitHub had to start once
    # its call was entered, whatever its needs did; a call or a job gated on the plan's outputs is started when the plan's
    # notices decide its `if:` true. Each of these read none at 56d9baa9.
    sami_plan_job = plan_job
    platform_plan = next(j for j, v in recorded_idents.items() if v["job"] == f"{S}:platforms>{P}:plan"
                         and j in {x["id"] for x in jobs_of(49883823365)["jobs"]})
    build_head_job = next(j for j, v in recorded_idents.items() if v["job"] == f"{S}:platforms>{P}:macos>{PP}:build"
                          and j in {x["id"] for x in jobs_of(49883823365)["jobs"]})

    def sami_plan_note(jobs, seed="none", seed_control="false"):
        return dict(identity_shape, title=SAMI_PLAN_TITLE, message=json.dumps(
            {"jobs": list(jobs), "seed": seed, "seed_control": seed_control}, separators=(",", ":")))
    legs_note = dict(identity_shape, title=PLAN_LEGS_TITLE, message='[["macos","head","user",1,3]]')
    # The real run (Claude): 49866537291 lost all three macOS legs and nothing else; the report exits 1 and the summary
    # 2. The legs' `if:` is `${{ !cancelled() }}`, and build head ran in their call. rerun at a885248d, none at 56d9baa9.
    run_case("changed (none at 56d9baa9, rerun now): recorded 49866537291 attempt 1, every macOS leg lost", 49866537291, 1,
             "rerun", {leg1: acq, leg2: acq, leg3: acq, report: cons, summary: cons})
    # GPT: 49883823365 with leg 2 lost too.
    every_leg = jobs_of(49883823365)
    set_job(every_leg, 153754787479, **lost_runner)
    run_case("49883823365 with all three macOS legs lost", 49883823365, 1, "rerun",
             {leg1: acq, leg2: acq, leg3: acq, report: cons, summary: cons},
             overrides={jobs_path(49883823365, 1): served(every_leg), ann_path(153754787479): acq_notes})
    # GPT: the macOS build and every leg lost inside the enabled call: no job of the call ran, so the call is entered
    # only by its `if:` (inputs.head != '' && needs.plan.outputs.legs_macos != '[]'), which the platform plan's notice
    # of its legs decides. With the notice: rerun; without it (no plan notice in the run): none, the class that stays.
    whole_call = json.loads(json.dumps(every_leg))
    set_job(whole_call, build_head_job, **lost_runner)
    for label, notes, want, kinds in (
            ("its plan lists the macOS legs", [legs_note], "rerun", cons),
            ("its plan wrote no notice of its legs", [], "none", failed)):
        run_case(f"49883823365 with the macOS build head and all three legs lost + {label}", 49883823365, 1, want,
                 {build_head: acq, leg1: acq, leg2: acq, leg3: acq, report: kinds, summary: kinds},
                 overrides={jobs_path(49883823365, 1): served(whole_call), ann_path(153754787479): acq_notes,
                            ann_path(build_head_job): acq_notes, ann_path(platform_plan): served(notes)})
    # GPT: a docs-only dispatch with the docs runner lost: docs' `if:` is contains(fromJSON(needs.plan.outputs.jobs),
    # 'docs'), which sami's plan notice decides. With the notice: rerun; without it: none.
    docs_only = quiet(lost=(docs_job,))
    for label, notes, want, kind in (
            ("its plan lists docs", [sami_plan_note(("docs", "summary"))], "rerun", cons),
            ("its plan does not list docs", [sami_plan_note(("summary",))], "none", failed),
            ("its plan wrote no notice of its jobs", [], "none", failed)):
        run_case(f"a docs-only dispatch, the docs job lost + {label}", 49883823365, 1, want,
                 {"rustdoc intra-doc links": acq, summary: kind},
                 overrides=dict(docs_only, **{ann_path(sami_plan_job): served(
                     fx["responses"][ann_path(sami_plan_job)] + notes if ann_path(sami_plan_job) in fx["responses"] else notes)}))
    # A status function lifts the implicit success() of the needs: the platform report (`always() && inputs.head != ''
    # && needs.plan.result == 'success'`) lost its runner while it needs the windows and ubuntu jobs, which ran nothing,
    # and every macOS job ran and passed; the summary exits 2. With the platform plan's notice the report is a proven
    # loss and the summary its consequence: rerun.
    report_lost = json.loads(json.dumps(every_macos))
    set_job(report_lost, report_job, **lost_runner)
    run_case("every macOS job ran and passed + the report lost + its plan lists the macOS legs", 49883823365, 1, "rerun",
             {report: acq, summary: cons},
             overrides={jobs_path(49883823365, 1): served(report_lost), ann_path(report_job): acq_notes,
                        ann_path(platform_plan): served([legs_note])})
    # An `if:` that holds || is not decided (gate_value reads an && chain only).
    check("an if: with || is undecided", gate_value("${{ always() || github.event_name == 'push' }}", f"{S}:docs",
                                                  lambda term, scope: True)[0], None)
    check("an if: of decided && terms is decided", gate_value("${{ always() && github.event_name == 'push' }}", f"{S}:docs",
                                                            lambda term, scope: True), (True, True))
    # The round-17 negative stays: docs lost with every macOS job run and passed and the report's exit 1, now with sami's
    # plan notice listing docs (so docs is a proven loss): the report needs no node that lost a runner, so none.
    b = json.loads(json.dumps(every_macos))
    set_job(b, docs_job, **lost_runner)
    run_case("docs lost (its plan lists it) + every macOS job ran and passed + the report exits 1 beside the summary's 2",
             49883823365, 1, "none", {"rustdoc intra-doc links": acq, report: failed, summary: cons},
             overrides={jobs_path(49883823365, 1): served(b), ann_path(docs_job): acq_notes,
                        ann_path(sami_plan_job): served([sami_plan_note(("docs", "platforms", "summary"))])})
    # Round 19's reviews of a09384da: each term gate_value decides has a case that fails when the term is broken toward
    # True (the direction that excuses a judge), and GitHub's case-insensitive comparisons are followed.
    ts_small_job, rust_linux_job = 153728352466, 153728353076

    def grown_tree(wf, text, fn):
        """fn(a copy of 0069aa56's tree with `text` appended to its workflow file `wf`)."""
        grown = tempfile.mkdtemp()
        try:
            shutil.copytree(tree("0069aa56"), grown, dirs_exist_ok=True)
            with open(os.path.join(grown, ".github", "workflows", wf), "a", encoding="utf-8") as f:
                f.write(text)
            return fn(grown)
        finally:
            shutil.rmtree(grown)

    def plan_only(lost, notes, ran=()):
        over = quiet(lost=lost, ran=ran)
        over[ann_path(sami_plan_job)] = served(notes)
        return over
    # GPT: a case only GitHub's case-insensitive == decides. The Windows call's condition reads `github.event_name !=
    # 'WORKFLOW_DISPATCH'` (the run's event is workflow_dispatch, so GitHub skips the call); docs lost, every macOS job ran
    # and passed, the report exits 1. The skipped Windows jobs are no loss: none. (rerun at a09384da.)
    def windows_by_event(t):
        wf = os.path.join(t, ".github", "workflows", "platform-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        old = "    if: inputs.head != '' && needs.plan.outputs.legs_windows != '[]'\n"
        check("the Windows call's condition opens once", text.count(old), 1)
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace(old, "    if: inputs.head != '' && github.event_name != 'WORKFLOW_DISPATCH'\n"))
        return t
    b = json.loads(json.dumps(every_macos))
    set_job(b, docs_job, **lost_runner)
    grown_tree("platform-checks.yml", "", lambda t: run_case(
        "docs lost + every macOS job passed + the report exits 1 + the Windows call gated on github.event_name != "
        "'WORKFLOW_DISPATCH'", 49883823365, 1, "none", {"rustdoc intra-doc links": acq, report: failed, summary: failed},
        tree_dir=windows_by_event(t), overrides={jobs_path(49883823365, 1): served(b), ann_path(docs_job): acq_notes,
                                                 ann_path(platform_plan): served([legs_note])}))
    # GPT: a skipped optional seed does not keep a called job from starting: the rust-test call (`!cancelled() && ...`)
    # runs with build seed (Linux) skipped under seed=auto, and sami-rust-test.yml's rust_test needs nothing of its own.
    # The Rust runner lost, the summary exits 2: rerun. (none at a09384da, which applied the call's needs to the job.)
    run_case("seed=auto + the Linux Rust runner lost + the summary exits 2", 49883823365, 1, "rerun",
             {"rust tests": acq, summary: cons},
             overrides=plan_only((rust_linux_job,), [sami_plan_note(("rust-test",), seed="auto")]))
    # X2: needs.<job>.result is True only when every node of that job passed. ts-small lost (it reads
    # needs.natives.result == 'success'), the host addon job not enabled: none.
    run_case("TypeScript suites lost + the host addon not enabled + the summary exits 2", 49883823365, 1, "none",
             {"TypeScript suites": acq, summary: failed},
             overrides=plan_only((ts_small_job,), [sami_plan_note(("ts-small",))]))
    # X3: the seed terms read the notice's seed. The macOS seed lost: with seed=auto none; with seed=build rerun; with
    # seed=Build (GitHub's == ignores case) rerun.
    for seed, want, kind in (("auto", "none", failed), ("build", "rerun", cons), ("Build", "rerun", cons)):
        run_case(f"seed={seed} + the macOS seed lost + the summary exits 2", 49883823365, 1, want, {seed_macos: acq, summary: kind},
                 overrides=plan_only((seed_job,), [sami_plan_note(("seed-macos",), seed=seed)]))
    # GitHub's contains() ignores case too: the plan lists DOCS, docs lost: rerun.
    run_case("the plan lists DOCS + the docs job lost + the summary exits 2", 49883823365, 1, "rerun",
             {"rustdoc intra-doc links": acq, summary: cons}, overrides=plan_only((docs_job,), [sami_plan_note(("DOCS",))]))
    # X4: inputs.head != '' is True only by the legs notice. The report lost, every macOS job passed, no legs notice:
    # none (with the notice: rerun, above).
    run_case("every macOS job ran and passed + the report lost + its plan wrote no notice of its legs", 49883823365, 1, "none",
             {report: acq, summary: failed},
             overrides={jobs_path(49883823365, 1): served(report_lost), ann_path(report_job): acq_notes})
    # X6 and P3-1: a called file's inputs.job is read from its call job's `with: job:`. Linux Rust ran and passed under the
    # rust-test call (with: job: linux), docs lost (not enabled), the summary exits 2: rust_test_macos of that call is no
    # loss: none. And under a new call rust-test-extra (with: job: linux), which CANNOT_RUN does not know: none.
    rust_linux_ran = {rust_linux_job: ident(f"{S}:rust-test>{RT}:rust_test")}
    run_case("Linux Rust ran and passed + docs lost (not enabled) + the summary exits 2", 49883823365, 1, "none",
             {"rustdoc intra-doc links": acq, summary: failed, "rust tests": failed},
             overrides=plan_only((docs_job,), [sami_plan_note(("rust-test",))], ran=((rust_linux_job, "rust tests"),)),
             idents=rust_linux_ran)
    def summary_needs(t, *jobs):
        """Add `jobs` to the summary's needs in the grown tree `t`; return t."""
        wf = os.path.join(t, ".github", "workflows", "sami-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        head = "  summary:\n    name: summary\n    needs:\n"
        check("the summary's needs list opens once", text.count(head), 1)
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace(head, head + "".join(f"      - {j}\n" for j in jobs)))
        return t
    # The summary needs rust-test-extra, so a false loss under it would excuse the summary's exit 2 (Claude, round 20:
    # without that, a09384da's CANNOT_RUN rule passed this case).
    grown_tree("sami-checks.yml", "  rust-test-extra:\n    needs: plan\n    uses: ./.github/workflows/sami-rust-test.yml\n"
              "    if: contains(fromJSON(needs.plan.outputs.jobs), 'rust-test-extra')\n    with:\n      job: linux\n",
              lambda t: summary_needs(t, "rust-test-extra") and run_case(
                  "a new call rust-test-extra (with: job: linux), its Linux Rust ran and passed + docs lost + the summary exits 2",
                  49883823365, 1, "none", {"rustdoc intra-doc links": acq, summary: failed}, tree_dir=t,
                  overrides=plan_only((docs_job,), [sami_plan_note(("rust-test-extra",))], ran=((rust_linux_job, "rust tests"),)),
                  idents={rust_linux_job: ident(f"{S}:rust-test-extra>{RT}:rust_test")}))
    # X9: a plan notice is read only from a plan that ran once. Two jobs state the plan (0 and 1 of 2), the first wrote
    # a notice listing docs, docs lost: none.
    run_case("two jobs state the plan + its notice lists docs + docs lost", 49883823365, 1, "none",
             {"rustdoc intra-doc links": acq, summary: failed},
             overrides=plan_only((docs_job,), [sami_plan_note(("docs",))], ran=((tools_job, "plan"),)),
             idents={sami_plan_job: ident(f"{S}:plan", None, 0, 2), tools_job: ident(f"{S}:plan", None, 1, 2)})
    # X10: sami's plan notice must be exactly one. Two notices listing docs, docs lost: none.
    run_case("the plan wrote two notices listing docs + docs lost", 49883823365, 1, "none",
             {"rustdoc intra-doc links": acq, summary: failed},
             overrides=plan_only((docs_job,), [sami_plan_note(("docs",)), sami_plan_note(("docs",))]))
    # X8: legs_<platform> != '[]' is decided only by the platform plan's notice. A Windows call gated on that term alone,
    # no notice, docs lost, every macOS job passed, the report exits 1: the call is not entered: none.
    def windows_by_legs(t):
        wf = os.path.join(t, ".github", "workflows", "platform-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        old = "    if: inputs.head != '' && needs.plan.outputs.legs_windows != '[]'\n"
        check("the Windows call's condition opens once", text.count(old), 1)
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace(old, "    if: needs.plan.outputs.legs_windows != '[]'\n"))
        return t
    grown_tree("platform-checks.yml", "", lambda t: run_case(
        "docs lost + every macOS job passed + the report exits 1 + the Windows call gated on its legs alone, no notice",
        49883823365, 1, "none", {"rustdoc intra-doc links": acq, report: failed, summary: failed}, tree_dir=windows_by_legs(t),
        overrides={jobs_path(49883823365, 1): served(b), ann_path(docs_job): acq_notes}))
    # X1: needs.<job>.result == 'success' is True only when every node of that job passed. 49883823365 with a job probe
    # (`!cancelled() && needs.platforms.result == 'success'`, where the platforms call holds failed and lost jobs) that the
    # summary needs: probe is no loss, and the recorded run still reads rerun.
    def probe_platforms(t):
        wf = os.path.join(t, ".github", "workflows", "sami-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        head = "  summary:\n    name: summary\n    needs:\n"
        check("the summary's needs list opens once", text.count(head), 1)
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace(head, head + "      - probe\n") + "  probe:\n    needs:\n      - plan\n      - platforms\n"
                    "    if: ${{ !cancelled() && needs.platforms.result == 'success' }}\n")
        return t
    grown_tree("sami-checks.yml", "", lambda t: run_case(
        "49883823365 + a job probe on needs.platforms.result == 'success' that the summary needs", 49883823365, 1, "rerun",
        {leg1: acq, leg3: acq, report: cons, summary: cons}, tree_dir=probe_platforms(t)))
    # Every comparison of a string from the run is decided only between plain ASCII strings (Claude, round 21). GitHub
    # compares strings with .NET's String.Equals(l, r, StringComparison.OrdinalIgnoreCase) (actions/runner 55f52e57,
    # src/Sdk/DTExpressions2/Expressions2/EvaluationResult.cs:256), whose case table outside ASCII is not Python's
    # lower(). A probe of that call on .NET 8.0.22 (round 23) read 's\u212aip-forms' (the Kelvin sign) == 'skip-forms' False,
    # where lower() makes them equal; ς == σ True, where lower() keeps them apart; 'falſe' == 'false' and
    # 'workflow_diſpatch' == 'WORKFLOW_DISPATCH' False, as lower() has them too; the ASCII pairs True. The decider models
    # no such table: any comparison with a side that is not plain ASCII is undecided. One case per comparison, each
    # reading none, and each failing with its check removed: contains() with the plan's jobs entry 's\u212aip-forms' (the
    # Kelvin sign, where Python and GitHub disagree) and skip-forms lost reads rerun so; ASCII "skip-forms" is the control.
    skip_job, skip_name = 153728350308, "skip prints the summary reads"
    for entry, want, kind in (("skip-forms", "rerun", cons), ("s\u212aip-forms", "none", failed)):
        run_case(f"the plan's jobs entry {entry!r} + skip-forms lost + the summary exits 2", 49883823365, 1, want,
                 {skip_name: acq, summary: kind}, overrides=plan_only((skip_job,), [sami_plan_note((entry,))]))
    # The seed terms: seed-macos gated on `needs.plan.outputs.seed_control != 'false'`, the plan's seed_control "falſe"
    # (Python and GitHub agree the two differ, so the gate opens: undecided is the policy, not a disagreement), the macOS
    # seed lost: none; with the check removed, rerun. "true" is the control.
    def seed_control_gate(t):
        wf = os.path.join(t, ".github", "workflows", "sami-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        old = "contains(fromJSON(needs.plan.outputs.jobs), 'seed-macos') && needs.plan.outputs.seed == 'build' }}"
        assert text.count(old) == 1, old
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace(old, old.replace("needs.plan.outputs.seed == 'build'", "needs.plan.outputs.seed_control != 'false'")))
        return t
    for value, want, kind in (("true", "rerun", cons), ("fal\u017fe", "none", failed)):
        grown_tree("sami-checks.yml", "", lambda t: run_case(
            f"seed-macos gated on seed_control != 'false', seed_control {value!r} + the macOS seed lost + the summary exits 2",
            49883823365, 1, want, {seed_macos: acq, summary: kind}, tree_dir=seed_control_gate(t),
            overrides=plan_only((seed_job,), [sami_plan_note(("seed-macos",), seed_control=value)])))
    # The event term: the Windows call gated on `github.event_name != 'WORKFLOW_DISPATCH'` (above), the run's event
    # "workflow_diſpatch" (Python and GitHub agree it differs, so the call opens; undecided is the policy): the skipped
    # Windows jobs are no proven loss: none. With the check removed the call is entered, its skipped jobs count as
    # started, and the count of records trips: unknown, not rerun. The ASCII control is the case above, which reads none.
    b = json.loads(json.dumps(every_macos))
    set_job(b, docs_job, **lost_runner)
    grown_tree("platform-checks.yml", "", lambda t: run_case(
        "the Windows call gated on github.event_name != 'WORKFLOW_DISPATCH', the run's event 'workflow_di\u017fpatch' + docs "
        "lost + every macOS job passed + the report exits 1", 49883823365, 1, "none",
        {"rustdoc intra-doc links": acq, report: failed, summary: failed}, tree_dir=windows_by_event(t),
        run_fields={"event": "workflow_di\u017fpatch"}, overrides={jobs_path(49883823365, 1): served(b), ann_path(docs_job): acq_notes,
                                                                ann_path(platform_plan): served([legs_note])}))
    # A call input is decided only from a literal ASCII value: GitHub's OrdinalIgnoreCase has ς and σ equal (the probe
    # above; Python's lower() keeps them apart), and an expression in `with:` has no value here. A called file whose
    # job reads `inputs.job != '<v>'`, called with `job: ς` against 'σ', or with an expression against 'linux', that the
    # summary needs; docs lost (not enabled), the summary exits 2: none.
    def called_with(t, name, value, cond):
        with open(os.path.join(t, ".github", "workflows", f"{name}.yml"), "w", encoding="utf-8") as f:
            f.write(f"on:\n  workflow_call:\n    inputs:\n      job:\n        type: string\njobs:\n  only:\n    name: only\n    if: {cond}\n")
        with open(os.path.join(t, ".github", "workflows", "sami-checks.yml"), "a", encoding="utf-8") as f:
            f.write(f"  {name}:\n    needs: plan\n    uses: ./.github/workflows/{name}.yml\n"
                    f"    if: contains(fromJSON(needs.plan.outputs.jobs), '{name}')\n    with:\n      job: {value}\n")
        return summary_needs(t, name)
    for name, value, cond in (("greek", "ς", "inputs.job != 'σ'"), ("exprcall", "${{ needs.plan.outputs.seed }}", "inputs.job != 'linux'")):
        grown_tree("sami-checks.yml", "", lambda t: run_case(
            f"a call {name} (with: job: {value}) whose job reads {cond}, the summary needs it + docs lost + the summary exits 2",
            49883823365, 1, "none", {"rustdoc intra-doc links": acq, summary: failed}, tree_dir=called_with(t, name, value, cond),
            overrides=plan_only((docs_job,), [sami_plan_note((name,))])))
    # A failed matrix node's missing entries take failed jobs that state no identity too (GPT, round 20): 49888084102
    # with its three no-archive legs stating a total of four, and only the lost build without an identity: UNKNOWN.
    run_case("49888084102 with its three no-archive legs stating a total of four", 49888084102, 1, "unknown", None,
             idents={j: dict(v, total=4) for j, v in recorded_idents.items()
                     if v["job"] == f"{S}:platforms>{P}:macos>{PP}:legs" and j in {x["id"] for x in jobs_of(49888084102)["jobs"]}})
    # P3-2: every lost node takes a failed job that states no identity. The plan lists docs and changelog, and only docs
    # failed: the model says two jobs started that never ran, one record shows: UNKNOWN. (rerun at a09384da.)
    run_case("the plan lists docs and changelog + only the docs job lost", 49883823365, 1, "unknown", None,
             overrides=plan_only((docs_job,), [sami_plan_note(("docs", "changelog"))]))
    # A job whose conclusion is its verdict passed by it: the platforms' cache prune, which needs the lost legs.
    run_case("macOS legs lost + the cache prune ran and passed", 49883823365, 1, "rerun",
             {leg1: acq, leg3: acq, report: cons, summary: cons, cache_prune: passed},
             overrides=with_job(49883823365, 153766089077, **ran_ok))
    # A job of ROWS_OF passes as a job whatever its tests did: it passed only by the summary's verdict of its rows. The
    # reference tools lost; pi-shell set runner 1 still ran (it needs tools, under `!cancelled()`) and passed; the
    # summary exits 2 (constructed).
    def tools_case(label, want, set_kind, rows=None, verdict=None, notes=None):
        summary_notes = notes if notes is not None else verdict_notes(summary_job, rows, verdict)
        run_case(f"reference tools lost + pi-shell set runner 1 ran and passed + {label}", 49883823365, 1, want,
                 {"reference tools": acq, "pi-shell set runner 1": set_kind, summary: failed},
                 overrides=quiet(lost=(tools_job,), ran=((set_job_id, "pi-shell set runner 1"),), summary_notes=summary_notes))
    set_pass = {"set-runner": "PASS", "skipforms": "PASS"}
    tools_case("the summary reads set-runner and skipforms PASS", "none", passed, set_pass)
    tools_case("the summary reads set-runner UNKNOWN", "none", failed, {"set-runner": "UNKNOWN", "skipforms": "PASS"})
    tools_case("the summary reads set-runner PASS and set-root FAIL", "none", failed, dict(set_pass, **{"set-root": "FAIL"}))
    tools_case("the summary reads skipforms KNOWN", "none", failed, {"set-runner": "PASS", "skipforms": "KNOWN"})
    tools_case("the summary ran none of its rows", "none", failed)
    no_lib4 = dict(json.loads(next(a["message"] for a in verdict_notes(summary_job, set_pass) if a.get("title") == VERDICT_TITLE)))
    del no_lib4["rows"]["lib4"]
    tools_case("the summary's verdict has no row lib4", "unknown", "unknown", verdict=no_lib4)
    tools_case("the summary wrote no verdict notice", "unknown", "unknown", notes=verdict_notes(summary_job)[:1])
    tools_case("the summary's verdict notice is cut short", "unknown", "unknown",
               notes=[dict(a, message=a["message"][:200]) for a in verdict_notes(summary_job, set_pass)])
    tools_case("the summary wrote two verdict notices", "unknown", "unknown",
               notes=verdict_notes(summary_job, set_pass) + verdict_notes(summary_job, set_pass)[1:])
    other_notice = dict(verdict_notes(summary_job)[1], title="sami-checks previous cut", message="read the previous cut's report")
    tools_case("the summary also wrote a notice of another title", "none", passed,
               notes=verdict_notes(summary_job, set_pass) + [other_notice])
    def named(d, name, node):
        return any(node in str(j["detail"]) for j in (d or {}).get("jobs", []) if j["name"] == name)

    # A sami checks job in neither ROWS_OF nor BY_CONCLUSION is not taken by its conclusion (both reviews of ecc540a2, P1):
    # the jobs live on sami and these lists on main, so a producer added there is unknown here until it is listed. Claude's
    # shape: a job newprod (needs plan and tools) in a copy of 0069aa56's sami-checks.yml; reference tools lost; newprod
    # ran and passed as a job; the summary exits 2. ecc540a2 read it rerun.
    newprod_tree = tempfile.mkdtemp()
    try:
        shutil.copytree(tree("0069aa56"), newprod_tree, dirs_exist_ok=True)
        with open(os.path.join(newprod_tree, ".github", "workflows", "sami-checks.yml"), "a", encoding="utf-8") as f:
            f.write("  newprod:\n    needs: [plan, tools]\n")
        check("the copy's sami-checks.yml has the job newprod", "newprod" in workflow_jobs(newprod_tree, SAMI_CHECKS), True)
        d = run_case("reference tools lost + a job in neither list (newprod) ran and passed", 49883823365, 1, "unknown",
                     {"reference tools": acq, "newprod": "unknown", summary: failed}, tree_dir=newprod_tree,
                     overrides=quiet(lost=(tools_job,), ran=((153728349427, "newprod"),),
                                     summary_notes=verdict_notes(summary_job, set_pass)),
                     idents={153728349427: ident(f"{S}:newprod")})
        check("a job in neither list: its detail names it", named(d, "newprod", f"{S}:newprod"), True)
    finally:
        shutil.rmtree(newprod_tree)
    # A platform test leg the rerun runs again is read by its platform's row, which reads the head tree and the runner's
    # user only (its stated matrix's tree and who). Build head lost; a fourth leg ran and passed (constructed).
    macos_legs = f"{S}:platforms>{P}:macos>{PP}:legs"
    in_49888084102 = {j["id"] for j in jobs_of(49888084102)["jobs"]}
    legs_of_49888084102 = sorted((j for j, v in recorded_idents.items() if v["job"] == macos_legs and j in in_49888084102),
                                 key=lambda j: recorded_idents[j]["index"])

    # It is read by that row only when the report read it: the plan of its own call lists it in its notice of the legs
    # the report reads (PLAN_LEGS_TITLE; round 17, GPT's P2: a leg outside needs.plan.outputs.legs, which pc.py report
    # never opens, read PASS by the macOS row at a885248d).
    plan_49888084102 = 153742081163

    def plan_note(*runs):
        return dict(identity_shape, title=PLAN_LEGS_TITLE, message=json.dumps([list(r) for r in runs], separators=(",", ":")))

    def extra_leg(name, macos, *runs):
        b = jobs_of(49888084102)
        like = next(j for j in b["jobs"] if j["id"] == 153755267593)
        b["jobs"].append(dict(like, id=9000000004, name=name, **dict(ran_ok, steps=[dict(s, conclusion="success") for s in like["steps"]])))
        b["total_count"] += 1
        over = {jobs_path(49888084102, 1): served(b), ann_path(153756890204): served(verdict_notes(153756890204, {"macos": macos}))}
        if runs:
            over[ann_path(plan_49888084102)] = served([plan_note(*runs)])
        return over

    def four_legs(name):
        tree_, who, leg = name.rsplit(" ", 3)[-3:]
        out = {j: dict(recorded_idents[j], total=4) for j in legs_of_49888084102}
        out[9000000004] = ident(macos_legs, {"platform": "macos", "tree": tree_, "who": who, "leg": int(leg)}, 3, 4)
        return out
    no_archive = {build_head: acq, leg1: cons, leg2: cons, leg3: cons, report: cons, summary: cons}
    leg4 = "platforms / macos / test head user 4"
    for label, want, kind, macos, runs in (
            ("the plan lists legs 1 to 4, macOS PASS", "rerun", passed, "PASS", (("macos", "head", "user", 1, 4),)),
            ("the plan lists legs 1 to 4, macOS UNKNOWN", "none", failed, "UNKNOWN", (("macos", "head", "user", 1, 4),)),
            ("the plan lists legs 1 to 3 only, macOS PASS", "unknown", "unknown", "PASS", (("macos", "head", "user", 1, 3),)),
            ("the plan lists legs 1 to 4 of another user, macOS PASS", "unknown", "unknown", "PASS", (("macos", "head", "root", 1, 4),)),
            ("the plan's notice is missing, macOS PASS", "unknown", "unknown", "PASS", ())):
        d = run_case(f"build head lost + leg 4 of the head tree and the runner's user ran and passed + {label}", 49888084102, 1,
                     want, dict(no_archive, **{leg4: kind}), overrides=extra_leg(leg4, macos, *runs), idents=four_legs(leg4))
        if kind == "unknown":
            check(f"leg 4 + {label}: its detail says why", named(d, leg4, "plan"), True)
    run_case("build head lost + a root leg ran and passed, macOS PASS (no row reads a root leg)", 49888084102, 1, "none",
             dict(no_archive, **{"platforms / macos / test head root 1": failed}),
             overrides=extra_leg("platforms / macos / test head root 1", "PASS", ("macos", "head", "user", 1, 3), ("macos", "head", "root", 1, 1)),
             idents=four_legs("platforms / macos / test head root 1"))
    # A job inside the platforms call is classified by its own file and job (both reviews of a89e7fe4, P1), so a job added
    # to platform-checks.yml or platform-checks-platform.yml on sami is unknown until it is listed. GPT's shape: 49883823365
    # with a job newprod (needs plan and macos) in a copy of 0069aa56's platform-checks.yml, which ran after the lost macOS
    # legs; Claude's: 49888084102 with a job doctest (needs build) in a copy of its platform-checks-platform.yml. a89e7fe4
    # read both rerun when they passed. Failed, each reads none: a job that ran and failed blocks whatever the lists say.
    def nested_case(label, run_id, wf, job_text, name, conclusion, want, kinds, path):
        nested = tempfile.mkdtemp()
        try:
            shutil.copytree(tree("0069aa56"), nested, dirs_exist_ok=True)
            with open(os.path.join(nested, ".github", "workflows", wf), "a", encoding="utf-8") as f:
                f.write(job_text)
            b = jobs_of(run_id)
            b["jobs"].append(dict(b["jobs"][0], id=9000000005, name=name, conclusion=conclusion, runner_id=1003200999,
                                  runner_name="GitHub Actions 1003200999",
                                  steps=[{"name": "Run", "status": "completed", "conclusion": conclusion, "number": 2}]))
            b["total_count"] += 1
            return run_case(label, run_id, 1, want, kinds, tree_dir=nested,
                            overrides={jobs_path(run_id, 1): served(b), ann_path(9000000005): served([])},
                            idents={9000000005: ident(path)})
        finally:
            shutil.rmtree(nested)
    legs_lost = {leg1: acq, leg3: acq, report: cons, summary: cons}
    for wf, text, name, base, run_id, node in (
            ("platform-checks.yml", "  newprod:\n    needs: [plan, macos]\n", "platforms / newprod", legs_lost, 49883823365,
             f"{S}:platforms>{P}:newprod"),
            ("platform-checks-platform.yml", "  doctest:\n    needs: build\n", "platforms / macos / doctest", no_archive,
             49888084102, f"{S}:platforms>{P}:macos>{PP}:doctest")):
        d = nested_case(f"a job in neither list inside the platforms call ({name}) ran and passed", run_id, wf, text, name,
                        "success", "unknown", dict(base, **{name: "unknown"}), node)
        check(f"a job in neither list inside the platforms call ({name}): its detail names it",
              any(node in str(j["detail"]) for j in (d or {}).get("jobs", []) if j["name"] == name), True)
        nested_case(f"a job in neither list inside the platforms call ({name}) ran and failed", run_id, wf, text, name,
                    "failure", "none", dict(base, **{name: failed}), node)
    # Every leaf job is listed by its own file and job, at any depth, and none is judged by its caller's rows (GPT's P1 on
    # 57857f76): a job auxiliary ("auxiliary tests") added to sami-rust-test.yml or to sami-checks-gvisor.yml, which ran and
    # passed after a loss, read rerun at 57857f76 on the call's existing rows (rust_test_macos PASS; the gVisor call's
    # skipforms PASS). It is unknown, named; failed, it reads none. Claude's: a job doctest in sami-rust-test.yml whose own
    # row, rust_doctest, reads UNKNOWN in the summary's verdict, beside rust tests macOS PASS.
    def with_tree(wf, text, fn):
        grown = tempfile.mkdtemp()
        try:
            shutil.copytree(tree("0069aa56"), grown, dirs_exist_ok=True)
            with open(os.path.join(grown, ".github", "workflows", wf), "a", encoding="utf-8") as f:
                f.write(text)
            return fn(grown)
        finally:
            shutil.rmtree(grown)

    aux_macos, aux_gv, doctest = "rust tests macOS / auxiliary tests", "gVisor / auxiliary tests", "rust tests macOS / doctest"
    seed_aux = quiet(lost=(seed_job,), ran=((153728350681, "build the tests"), (rust_macos_job, rust_macos), (153728349718, aux_macos)),
                     summary_fields=dict(ran_ok, runner_id=1003201947, runner_name="GitHub Actions 1003201947"),
                     summary_notes=verdict_notes(summary_job, verdict=rust_macos_verdict)[1:])
    d = with_tree("sami-rust-test.yml", "  auxiliary:\n    name: auxiliary tests\n", lambda t: run_case(
        "the macOS seed lost + a job auxiliary in sami-rust-test.yml ran and passed beside rust tests macOS", 49883823365, 1,
        "unknown", {seed_macos: acq, rust_macos: passed, aux_macos: "unknown", summary: passed}, tree_dir=t, overrides=seed_aux,
        idents={153728349718: ident(f"{S}:rust-test-macos>{RT}:auxiliary")}))
    check("a job auxiliary in sami-rust-test.yml: its detail names it", named(d, aux_macos, "sami-rust-test.yml:auxiliary"), True)
    # The gVisor cases: each summary is the historical summary's own output (round 22's reviews: a summary verdict and its
    # exit are one output). fixtures/summary-replays.json holds, for a recorded run and the artifacts a case leaves out,
    # the workflow commands and the exit of the Summary step of the run's own commit, run as its summary job ran it: the
    # run's artifacts (gh run download) laid out as the job's download steps lay them out, its previous-report output,
    # and the step's env and shell as its job log prints them. Each run's `control` (no artifact left out) reproduces
    # the run's recorded sc-report verdict.json byte for byte, and its summary annotations (checked here).
    with open(os.path.join(FIXTURES, "summary-replays.json"), encoding="utf-8") as f:
        replays = json.load(f)
    exit_shape = next(a for a in fx["responses"][ann_path(PROOF_SUMMARY)] if a.get("annotation_level") == "failure")

    def replayed(key):
        """(the summary job's annotations as the replay `key`'s commands and exit make them, its exit)."""
        r, notes = replays[key], []
        for line in r["commands"]:
            m = re.fullmatch(r"::(notice|warning|error)(?: title=([^:]*))?::(.*)", line)
            notes.append(dict(identity_shape if m.group(1) == "notice" else exit_shape,
                              annotation_level="failure" if m.group(1) == "error" else m.group(1), title=m.group(2) or "",
                              message=m.group(3)))
        if r["exit"]:
            notes.append(dict(exit_shape, title="", message=f"Process completed with exit code {r['exit']}."))
        return notes, r["exit"]

    def shape(notes):
        return sorted((a.get("annotation_level"), a.get("title") or "", a.get("message")) for a in notes if a.get("title") != IDENTITY_TITLE)
    CLEAN_RUN, CLEAN_SUMMARY = 50386185710, 155479903868
    for run_id, summary_id in ((PROOF_RUN, PROOF_SUMMARY), (CLEAN_RUN, CLEAN_SUMMARY)):
        check(f"{run_id}: the replayed summary's annotations are the recorded ones", shape(replayed(f"{run_id}/control")[0]),
              shape(fx["responses"][ann_path(summary_id)]))

    def replay_case(run_id, summary_id, key, lost, extra=()):
        """Overrides of run_id attempt 1: the jobs `lost` lost their runner (GitHub's annotation), the jobs `extra` ((id,
        name, conclusion, call path)) are added as jobs that ran (steps Job identity, which writes the job's identity
        notice, and Tests of that conclusion, with GitHub's exit annotation when it failed), and the summary job ends as
        the replay `key` does (its exit, its Summary step, its annotations; a recorded identity notice kept)."""
        b, extra_notes = jobs_of(run_id), {}
        for i in lost:
            set_job(b, i, **lost_runner)
        for i, name, conclusion, path in extra:
            b["jobs"].append(dict(b["jobs"][0], id=i, name=name, conclusion=conclusion, runner_id=1003200999,
                                  runner_name="GitHub Actions 1003200999", steps=[
                                      {"name": "Set up job", "status": "completed", "conclusion": "success", "number": 1},
                                      {"name": "Job identity", "status": "completed", "conclusion": "success", "number": 2},
                                      {"name": "Tests", "status": "completed", "conclusion": conclusion, "number": 3},
                                      {"name": "Complete job", "status": "completed", "conclusion": "success", "number": 4}]))
            b["total_count"] += 1
            extra_notes[ann_path(i)] = served([identity_note(ident(path))] + (
                [dict(exit_shape, title="", message="Process completed with exit code 1.")] if conclusion == "failure" else []))
        notes, rc = replayed(key)
        kept = [a for a in fx["responses"][ann_path(summary_id)] if a.get("title") == IDENTITY_TITLE]
        j = set_job(b, summary_id, conclusion="failure" if rc else "success")
        j["steps"] = [dict(x, conclusion=("failure" if rc else "success") if x["name"] == "Summary" else x["conclusion"]) for x in j["steps"]]
        return {jobs_path(run_id, 1): served(b), ann_path(summary_id): served(kept + notes), **{ann_path(i): acq_notes for i in lost},
                **extra_notes}
    # On the member's run 50229410049 (8f0b2634: plan, tools and build ran, and all eight gVisor entries, stating 0..7 of
    # 8), the run's own faults stay: rust tests and the platform report failed, and the summary's replay exits 1 (FAIL)
    # with gv-set-uid1000-2's results left out (its verdict unchanged: the other shards already fail gv-set-uid1000) and
    # with docs' left out (docs UNKNOWN, the rest as recorded). Each loss is beside jobs that ran and failed: none
    # (rust test listings, which needs rust tests, passed as a job, and the summary reads its row rust_test FAIL).
    gv_set_lost, docs_8f = 154923084994, 154916175726
    real_faults = {"rust tests / Rust tests (bazel)": failed, "platforms / report": failed, "summary": failed,
                   "rust test listings, early against Bazel's": failed}
    run_case("50229410049: gv-set-uid1000-2 lost beside the run's own failures (the summary's replay exits 1)", PROOF_RUN, 1,
             "none", {"gVisor / gv-set-uid1000-2": acq, **real_faults},
             overrides=replay_case(PROOF_RUN, PROOF_SUMMARY, f"{PROOF_RUN}/gv-set-uid1000-2-lost", (gv_set_lost,)))
    run_case("50229410049: docs lost beside the run's own failures (the summary's replay exits 1)", PROOF_RUN, 1, "none",
             {"rustdoc intra-doc links": acq, **real_faults},
             overrides=replay_case(PROOF_RUN, PROOF_SUMMARY, f"{PROOF_RUN}/docs-lost", (docs_8f,)))
    # On 50386185710 (7623ec0e, rows builtins, gv-builtins-uid1000 and gv-builtins-root), where every job that ran passed:
    # plan, tools and build, both pi-builtins entries (0 and 1 of 2) and both gVisor entries (0 and 1 of 2). A real gVisor
    # loss: gv-builtins-uid1000 lost, gv-builtins-root ran; the summary's replay exits 2, both gv-builtins rows UNKNOWN
    # (row_work reads both users' gVisor builtins together), builtins PASS. The gvisor job is a node some of whose
    # entries ran, its missing entry takes the one record, and the summary's exit 2 is its consequence: rerun.
    gv_builtins_lost, builtins_root, builtins_runner = 155474601616, 155474601433, 155474601452
    d = run_case("50386185710: gv-builtins-uid1000 lost, gv-builtins-root ran, the summary's replay exits 2", CLEAN_RUN, 1, "rerun",
                 {"gVisor / gv-builtins-uid1000": acq, "summary": cons},
                 overrides=replay_case(CLEAN_RUN, CLEAN_SUMMARY, f"{CLEAN_RUN}/gv-builtins-uid1000-lost", (gv_builtins_lost,)))
    check("a real gVisor loss: the summary is its consequence", named(d, "summary", f"{S}:gvisor>{GV}:gvisor"), True)
    # A loss elsewhere: both pi-builtins entries lost, both gVisor entries ran; the summary's replay exits 2, builtins
    # UNKNOWN. No builtins entry ran, and its `if:` (`!cancelled() && needs.plan.result == 'success' &&
    # contains(fromJSON(needs.plan.outputs.jobs), 'builtins') && needs.build.outputs.archive == 'success'`) is undecided
    # on two terms: contains() needs sami's plan notice, which this run predates (its plan wrote only the subset notice),
    # and needs.build.outputs.archive is a term facts() never decides. So it is no proven loss; the gvisor job is
    # accounted for, so it takes no record; the summary's exit 2 is not excused: none.
    run_case("50386185710: both pi-builtins entries lost, both gVisor entries ran, the summary's replay exits 2", CLEAN_RUN, 1,
             "none", {"pi-builtins root": acq, "pi-builtins runner": acq, "summary": failed},
             overrides=replay_case(CLEAN_RUN, CLEAN_SUMMARY, f"{CLEAN_RUN}/builtins-lost", (builtins_root, builtins_runner)))
    # A job auxiliary inside the gVisor call, in a self-contained shape (actionlint passes it appended to 7623ec0e's
    # sami-checks-gvisor.yml; without runs-on and steps it fails): its step Job identity echoes its identity notice as
    # sami's job-identity member's first step writes it, and its step Tests exits 0 or 1, so its record (those steps,
    # that notice, and GitHub's exit annotation when it failed) is one GitHub could make. No list names it. Beside the
    # gVisor loss: it ran and passed: UNKNOWN, named; it failed: none, as a job that ran and failed, while the summary
    # stays the loss's consequence.
    def aux_text(code):
        return ("  auxiliary:\n    name: auxiliary tests\n    needs: gvisor\n    if: ${{ !cancelled() }}\n    runs-on: ubuntu-24.04\n"
                "    steps:\n      - name: Job identity\n        run: echo '::notice title=sami job identity::"
                f'{{"job":"{S}:gvisor>{GV}:auxiliary","matrix":null,"index":0,"total":1}}'
                f"'\n      - name: Tests\n        run: exit {code}\n")
    for conclusion, code, want, kind in (("success", 0, "unknown", "unknown"), ("failure", 1, "none", failed)):
        d = grown_tree("sami-checks-gvisor.yml", aux_text(code), lambda t: run_case(
            f"50386185710: gv-builtins-uid1000 lost + a job auxiliary in sami-checks-gvisor.yml ran, {conclusion}", CLEAN_RUN, 1, want,
            {"gVisor / gv-builtins-uid1000": acq, aux_gv: kind, "summary": cons}, tree_dir=t,
            overrides=replay_case(CLEAN_RUN, CLEAN_SUMMARY, f"{CLEAN_RUN}/gv-builtins-uid1000-lost", (gv_builtins_lost,),
                                  ((9000000007, aux_gv, conclusion, f"{S}:gvisor>{GV}:auxiliary"),))))
        if conclusion == "success":
            check("a job auxiliary in sami-checks-gvisor.yml: its detail names it", named(d, aux_gv, "sami-checks-gvisor.yml:auxiliary"), True)
    seed_doc = quiet(lost=(seed_job,), ran=((153728350681, "build the tests"), (rust_macos_job, rust_macos), (153728349718, doctest)),
                     summary_notes=verdict_notes(summary_job, {"rust_test_macos": "PASS", "rust_doctest": "UNKNOWN"}))
    d = with_tree("sami-rust-test.yml", "  doctest:\n    name: doctest\n", lambda t: run_case(
        "the macOS seed lost + a job doctest in sami-rust-test.yml, its row rust_doctest UNKNOWN", 49883823365, 1, "unknown",
        {seed_macos: acq, rust_macos: "unknown", doctest: "unknown", summary: failed}, tree_dir=t, overrides=seed_doc,
        idents={153728349718: ident(f"{S}:rust-test-macos>{RT}:doctest")}))
    check("a job doctest in sami-rust-test.yml: rust tests macOS names the row rust_doctest", named(d, rust_macos, "rust_doctest"), True)
    # Every row of the summary's verdict is a listed job's or a platform row, whenever a job that runs again ran and passed
    # (Claude's P1 on 57857f76): a new row of set, a new gVisor matrix row (the plan's matrix, no workflow file), and a new
    # row beside a job passed by its conclusion (the platforms' cache prune). 57857f76 read each rerun.
    tools_case("the summary's verdict has a row set-extra no list names", "unknown", "unknown", dict(set_pass, **{"set-extra": "UNKNOWN"}))
    gv_rows = {"gv-set-uid1000": "PASS", "skipforms": "PASS"}
    for label, extra, want, kind in (("its rows PASS (the control)", {}, "none", passed),
                                     ("a gVisor row gv-new-uid1000 no list names", {"gv-new-uid1000": "PASS"}, "unknown", "unknown")):
        run_case(f"reference tools lost + gVisor set uid1000 ran and passed + {label}", 49883823365, 1, want,
                 {"reference tools": acq, "gVisor / gv set uid1000": kind, summary: failed},
                 overrides=quiet(lost=(tools_job,), ran=((153728354465, "gVisor / gv set uid1000"),),
                                 summary_notes=verdict_notes(summary_job, dict(gv_rows, **extra))))
    d = run_case("macOS legs lost + the cache prune ran and passed + the verdict has a row rust_doctest no list names", 49883823365,
                 1, "unknown", {leg1: acq, leg3: acq, report: cons, summary: cons, cache_prune: "unknown"},
                 overrides={**with_job(49883823365, 153766089077, **ran_ok),
                            ann_path(summary_job): served(verdict_notes(summary_job, {"rust_doctest": "NOT RUN"}))})
    check("the cache prune beside an unlisted row: its detail names the row", named(d, cache_prune, "rust_doctest"), True)
    # The three shapes round 16's reviews of 4bd37350 found, each read by the identity a job states, never its name; each
    # rerun at 4bd37350, which placed a job by its display name and keyed its lists by file:job.
    # A new call to an existing reusable workflow (Claude): rust-test-macos-extra calls sami-rust-test.yml beside
    # rust-test-macos; the macOS seed lost; both calls' jobs ran and passed. GPT's and Claude's: gvisor-extra calls
    # sami-checks-gvisor.yml; reference tools lost; its gv set uid1000 entry ran and passed.
    def grown_case(label, text, run_id, want, kinds, overrides, idents, path, name):
        d = with_tree("sami-checks.yml", text, lambda t: run_case(label, run_id, 1, want, kinds, tree_dir=t, overrides=overrides,
                                                                    idents=idents))
        check(f"{label}: its detail names {path}", named(d, name, path), True)
    extra_macos = "rust-test-macos-extra / Rust tests (bazel, macOS-only tests)"
    b = json.loads(seed_cold[jobs_path(49883823365, 1)][0].split("\n\n", 1)[1])
    b["jobs"].append(dict(next(j for j in b["jobs"] if j["id"] == rust_macos_job), id=9000000006, name=extra_macos))
    b["total_count"] += 1
    grown_case("the macOS seed lost + a new call rust-test-macos-extra of sami-rust-test.yml ran and passed",
               "  rust-test-macos-extra:\n    uses: ./.github/workflows/sami-rust-test.yml\n    needs: [plan, build, seed-macos]\n",
               49883823365, "unknown", {seed_macos: acq, rust_macos: passed, extra_macos: "unknown", summary: passed},
               dict(seed_cold, **{jobs_path(49883823365, 1): served(b)}),
               {9000000006: ident(f"{S}:rust-test-macos-extra>{RT}:rust_test_macos")}, f"{S}:rust-test-macos-extra>{RT}:rust_test_macos",
               extra_macos)
    grown_case("reference tools lost + a new call gvisor-extra of sami-checks-gvisor.yml, its gv-set-uid1000-1 ran and passed",
               "  gvisor-extra:\n    uses: ./.github/workflows/sami-checks-gvisor.yml\n    needs: [plan, tools]\n",
               49883823365, "unknown", {"reference tools": acq, "gvisor-extra / gv-set-uid1000-1": "unknown", summary: failed},
               quiet(lost=(tools_job,), ran=((153728354465, "gvisor-extra / gv-set-uid1000-1"),),
                     summary_notes=verdict_notes(summary_job, gv_rows)),
               {153728354465: ident(f"{S}:gvisor-extra>{GV}:gvisor", {"name": "gv-set-uid1000-1"})},
               f"{S}:gvisor-extra>{GV}:gvisor", "gvisor-extra / gv-set-uid1000-1")
    # A new matrix entry under a listed job (GPT): a gVisor entry gv-extra-uid1000, and a fifth set shard set-runner-5, each
    # ran and passed after reference tools lost; the summary reads every row of its job PASS. Its control: the listed entry
    # gv-set-uid1000-1 reads rerun (above).
    for name, path, matrix in (("gVisor / gv-extra-uid1000", f"{S}:gvisor>{GV}:gvisor", {"name": "gv-extra-uid1000"}),
                               ("pi-shell set runner 5", f"{S}:set", {"who": "runner", "shard": 5, "name": "set-runner-5"})):
        job = 153728354465 if path.endswith(":gvisor") else set_job_id
        d = run_case(f"reference tools lost + a new matrix entry {matrix['name']} of {path} ran and passed", 49883823365, 1,
                     "unknown", {"reference tools": acq, name: "unknown", summary: failed},
                     overrides=quiet(lost=(tools_job,), ran=((job, name),),
                                     summary_notes=verdict_notes(summary_job, dict(gv_rows, **set_pass))),
                     idents={job: ident(path, matrix)})
        check(f"a new matrix entry {matrix['name']}: its detail names it", named(d, name, matrix["name"]), True)
    # The same for a job whose conclusion is its verdict: a new call platforms2 of platform-checks.yml, its plan run and
    # passed after the macOS seed it needs was lost, is not platforms' plan. And a job ROWS_OF lists with no matrix that ran
    # as a matrix entry (rust tests macOS, stating {"x": 1}) is not the job ROWS_OF lists.
    p2 = quiet(lost=(seed_job,), ran=((153728350681, "build the tests"), (153728351535, "platforms2 / plan")),
               summary_notes=verdict_notes(summary_job, {"changelog": "PASS"}))
    grown_case("the macOS seed lost + a new call platforms2 of platform-checks.yml, its plan ran and passed",
               "  platforms2:\n    uses: ./.github/workflows/platform-checks.yml\n    needs: [plan, seed-macos]\n",
               49883823365, "unknown", {seed_macos: acq, "platforms2 / plan": "unknown", summary: failed}, p2,
               {153728351535: ident(f"{S}:platforms2>{P}:plan")}, f"{S}:platforms2>{P}:plan", "platforms2 / plan")
    d = run_case("the macOS seed lost + rust tests macOS ran as a matrix entry and passed", 49883823365, 1, "unknown",
                 {seed_macos: acq, rust_macos: "unknown", summary: passed}, overrides=seed_cold,
                 idents={rust_macos_job: ident(f"{S}:rust-test-macos>{RT}:rust_test_macos", {"x": 1})})
    check("rust tests macOS as a matrix entry: its detail says so", named(d, rust_macos, "ran as a matrix entry"), True)
    # A name made only of an expression (Claude): a job extra named ${{ matrix.suite }} ran as "pi-builtins extra", which
    # 4bd37350 placed at builtins. A display-name collision (GPT): a job newmatrix named CHANGELOG ${{ matrix.part }} ran
    # as "CHANGELOG format" after the macOS seed it needs was lost, which 4bd37350 placed at changelog.
    grown_case("reference tools lost + a job extra named only ${{ matrix.suite }} ran as pi-builtins extra",
               "  extra:\n    name: ${{ matrix.suite }}\n    needs: [plan, tools]\n    strategy:\n      matrix:\n        suite: [x]\n",
               49883823365, "unknown", {"reference tools": acq, "pi-builtins extra": "unknown", summary: failed},
               quiet(lost=(tools_job,), ran=((153728354689, "pi-builtins extra"),),
                     summary_notes=verdict_notes(summary_job, {"builtins": "PASS", "skipforms": "PASS"})),
               {153728354689: ident(f"{S}:extra", {"suite": "pi-builtins extra"})}, f"{S}:extra", "pi-builtins extra")
    collide = quiet(lost=(seed_job,), ran=((153728350681, "build the tests"), (153728351535, "CHANGELOG format")),
                    summary_notes=verdict_notes(summary_job, {"changelog": "PASS"}))
    grown_case("the macOS seed lost + a job newmatrix named CHANGELOG ${{ matrix.part }} ran as CHANGELOG format",
               "  newmatrix:\n    name: CHANGELOG ${{ matrix.part }}\n    needs: [plan, seed-macos]\n    strategy:\n      matrix:\n        part: [format]\n",
               49883823365, "unknown", {seed_macos: acq, "CHANGELOG format": "unknown", summary: failed}, collide,
               {153728351535: ident(f"{S}:newmatrix", {"part": "format"})}, f"{S}:newmatrix", "CHANGELOG format")
    # The control of all of these: a job that ran and passed and states no identity is unknown, named: the cache prune
    # after the lost macOS legs, and Build sami branch's attest after the lost macOS release_binary (attest cannot state
    # one, NO_IDENTITY).
    d = run_case("macOS legs lost + the cache prune ran and passed, stating no identity", 49883823365, 1, "unknown",
                 {leg1: acq, leg3: acq, report: failed, summary: failed, cache_prune: "unknown"},
                 overrides=with_job(49883823365, 153766089077, **ran_ok), bare={153766089077})
    check("a job stating no identity: its detail says so", named(d, cache_prune, "0 identity notices"), True)
    attest = next(j for j in jobs_of(49882653842)["jobs"] if j["name"] == "Attest the release archives and notes")
    d = run_case("Build sami branch: the macOS release_binary lost + attest ran and passed (it states no identity)", 49882653842, 1,
                 "unknown", None, overrides=with_job(49882653842, attest["id"], **ran_ok), bare={attest["id"]})
    check("attest: its detail says it stated no identity", named(d, attest["name"], "0 identity notices"), True)
    # An identity is read whole, or the job is unknown: two notices, one that does not parse, an index outside its total, a
    # path its run's workflow files do not have, and two jobs of one node stating different totals.
    for label, notes_, idents_ in (
            ("two identity notices", [identity_note(ident(f"{S}:platforms>{P}:cache-prune"))] * 2, None),
            ("an identity notice cut short", [dict(identity_note(ident(f"{S}:platforms>{P}:cache-prune")), message='{"job":"sami')], None),
            ("an index outside its total", [identity_note(ident(f"{S}:platforms>{P}:cache-prune", None, 1, 1))], None),
            ("a path the workflow files do not have", [identity_note(ident(f"{S}:platforms>{P}:cache-trim"))], None)):
        run_case(f"macOS legs lost + the cache prune ran and passed, {label}", 49883823365, 1, "unknown",
                 {leg1: acq, leg3: acq, report: failed, summary: failed, cache_prune: "unknown"},
                 overrides={**with_job(49883823365, 153766089077, **ran_ok), ann_path(153766089077): served(notes_)})
    run_case("build head lost + its legs state totals 3 and 4", 49888084102, 1, "unknown", None,
             idents={legs_of_49888084102[0]: dict(recorded_idents[legs_of_49888084102[0]], total=4)})
    # A node with no `if:` that a job it needs did not pass was skipped, not lost (round 17): a job probe with no `if:`
    # that needs docs, which ran nothing, and that the summary needs. The reference tools lost; the summary exits 2. The
    # summary needs tools (its `if:` could have kept it from running) and probe (skipped for want of docs): neither did
    # lose a runner, so the summary's failure is no consequence: none.
    def probe_tree(t):
        wf = os.path.join(t, ".github", "workflows", "sami-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        head = "  summary:\n    name: summary\n    needs:\n"
        check("the summary's needs list opens once", text.count(head), 1)
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace(head, head + "      - probe\n") + "  probe:\n    needs: docs\n")
        return t
    with_tree("sami-checks.yml", "", lambda t: run_case(
        "reference tools lost + the summary needs probe (no if:), skipped for want of docs", 49883823365, 1, "none",
        {"reference tools": acq, summary: failed}, tree_dir=probe_tree(t), overrides=quiet(lost=(tools_job,))))
    # The entries a node misses must fit the failed jobs that state no identity: macOS leg 2 stating a total of 4 beside
    # the two lost legs is one entry short of any job (constructed).
    run_case("macOS legs lost + leg 2 states a total of 4", 49883823365, 1, "unknown", None,
             idents={153754787479: dict(recorded_idents[153754787479], total=4)})
    # Display names are read nowhere: every job of 49883823365 renamed x reads as the recorded run does.
    nameless = jobs_of(49883823365)
    for j in nameless["jobs"]:
        j["name"] = "x"
    run_case("49883823365 with every job named x", 49883823365, 1, "rerun", None, overrides={jobs_path(49883823365, 1): served(nameless)})
    # 4. On sami checks a summary that did not run while another job ran is unknown (round 12's rule), and nothing more is
    #    read: no artifact (the decider reads none) and no job's annotations but those of the jobs that failed.
    def gone_case(label, kinds, ran=(), lost=(), extra=None, tree_dir=None):
        asked = []
        over = dict(quiet(lost=lost, ran=ran), **(extra or {}))
        d = run_case(f"the summary did not run + {label}", 49883823365, 1, "unknown", kinds, overrides=over, tree_dir=tree_dir,
                     asked=asked)
        check(f"the summary did not run + {label}: the reason", (d or {}).get("reason"),
              f"{SUMMARY_NOT_RUN} (no job of this attempt that ran states it is {SUMMARY_JOB})")
        body = json.loads(over[jobs_path(49883823365, 1)][0].split("\n\n", 1)[1])
        check(f"the summary did not run + {label}: what it read (the lost jobs' and the identities of those that ran)",
              sorted(p.split("?")[0].rsplit("/", 2)[-2] for p in asked if "/check-runs/" in p),
              sorted(str(j["id"]) for j in body["jobs"] if j["id"] in lost or ran_(j)))
        check(f"the summary did not run + {label}: no artifact read", [p for p in asked if "/artifacts" in p], [])
    ran_ = globals()["ran"]
    changelog_ran = ((changelog_job, "CHANGELOG format"),)
    gone = {summary: acq, SUMMARY_JOB: "unknown"}
    gone_case("CHANGELOG format ran and passed", gone, changelog_ran, (summary_job,))
    # A job that ran is one with a runner, or with a step that has a conclusion (round 12's P2: runner fields null on the
    #     plan and a producer that ran, constructed). With runner fields alone no job ran, and the lost summary would read
    #     as a lost plan's.
    stepped = quiet(lost=(summary_job,), ran=changelog_ran)
    b = json.loads(stepped[jobs_path(49883823365, 1)][0].split("\n\n", 1)[1])
    for i, step in ((plan_job, "Plan"), (changelog_job, "fix-changelogs --check")):
        set_job(b, i, runner_id=None, runner_name=None,
                steps=[{"name": step, "status": "completed", "conclusion": "success", "number": 3}])
    gone_case("the plan and CHANGELOG format ran, their runner fields null and their steps concluded", gone, (),
              (summary_job,), extra={jobs_path(49883823365, 1): served(b)})
    # Round 12's five no-rerun decisions (26c94062: a lost summary beside a producer artifact holding no result, two result
    #     artifacts, drift findings stopped, a drift finding cut short, no findings file of the drift step) are preserved by
    #     the first lost-summary case above (CHANGELOG format ran) and this one, not their inputs: the decider reads no
    #     artifact, so a lost summary beside a producer that ran is unknown whatever that producer's artifacts hold, and
    #     each case checks that none is read.
    gone_case("rust test listings ran and passed", gone, ((drift_job, "rust test listings, early against Bazel's"),),
              (summary_job,))
    # Where no job ran at all there is nothing to read: the plan lost its runner, every other job skipped. Its control: the
    #     same with CHANGELOG format run, which the skipped summary did not read.
    skipped = {"conclusion": "skipped", "runner_id": None, "runner_name": None, "steps": []}
    run_case("the plan lost, every other job skipped (no job ran)", 49883823365, 1, "rerun", {"plan": acq},
             overrides=quiet(lost=(plan_job,), summary_fields=skipped))
    gone_case("the plan lost, the summary skipped, CHANGELOG format ran", {"plan": acq, SUMMARY_JOB: "unknown"}, changelog_ran,
              (plan_job,), extra={jobs_path(49883823365, 1): quiet(lost=(plan_job,), ran=changelog_ran,
                                                                   summary_fields=skipped)[jobs_path(49883823365, 1)]})
    # A summary renamed in the run's sami-checks.yml (round 12's P1, constructed): the summary ran and states
    # sami-checks.yml:summary, which the run's workflow files no longer have, so which job it is is not known.
    renamed = tempfile.mkdtemp()
    try:
        shutil.copytree(tree("0069aa56"), renamed, dirs_exist_ok=True)
        wf = os.path.join(renamed, ".github", "workflows", "sami-checks.yml")
        with open(wf, encoding="utf-8") as f:
            text = f.read()
        check("the summary's job key renames once", text.count("\n  summary:\n"), 1)
        with open(wf, "w", encoding="utf-8") as f:
            f.write(text.replace("\n  summary:\n", "\n  verdict:\n"))
        d = run_case("macOS legs lost + the summary's job key renamed verdict", 49883823365, 1, "unknown",
                     {leg1: acq, leg3: acq, report: failed, summary: "unknown"}, tree_dir=renamed)
        check("the renamed summary: its detail names what it states",
              any(SUMMARY_JOB in str(j["detail"]) and "do not have" in str(j["detail"]) for j in (d or {}).get("jobs", [])), True)
    finally:
        shutil.rmtree(renamed)
    # A summary a person cancelled before it had a runner: it states no identity, so the summary did not run while a job
    # ran. Changed against 4bd37350 (none there, which knew the summary by its name): unknown.
    run_case("changed (none at 4bd37350, unknown now): the docs job lost + the summary cancelled before it had a runner (a person)",
             49883823365, 1, "unknown", {"rustdoc intra-doc links": acq, summary: cancelled, SUMMARY_JOB: "unknown"},
             overrides={**quiet(lost=(docs_job,), summary_fields=lost_runner), ann_path(summary_job): served([])})
    # A job that ended in a way the decider does not know is unknown.
    run_case("macOS legs lost + a job that ended action_required", 49883823365, 1, "unknown", None,
             overrides=with_job(49883823365, report_job, conclusion="action_required"))
    # 5. The lists against the recorded workflow files and verdicts, both ways. Every job (a job that runs steps; a job
    #    that calls a workflow is only a call) of sami-checks.yml and sami-build.yml, by its call path, at 0069aa56,
    #    a333e181 and f5408b3e and at sami's job-identity member (MEMBER_TREE, trimmed from its six files), is in exactly
    #    one of ROWS_OF, BY_CONCLUSION, LEGS, CANNOT_RUN and NO_IDENTITY, and every listed path is a job of one of them.
    #    ROWS_OF's matrix entries and their rows are sc.py row_work's at 9ae88b95 (fixtures/row-work-9ae88b95.json, its
    #    output), both ways. Every row of each recorded verdict is a listed job's, and every listed row is one a verdict
    #    wrote. And every identity the member's recorded run (PROOF_RUN) stated is a job of the member's files on a judging
    #    list, its matrix entry listed.
    lists = {"ROWS_OF": set(ROWS_OF), "BY_CONCLUSION": set(BY_CONCLUSION), "LEGS": set(LEGS), "CANNOT_RUN": set(CANNOT_RUN),
             "NO_IDENTITY": set(NO_IDENTITY)}
    have = set()
    for tag in ("0069aa56", "a333e181", "f5408b3e", MEMBER_TREE):
        nodes = set()
        for wf in (SAMI_CHECKS, f".github/workflows/{B}"):
            try:
                nodes |= build_graph(tree(tag), wf)[0]
            except GraphError as e:
                fails.append(f"graph of {tag}'s {wf}: {e}")
        have |= nodes
        check(f"every job of {tag}'s two workflows, by call path, is on exactly one list",
              sorted(f"{n} ({[k for k, v in lists.items() if n in v]})" for n in nodes if sum(n in v for v in lists.values()) != 1), [])
    check("every listed path is a job of a recorded tree", sorted(set().union(*lists.values()) - have), [])
    # CANNOT_RUN is what each call's `with: job:` makes of sami-rust-test.yml's `inputs.job == '<v>'` in every recorded
    # tree (decide reads the call's input itself; this keeps the list's names true).
    def call_job_gates(tree_dir):
        """(the graph, the jobs whose `inputs.job == '<v>'` their call's literal `with: job:` makes false, the jobs where
        either side is not a plain ASCII literal), as gate_value decides it."""
        g = build_graph(tree_dir, SAMI_CHECKS)
        cannot, undecided = set(), set()
        for n in g[0]:
            m = re.fullmatch(r"inputs\.job == '(\w+)'", str(g[2][n][0] or ""))
            if m and ">" in n:
                given = g[3][n.rsplit(">", 1)[0] + ">"][2].get("job")
                if not (isinstance(given, str) and "${{" not in given and given.isascii() and m.group(1).isascii()):
                    undecided.add(n)
                elif given.lower() != m.group(1).lower():
                    cannot.add(n)
        return g, cannot, undecided
    for tag in ("0069aa56", "a333e181", "f5408b3e", MEMBER_TREE):
        g, cannot, undecided = call_job_gates(tree(tag))
        check(f"{tag}: CANNOT_RUN is the jobs each call's with: job: keeps from running", sorted(cannot),
              sorted(CANNOT_RUN & g[0]))
        check(f"{tag}: every call of a job that reads inputs.job gives a literal job", sorted(undecided), [])
    # A gate's own value that is not ASCII (GPT, round 21: `linux` against `σ` passed as a proven mismatch): undecided.
    grown = tempfile.mkdtemp()
    try:
        shutil.copytree(tree(MEMBER_TREE), grown, dirs_exist_ok=True)
        rt = os.path.join(grown, ".github", "workflows", RT)
        with open(rt, encoding="utf-8") as f:
            text = f.read()
        with open(rt, "w", encoding="utf-8") as f:
            f.write(text.replace("inputs.job == 'linux'", "inputs.job == 'σ'"))
        _, cannot, undecided = call_job_gates(grown)
        check("a gate `inputs.job == 'σ'`: the job is undecided under every call, never a proven mismatch",
              (sorted(n for n in cannot if n.endswith(f"{RT}:rust_test")),
               sorted(n for n in undecided if n.endswith(f"{RT}:rust_test")) != []), ([], True))
    finally:
        shutil.rmtree(grown)
    with open(os.path.join(FIXTURES, "row-work-9ae88b95.json"), encoding="utf-8") as f:
        row_work = json.load(f)
    call_of = {"rust-test": f"{S}:rust-test>{RT}:rust_test", "rust-test-cold": f"{S}:rust-test-cold>{RT}:rust_test",
               "rust-test-macos": f"{S}:rust-test-macos>{RT}:rust_test_macos", "gvisor": f"{S}:gvisor>{GV}:gvisor"}
    want_rows = {}
    for row, pairs in row_work.items():
        for job, entry in pairs:
            if job == "platforms":
                want_rows.setdefault(("LEGS", entry), set()).add(row)
                continue
            path = call_of.get(job, f"{S}:{job}")
            key = (path, entry if isinstance(ROWS_OF.get(path), dict) else None)
            want_rows.setdefault(key, set()).add(row)
    got_rows = {}
    for path, listed in ROWS_OF.items():
        for entry, rows in (listed.items() if isinstance(listed, dict) else ((None, listed),)):
            if path.endswith(":subagent-memory"):
                continue  # a333e181's job, which 9ae88b95's row_work does not have
            got_rows[(path, entry)] = set(rows)
    for platform in {v for v in LEGS.values() if v}:
        got_rows[("LEGS", platform)] = {platform}
    check("ROWS_OF's jobs, entries and rows are sc.py row_work's at 9ae88b95",
          sorted(f"{k}: {sorted(got_rows.get(k, ()))} != {sorted(want_rows.get(k, ()))}" for k in set(got_rows) | set(want_rows)
                 if got_rows.get(k) != want_rows.get(k)), [])
    written = set(rust_macos_verdict["rows"])
    for job in (summary_job, 153756890204, 153780489210, 154493091836, PROOF_SUMMARY):
        rows_here = set(summary_verdict(fx["responses"][ann_path(job)]))
        written |= rows_here
        check(f"every row of summary job {job}'s verdict is a listed job's or a platform row", sorted(rows_here - LISTED_ROWS), [])
    check("every listed row is one a recorded verdict wrote", sorted(LISTED_ROWS - written), [])
    proof_graph = build_graph(tree(MEMBER_TREE), SAMI_CHECKS)
    stated = []
    for job in fx["responses"][jobs_path(PROOF_RUN, 1)]["jobs"]:
        if ran(job):
            idt, why = identity_of(fx["responses"].get(ann_path(job["id"]), []))
            stated.append((job["name"], idt["job"] if idt else why))
            if idt is None or idt["job"] not in proof_graph[0]:
                fails.append(f"proof run {PROOF_RUN}: {job['name']} states {why or idt['job']}, no job of the member's files")
                continue
            fed, why = rows_of(idt["job"], idt["matrix"])
            check(f"proof run {PROOF_RUN}: {job['name']} ({idt['job']}) is on a judging list", fed is UNLISTED, False)
    check(f"proof run {PROOF_RUN}: the jobs that ran, each with one identity", len(stated), PROOF_RAN)
    planned, why = planned_legs(fx["responses"][ann_path(PLAN_PROOF_PLAN)])
    check(f"proof run {PLAN_PROOF_RUN}: its plan's notice of the legs the report reads parses", why, None)
    ran_legs = set()
    for job in fx["responses"][jobs_path(PLAN_PROOF_RUN, 1)]["jobs"]:
        idt, _ = identity_of(fx["responses"].get(ann_path(job["id"]), [])) if ran(job) else (None, None)
        if idt and idt["job"] in LEGS:
            m = idt["matrix"]
            ran_legs.add((m.get("platform"), m.get("tree"), m.get("who"), m.get("leg")))
    check(f"proof run {PLAN_PROOF_RUN}: the legs that ran are the legs its plan lists", sorted(ran_legs), sorted(planned or ()))
    check(f"proof run {PLAN_PROOF_RUN}: legs ran", len(ran_legs) > 0, True)
    # 6. A read that fails is UNKNOWN, never no-failure: a rate-limited annotation read, a 404 and a 502 on
    #    the jobs, an annotation answer that is no list, and a jobs answer shorter than its total_count.
    run_case("annotations a full page of 100", 49883823365, 1, "unknown", None,
             overrides={ann_path(153754787534): served(said(*["Process completed with exit code 1."] * 100))})
    run_case("macOS legs lost + the report's annotations rate-limited", 49883823365, 1, "unknown", None,
             overrides={ann_path(report_job): rate_limited})
    run_case("annotations rate-limited (403)", 49883823365, 1, "unknown", None,
             overrides={ann_path(153754787534): rate_limited})
    run_case("jobs not found (404)", 49883823365, 1, "unknown", None, overrides={jobs_path(49883823365, 1): (raw_404, 1)})
    run_case("jobs 502", 49883823365, 1, "unknown", None, overrides={jobs_path(49883823365, 1): bad_gateway})
    run_case("annotations not a list", 49883823365, 1, "unknown", None,
             overrides={ann_path(153754787481): (raw("HTTP/2.0 200 OK", '{"message": "odd"}'), 0)})
    short = dict(fx["responses"][jobs_path(49883823365, 1)])
    short["jobs"] = short["jobs"][:-1]
    run_case("jobs fewer than total_count", 49883823365, 1, "unknown", None,
             overrides={jobs_path(49883823365, 1): served(short)})
    # The parser itself: a 403 body never reads as data (an empty list or otherwise), a 200 does.
    for label, (text, rc) in (("403", rate_limited), ("404", (raw_404, 1)), ("502", bad_gateway),
                              ("403 with exit 0", (rate_limited[0], 0)), ("no answer", ("", 1))):
        try:
            got = parse_response(text, rc)
            fails.append(f"parse_response {label}: read as data {got!r}, want ApiError")
        except ApiError:
            checks += 1
        except Exception as e:
            fails.append(f"parse_response {label}: raised {type(e).__name__}, want ApiError")
    try:
        check("parse_response 200 []", parse_response(raw("HTTP/2.0 200 OK", "[]"), 0), [])
    except Exception as e:
        fails.append(f"parse_response 200 []: raised {type(e).__name__}: {e}")
    # 7. The workflow graph holds every identity the recorded runs' jobs state, and a workflow file it cannot read makes
    #    the run UNKNOWN.
    for run_id, tag in sorted(tree_of.items()):
        run = fx["runs"][str(run_id)]
        try:
            g = build_graph(tree(tag), run["path"])
        except Exception as e:
            fails.append(f"graph of {run_id}: raised {type(e).__name__}: {e}")
            continue
        for path, body in fx["responses"].items():
            if f"/runs/{run_id}/attempts/" in path:
                for j in body["jobs"]:
                    if j["id"] in recorded_idents and ran(j):
                        check(f"graph of {run_id} holds {j['name']!r}'s identity", recorded_idents[j["id"]]["job"] in g[0], True)
    gone = tempfile.mkdtemp()
    try:
        shutil.copytree(tree("0069aa56"), gone, dirs_exist_ok=True)
        os.remove(os.path.join(gone, ".github", "workflows", "platform-checks-platform.yml"))
        run_case("a called workflow file missing", 49883823365, 1, "unknown", None, tree_dir=gone)
    finally:
        shutil.rmtree(gone)

    # 8. The sweep tracks each run this workflow's own rerun job asked GitHub to rerun: it lists this
    #    workflow's runs (event workflow_run) created in the window, reads the rerun job of every attempt of
    #    each run the run name says was the attempt 1 of a run that did not pass, takes the run id and the
    #    POST's time from the notice that job writes after its POST, and reads attempt 2 of that run directly,
    #    whatever later attempts did. It reports an attempt 2 that lost runners again once: when no earlier
    #    sweep that failed (and so was notified) wrote REPORTED for that run in its log, and its run has not
    #    passed since.
    now = datetime.datetime(2026, 12, 16, 21, 30, tzinfo=datetime.timezone.utc)
    since = "2026-12-14T20:30:00Z"  # SWEEP_WINDOW_HOURS and LISTING_SLACK_HOURS before now

    def sweeps_of(event):
        """The listing of this workflow's runs that `event` started since the sweep's start, whatever their
        conclusion (GitHub's status filter reads a run's latest attempt only)."""
        return f"repos/{REPO}/actions/workflows/sami-runner-retry.yml/runs?event={event}&created=%3E%3D{since}&per_page=100&page=1"
    sweeps_path, dispatched_path = sweeps_of("schedule"), sweeps_of("workflow_dispatch")

    def retry_path(page=1):
        return (f"repos/{REPO}/actions/workflows/sami-runner-retry.yml/runs?event=workflow_run&status=completed"
                f"&created=%3E%3D{since}&per_page=100&page={page}")

    def retry_row(retry_id, title, created, attempts=1):
        return {"id": retry_id, "run_attempt": attempts, "display_title": title, "created_at": created,
                "status": "completed", "conclusion": "success", "html_url": f"https://github.com/{REPO}/actions/runs/{retry_id}"}

    def retry_jobs(retry_id, rerun="success", rerun_name="rerun the jobs that lost their runner", ended=None, rerun_id=None):
        like = fx["responses"][jobs_path(49883823365, 1)]["jobs"][0]
        return served({"total_count": 2, "jobs": [
            dict(like, id=retry_id * 10 + 1, name="decide", conclusion="success", steps=[], completed_at=ended),
            dict(like, id=rerun_id or retry_id * 10 + 2, name=rerun_name, conclusion=rerun, steps=[], completed_at=ended,
                 runner_id=0 if rerun == "skipped" else 1009,
                 runner_name=None if rerun == "skipped" else "GitHub Actions 1009")]})

    def attempt2(run_id, status="completed", conclusion="failure"):
        return served(dict(fx["runs"][str(run_id)], run_attempt=2, status=status, conclusion=conclusion))

    def attempt2_path(run_id):
        return f"repos/{REPO}/actions/runs/{run_id}/attempts/2"

    def latest_path(run_id):
        return f"repos/{REPO}/actions/runs/{run_id}"

    def latest(run_id, attempt, status="completed", conclusion="failure"):
        return served(dict(fx["runs"][str(run_id)], run_attempt=attempt, status=status, conclusion=conclusion))

    def retry_jobs_path(retry_id, attempt=1):
        return f"repos/{REPO}/actions/runs/{retry_id}/attempts/{attempt}/jobs?per_page=100&page=1"

    def notice(retry_id, run_id, job=None):
        return {ann_path(job or retry_id * 10 + 2): served(said(f"rerun-failed-jobs requested for run {run_id} attempt 1"))}

    def title(run_id, attempt=1, conclusion="failure"):
        return f"runner retry of run {run_id} attempt {attempt} ({conclusion})"

    def ended_at(run_id, stamp):
        """Attempt 2's jobs of the run, as attempt 1 recorded them, each ended at `stamp`."""
        b = jobs_of(run_id)
        for j in b["jobs"]:
            j["completed_at"] = stamp
        return served(b)

    def sweep_row(run_id, event="schedule", attempts=1, created="2026-12-16T21:23:00Z", conclusion="failure"):
        """A run of this workflow that `event` started, as its listing gives it (`conclusion`: its latest attempt's)."""
        return {"id": run_id, "event": event, "run_attempt": attempts, "created_at": created, "status": "completed",
                "conclusion": conclusion, "display_title": f"runner retry sweep ({event})",
                "html_url": f"https://github.com/{REPO}/actions/runs/{run_id}"}

    def sweep_jobs(run_id, conclusion="failure", attempt=1):
        """{the run attempt's jobs path: its jobs, one sweep job (id run*10+attempt) that ended `conclusion`}."""
        like = fx["responses"][jobs_path(49883823365, 1)]["jobs"][0]
        return {retry_jobs_path(run_id, attempt): served({"total_count": 1, "jobs": [
            dict(like, id=run_id * 10 + attempt, name="report retries that lost runners again", conclusion=conclusion,
                 steps=[], completed_at="2026-12-16T21:24:00Z")]})}

    def log_path(job_id):
        return f"repos/{REPO}/actions/jobs/{job_id}/logs"

    def log_of(*lines):
        """A job's log as GitHub serves it: each line after its timestamp."""
        return "".join(f"2026-12-16T21:23:{n % 60:02d}.0000000Z {line}\n" for n, line in enumerate(lines))

    reported_49883823365 = "runner retry reported run 49883823365 attempt 2"

    # No earlier sweep failed (the listing of failed runs is empty). 7001 reran 49883823365 at 20:21; its
    # attempt 2 ended at 21:10 with legs 1 and 3 lost again, and the run has not passed since. 7005 reran 49888084102 40 hours
    # ago (that run was created three days before this sweep); its attempt 2 ended at 21:00 with build head
    # lost again, and a person's attempt 3 passed since. 7002 was the attempt 1 of a real failure (its rerun
    # job skipped); 7003 the attempt 1 of a run that passed, and 7004 an attempt 2: the sweep reads no jobs of
    # those two (a read of them would be a 404).
    rows = [retry_row(7001, title(49883823365), "2026-12-16T20:20:00Z"),
            retry_row(7002, title(49810697136), "2026-12-16T14:30:00Z"),
            retry_row(7003, title(49814906460, conclusion="success"), "2026-12-16T14:40:00Z"),
            retry_row(7004, title(49882653562, attempt=2), "2026-12-16T21:00:00Z"),
            retry_row(7005, title(49888084102), "2026-12-15T05:30:00Z")]

    def listing(rows, total=None):
        return served({"total_count": len(rows) if total is None else total, "workflow_runs": rows})

    base = {retry_path(): listing(rows), sweeps_path: listing([]), dispatched_path: listing([]),
            retry_jobs_path(7001): retry_jobs(7001, ended="2026-12-16T20:21:00Z"), **notice(7001, 49883823365),
            retry_jobs_path(7002): retry_jobs(7002, rerun="skipped", ended="2026-12-16T14:31:00Z"),
            retry_jobs_path(7005): retry_jobs(7005, ended="2026-12-15T05:35:00Z"), **notice(7005, 49888084102),
            attempt2_path(49883823365): attempt2(49883823365), attempt2_path(49888084102): attempt2(49888084102),
            jobs_path(49883823365, 2): ended_at(49883823365, "2026-12-16T21:10:00Z"),
            jobs_path(49888084102, 2): ended_at(49888084102, "2026-12-16T21:00:00Z"),
            latest_path(49883823365): latest(49883823365, 2),
            latest_path(49888084102): latest(49888084102, 3, conclusion="success")}
    lost_again = (49883823365, 2, [leg1, leg3])

    class Stop(BaseException):
        """A read that never returns, as the job's timeout ends the sweep: nothing after it runs."""

    def sweep_case(label, overrides, want_reports, want_unknown, want_checked=None, want_pending=None, want_listed=None,
                   stop_at=None, want_emitted=None, logs=None, read_seconds=0, job_limit=None, want_logs_read=None,
                   get_text=None, request_seconds=0, timed=False, setup=None):
        """The sweep over api_from(overrides), with logs {path: text, or an exception it raises} as the job logs
        it reads (a log it is not given is a 404), or get_text itself. A fake clock of the job's time starts at 0
        and advances on every request: an API read takes request_seconds of it, a log read read_seconds, or the
        timeout the sweep gives that request when that is shorter (gh is stopped then: ApiError, as gh_get and
        gh_text say). setup: the seconds the job spent before the sweep started (its checkout, Python's start);
        the sweep is then told the job started at 0 (RR_STARTED). A request that ends past job_limit is the
        job's timeout (Stop). Every case: no request ends past SWEEP_READ_SECONDS of the job's time. timed: also
        each request was given the time left before then as its timeout."""
        emitted, read, given = [], [], []
        api = api_from(overrides)
        logs = logs or {}
        t = [setup or 0]

        def spend(path, seconds, timeout):
            given.append((t[0], timeout))
            took = seconds if timeout is None else min(seconds, timeout)
            t[0] += took
            if job_limit is not None and t[0] > job_limit:
                raise Stop()
            if took < seconds:
                raise ApiError(f"gh api {path} did not run (timed out after {timeout} seconds)")

        def reading(path, timeout=None):
            if path == stop_at:
                raise Stop()
            spend(path, request_seconds, timeout)
            return api(path)

        def from_logs(path, timeout=None):
            read.append(path)
            spend(path, read_seconds, timeout)
            got = logs.get(path, ApiError(f"{path}: HTTP 404: Not Found"))
            if isinstance(got, Exception):
                raise got
            return got
        try:
            s = sweep(reading, REPO, now, emitted.append, get_text or from_logs, lambda: t[0],
                      **({} if setup is None else {"started": 0}))
            sweep_md(s)  # the step summary renders every case
        except Stop:
            check(f"{label}: reports written before the sweep stopped", [(r["run"], r["attempt"], r["lost"]) for r in emitted],
                  want_emitted)
            return None
        except Exception as e:  # a case that raises is a failed case, never a pass
            fails.append(f"{label}: sweep raised {type(e).__name__}: {e}")
            return None
        check(f"{label}: no request ends past SWEEP_READ_SECONDS", t[0] <= SWEEP_READ_SECONDS, True)
        if timed:
            check(f"{label}: each request is given the time left as its timeout",
                  [(at, w) for at, w in given if w is None or not 0 < w <= min(GH_SECONDS, SWEEP_READ_SECONDS - at)], [])
        if want_logs_read is not None:
            check(f"{label}: earlier sweeps' logs read", len(read), want_logs_read)
        check(f"{label}: reports", [(r["run"], r["attempt"], r["lost"]) for r in s.get("reports", [])], want_reports)
        check(f"{label}: each report written as found", [(r["run"], r["attempt"], r["lost"]) for r in emitted], want_reports)
        check(f"{label}: unknown", bool(s.get("unknown")), want_unknown)
        if want_checked is not None:
            check(f"{label}: runs checked", s.get("checked"), want_checked)
        if want_pending is not None:
            check(f"{label}: attempts not yet completed", s.get("pending"), want_pending)
        if want_listed is not None:
            check(f"{label}: retry runs listed", s.get("listed"), want_listed)
        return s

    s = sweep_case("sweep: attempt 2 lost runners again; the other's run passed since", base, [lost_again], False,
                   ["49883823365/2", "49888084102/2"], [], 5)
    if s:
        check("sweep: a run that passed since is named, not reported", s.get("passed_since"), ["49888084102/3"])
        r = s["reports"][0] if s["reports"] else {}
        check("sweep: a report links attempt 2", r.get("url"), f"https://github.com/{REPO}/actions/runs/49883823365/attempts/2")
        note, row, mark = report_lines(r) if r else ("", "", "")
        check("sweep: the report's error names the run, attempt 2's page and the lost jobs",
              [note.startswith("::error "), "49883823365" in note, r.get("url", "?") in note, leg1 in note, leg3 in note],
              [True] * 5)
        check("sweep: the report's summary row names the run, attempt 2's page and the lost jobs",
              ["49883823365" in row, r.get("url", "?") in row, leg1 in row, leg3 in row], [True] * 4)
        check("sweep: the report's log line is REPORTED for the run", mark, reported_49883823365)
        check("sweep: a report fails the sweep", sweep_exit(s), 1)
        # The next sweep reads that one's log (as GitHub serves it, each line after its timestamp): no report
        # again. That sweep failed (its report), so the listing of failed runs holds it.
        s2 = sweep_case("sweep: the next sweep reads the report in the log of the one that wrote it", {
            **base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [], False,
            logs={log_path(69011): log_of("Run python3 .github/sami-runner-retry/runner_retry.py sweep", note, mark,
                                          json.dumps(s))})
        if s2:
            check("sweep: a run an earlier sweep reported is named", s2.get("reported_before"), ["49883823365/2"])
            check("sweep: nothing new reads clean", sweep_exit(s2), 0)
    # The sweep finds the rerun job and the earlier sweeps' jobs by name: they are the workflow's own.
    wf_jobs = workflow_jobs(os.path.join(HERE, "..", ".."), ".github/workflows/sami-runner-retry.yml")
    check("RERUN_JOB and SWEEP_JOB are sami-runner-retry.yml's job names",
          [wf_jobs["rerun"].get("name"), wf_jobs["sweep"].get("name")], [RERUN_JOB, SWEEP_JOB])
    # Each loss is reported once, by the reports earlier sweeps recorded, not by when they ran: an earlier sweep
    # that failed before it reached the loss, or whose job was cancelled or timed out (a cancelled run is not
    # notified), reported nothing.
    sweep_case("sweep: an earlier failed sweep whose log names no run (a read failed before it found the loss)",
               {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [lost_again], False,
               logs={log_path(69011): log_of("::warning title=runner retry sweep::UNKNOWN: retry run 7001: HTTP 502")})
    # Its log would name the run (it printed the line, then the job's timeout ended it, so no one was told).
    sweep_case("sweep: an earlier sweep whose job did not end failed (cancelled, timed out) counts as having read nothing",
               {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901, conclusion="cancelled")}, [lost_again], False,
               logs={log_path(69011): log_of(reported_49883823365)})
    sweep_case("sweep: a dispatched sweep's report counts too",
               {**base, dispatched_path: listing([sweep_row(6901, event="workflow_dispatch")]), **sweep_jobs(6901)}, [], False,
               logs={log_path(69011): log_of(reported_49883823365)})
    sweep_case("sweep: a failed run of this workflow for a watched run is no sweep (its jobs are not read)",
               {**base, sweeps_path: listing([sweep_row(6901, event="workflow_run")])}, [lost_again], False,
               logs={log_path(69011): log_of(reported_49883823365)})
    sweep_case("sweep: a sweep rerun by a person: its attempt 1 reported the run",
               {**base, sweeps_path: listing([sweep_row(6901, attempts=2)]), **sweep_jobs(6901),
                **sweep_jobs(6901, conclusion="success", attempt=2)}, [], False,
               logs={log_path(69011): log_of(reported_49883823365)})
    # A sweep whose attempt 1 failed and reported the run, and whose attempt 2 passed (49882653842's shape): its
    # latest conclusion is success, so a listing of failed runs leaves it out; the listing by event keeps it.
    sweep_case("sweep: an earlier sweep whose attempt 1 reported the run and whose attempt 2 passed",
               {**base, sweeps_path: listing([sweep_row(6901, attempts=2, conclusion="success")]), **sweep_jobs(6901),
                **sweep_jobs(6901, conclusion="success", attempt=2)}, [], False,
               logs={log_path(69011): log_of(reported_49883823365)})
    # Every request of the sweep shares one deadline, SWEEP_READ_SECONDS after the sweep starts: each is given
    # the time left as its timeout (gh is stopped then), so the last one ends by then, and the job keeps
    # SWEEP_RESERVE_SECONDS of its timeout-minutes for its setup and for writing its reports. Past the deadline it
    # reads nothing more: what it found is reported (twice rather than never), and the rest is UNKNOWN.
    check("the sweep's reads and its reserve fit its job's timeout-minutes",
          SWEEP_READ_SECONDS + SWEEP_RESERVE_SECONDS <= 60 * int(wf_jobs["sweep"]["timeout-minutes"]), True)
    slow = {sweeps_path: listing([sweep_row(6901 + n) for n in range(5)])}
    for n in range(5):
        slow.update(sweep_jobs(6901 + n))
    sweep_case("sweep: earlier sweeps' logs slower than the job's time: the report is written first",
               {**base, **slow}, [lost_again], True, read_seconds=120, job_limit=570, want_emitted=[lost_again], timed=True)
    sweep_case("sweep: earlier sweeps' logs read to the deadline, then reported, and UNKNOWN",
               {**base, **slow}, [lost_again], True, read_seconds=120, want_logs_read=SWEEP_READ_SECONDS // 120, timed=True)
    sweep_case("sweep: an earlier sweep's report read before the deadline still counts",
               {**base, **slow}, [], True, read_seconds=120, timed=True,
               logs={log_path(69011): log_of(reported_49883823365)})
    # GPT's probe of b58c83f6: five pages of retry runs at 119 s each, which ended at 595 s.
    many = [retry_row(8000 + n, title(49814906460, conclusion="success"), "2026-12-16T15:00:00Z") for n in range(500)]
    sweep_case("sweep: five pages of retry runs at 119 s each: the listing stops at the deadline, UNKNOWN",
               {**base, **{retry_path(p): listing(many[(p - 1) * 100:p * 100], total=500) for p in range(1, 6)}},
               [], True, request_seconds=119, timed=True)
    sweep_case("sweep: every request slow: the receipt scan stops at the deadline, UNKNOWN", base, [], True,
               request_seconds=100, timed=True)
    sweep_case("sweep: a loss found before the deadline is reported, and the reads after it are UNKNOWN", base,
               [lost_again], True, request_seconds=50, timed=True)
    # The deadline falls between two requests of the receipt scan (60 s each, none cut short): the retry runs not
    # read are UNKNOWN, never a clean sweep.
    sweep_case("sweep: the deadline falls between requests: the retry runs not read are UNKNOWN",
               {**base, latest_path(49883823365): latest(49883823365, 3, conclusion="success")}, [], True,
               request_seconds=60, timed=True)
    # GPT's probe of 368334dd: the deadline counted from the sweep's own start, after the checkout and Python's
    # start; with 121 s of those, four requests of 120 s ended at 601 s of the job's 600. The deadline counts from
    # the job's start (its first step writes RR_STARTED), so they end by SWEEP_READ_SECONDS of the job's time.
    sweep_case("sweep: 121 s of setup, then every request hangs: the reads end by the deadline from the job's start",
               base, [], True, request_seconds=120, timed=True, setup=121)
    sweep_case("sweep: setup that took the whole deadline: nothing is read, UNKNOWN", base, [], True,
               request_seconds=1, timed=True, setup=SWEEP_READ_SECONDS)
    # The sweep job's first step, run as the workflow gives it, records the job's start (RR_STARTED, in GITHUB_ENV)
    # before the checkout; job_started reads it, and refuses a value that is missing or not a time.
    clock_dir = tempfile.mkdtemp()
    try:
        first = subprocess.run(["yq", ".jobs.sweep.steps[0].run", os.path.join(HERE, "..", "workflows", "sami-runner-retry.yml")],
                               capture_output=True, text=True, check=True).stdout
        env_file = os.path.join(clock_dir, "env")
        began = time.time()
        p = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", first], capture_output=True, text=True,
                           env=dict(os.environ, GITHUB_ENV=env_file), timeout=60)
        written = open(env_file).read().splitlines() if os.path.exists(env_file) else []
        value = written[0].split("=", 1)[1] if len(written) == 1 and written[0].startswith("RR_STARTED=") else None
        check("the sweep job's first step writes RR_STARTED, the job's start, alone to GITHUB_ENV",
              (p.returncode, value is not None and value.isdigit() and began - 2 <= int(value) <= time.time() + 1), (0, True))
        try:
            check("job_started reads RR_STARTED", job_started({"RR_STARTED": value or "0"}), float(value or "0"))
            for label, environ in (("missing", {}), ("not a time", {"RR_STARTED": "soon"}), ("empty", {"RR_STARTED": ""}),
                                   ("not a whole number of seconds", {"RR_STARTED": "nan"})):
                try:
                    got = job_started(environ)
                    fails.append(f"job_started: RR_STARTED {label} read as {got!r}, want ValueError")
                except ValueError:
                    checks += 1
        except Exception as e:
            fails.append(f"job_started: raised {type(e).__name__}: {e}")
    finally:
        shutil.rmtree(clock_dir)
    # The sweep's entry point (`runner_retry.py sweep`, as the workflow runs it) passes the job's start to the
    # sweep (Claude's finding, round 8: no selftest ran cmd_sweep). A fake gh logs each call and answers every
    # listing with no run. A start a whole deadline ago: no request, exit 2. A start now: the listings are read,
    # `listed: 0`, exit 0.
    sweep_dir = tempfile.mkdtemp()
    try:
        calls = os.path.join(sweep_dir, "calls")
        with open(os.path.join(sweep_dir, "gh"), "w") as f:
            f.write("#!/usr/bin/env python3\nimport json, os, sys\n"
                    "open(os.environ['FAKE_CALLS'], 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                    "print('HTTP/2.0 200 OK\\nX-Ratelimit-Remaining: 4999\\n\\n' + json.dumps({'total_count': 0, 'workflow_runs': []}))\n")
        os.chmod(os.path.join(sweep_dir, "gh"), 0o755)
        for label, ago, want in (("a start a whole deadline ago", SWEEP_READ_SECONDS, (2, 0, False)),
                                 ("a start now", 0, (0, None, True))):
            if os.path.exists(calls):
                os.remove(calls)
            p = subprocess.run([sys.executable, os.path.abspath(__file__), "sweep"], capture_output=True, text=True, timeout=120,
                               env=dict(os.environ, PATH=sweep_dir + os.pathsep + os.environ["PATH"], FAKE_CALLS=calls,
                                        GITHUB_REPOSITORY=REPO, GITHUB_STEP_SUMMARY=os.path.join(sweep_dir, "summary"),
                                        RR_STARTED=str(int(time.time()) - ago), GH_TOKEN="unused"))
            made = len(open(calls).read().splitlines()) if os.path.exists(calls) else 0
            check(f"runner_retry.py sweep, {label}: (exit, requests, listed: 0)",
                  (p.returncode, made if want[1] == 0 else None, "listed: 0" in p.stdout.splitlines()), want)
            if want[1] is None:
                check(f"runner_retry.py sweep, {label}: it made requests", made > 0, True)
    finally:
        shutil.rmtree(sweep_dir)
    sweep_case("sweep: a report line of another run does not count for this one",
               {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [lost_again], False,
               logs={log_path(69011): log_of("runner retry reported run 49888084102 attempt 2",
                                             "a test printed runner retry reported run 49883823365 attempt 2 mid-line")})
    # A job's log as GitHub serves it holds terminal escape sequences: job 153766085239's real log (the platform
    # report of 49883823365) colours two lines of its step's script. GitHub CLI 2.106 (the ubuntu-24.04 image's)
    # refuses to print such an answer without --allow-escape-sequences; the sweep reads the escapes away, and a
    # REPORTED line counts by its whole text after the timestamp.
    with open(os.path.join(FIXTURES, "logs", "153766085239.txt"), "rb") as f:
        real_log = f.read().decode("utf-8")
    check("job 153766085239's log holds escape sequences", sum("\x1b[" in l for l in real_log.splitlines()), 2)
    stamped = "2026-12-16T21:23:59.0000000Z "
    sweep_case("sweep: a REPORTED line inside escape sequences, in a real log, counts",
               {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [], False,
               logs={log_path(69011): real_log + f"{stamped}\x1b[36;1m{reported_49883823365}\x1b[0m\n"})
    sweep_case("sweep: escape sequences do not make a REPORTED line of a longer one",
               {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [lost_again], False,
               logs={log_path(69011): real_log + f"{stamped}\x1b[36;1mecho {reported_49883823365}\x1b[0m\n"})
    # gh_text itself, with a fake gh that answers as 2.106 does: it refuses without --allow-escape-sequences,
    # and with it prints the log as served.
    fake_gh = tempfile.mkdtemp()
    saved_path = os.environ.get("PATH", "")
    try:
        with open(os.path.join(fake_gh, "served.log"), "wb") as f:
            f.write((real_log + stamped + reported_49883823365 + "\n").encode("utf-8"))
        with open(os.path.join(fake_gh, "gh"), "w") as f:
            f.write("#!/usr/bin/env python3\nimport os, sys, time\n"
                    "if os.environ.get('FAKE_GH_HANG'):\n    time.sleep(60)\n"
                    "if '--allow-escape-sequences' not in sys.argv:\n"
                    "    sys.stderr.write('the response contains terminal escape sequences; pass --allow-escape-sequences "
                    "to output it anyway\\n')\n    sys.exit(1)\n"
                    f"sys.stdout.buffer.write(open({os.path.join(fake_gh, 'served.log')!r}, 'rb').read())\n")
        os.chmod(os.path.join(fake_gh, "gh"), 0o755)
        os.environ["PATH"] = fake_gh + os.pathsep + saved_path
        try:
            check("gh_text: a log gh 2.106 prints only with --allow-escape-sequences", gh_text(log_path(69011)),
                  real_log + stamped + reported_49883823365 + "\n")
        except Exception as e:
            fails.append(f"gh_text: raised {type(e).__name__}: {e}")
        sweep_case("sweep: gh_text reads an earlier sweep's escaped log, and its report counts",
                   {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [], False, get_text=gh_text)
        # The timeout the sweep gives a request (on_time) stops gh then: a gh that hangs for 60 s, given 1 s.
        os.environ["FAKE_GH_HANG"] = "1"
        for name, read in (("gh_get", gh_get), ("gh_text", gh_text)):
            began = time.monotonic()
            try:
                got = read(log_path(69011), timeout=1)
                fails.append(f"{name}: a gh that hangs read as data {str(got)[:80]!r}")
            except ApiError:
                check(f"{name}: a gh that hangs is stopped at the timeout it is given", time.monotonic() - began < 20, True)
            except Exception as e:
                fails.append(f"{name}: given a timeout, raised {type(e).__name__}: {e}")
    finally:
        os.environ.pop("FAKE_GH_HANG", None)
        os.environ["PATH"] = saved_path
        shutil.rmtree(fake_gh)
    s = sweep_case("sweep: an earlier sweep's log could not be read: reported (twice, not never), and UNKNOWN",
                   {**base, sweeps_path: listing([sweep_row(6901)]), **sweep_jobs(6901)}, [lost_again], True)
    if s:
        check("sweep: a report outranks an UNKNOWN in the exit", sweep_exit(s), 1)
    sweep_case("sweep: the listing of earlier sweeps rate-limited: reported, and UNKNOWN",
               {**base, sweeps_path: rate_limited}, [lost_again], True)
    sweep_case("sweep: no loss found reads no earlier sweep",
               {**base, sweeps_path: rate_limited, latest_path(49883823365): latest(49883823365, 3, conclusion="success")},
               [], False)
    sweep_case("sweep: an attempt 2 that ended 3 hours ago and no sweep reported is reported",
               {**base, jobs_path(49883823365, 2): ended_at(49883823365, "2026-12-16T18:30:00Z")}, [lost_again], False)
    sweep_case("sweep: its run's latest attempt is still running", {**base, latest_path(49883823365): latest(
        49883823365, 3, "in_progress", None)}, [lost_again], False)
    sweep_case("sweep: its run's latest read rate-limited", {**base, latest_path(49883823365): rate_limited}, [], True)
    sweep_case("sweep: attempt 2 as it ran (49883823365 attempt 2: legs 1 and 3 passed)",
               {**base, jobs_path(49883823365, 2): served(dict(jobs_of(49883823365, 2), jobs=[
                   dict(j, completed_at="2026-12-16T21:10:00Z") for j in jobs_of(49883823365, 2)["jobs"]]))}, [], False)
    sweep_case("sweep: attempt 2 ended with no job's end time", {**base, jobs_path(49883823365, 2): served(jobs_of(49883823365))},
               [], True)
    sweep_case("sweep: attempt 2 not completed yet", {**base, attempt2_path(49883823365): attempt2(49883823365, "in_progress", None)},
               [], False, ["49888084102/2"], ["49883823365/2"])
    # The window counts from the POST (the rerun job's end), not the retry run's creation.
    def posted(created, ended):
        return {retry_path(): listing([dict(rows[0], created_at=created)] + rows[1:]),
                retry_jobs_path(7001): retry_jobs(7001, ended=ended),
                attempt2_path(49883823365): attempt2(49883823365, "queued", None)}
    sweep_case("sweep: attempt 2 not completed, its POST 45 hours ago from a retry run created 48.5 hours ago",
               {**base, **posted("2026-12-14T21:00:00Z", "2026-12-14T23:45:00Z")}, [], False, None, ["49883823365/2"])
    sweep_case("sweep: attempt 2 not completed as its POST leaves the window",
               {**base, **posted("2026-12-14T21:50:00Z", "2026-12-14T22:00:00Z")}, [], True)
    s = sweep_case("sweep: a POST older than the window is not tracked",
                   {**base, **posted("2026-12-14T20:50:00Z", "2026-12-14T21:00:00Z")}, [], False)
    if s:
        check("sweep: a POST older than the window is not tracked: tracked", s.get("tracked"), [49888084102])
    # The receipt of every attempt of a retry run: a person's rerun of a retry run whose rerun job failed
    # after its POST finds the run moved on, and writes no receipt of its own.
    rerun_retry = {retry_path(): listing([dict(rows[0], run_attempt=2)] + rows[1:]),
                   retry_jobs_path(7001, 2): retry_jobs(7001, ended="2026-12-16T20:40:00Z", rerun_id=70013),
                   ann_path(70013): served(said("run 49883823365 is at attempt and status '2 queued', not '1 completed': not rerun"))}
    sweep_case("sweep: a retry run rerun by a person keeps attempt 1's receipt", {**base, **rerun_retry}, [lost_again], False)
    sweep_case("sweep: a retry run rerun by a person: attempt 1's jobs 502", {**base, **rerun_retry,
               retry_jobs_path(7001, 1): bad_gateway}, [], True)
    # A later attempt that cannot be read keeps the receipt an earlier one confirmed; its read error is named apart.
    sweep_case("sweep: a retry run rerun by a person whose later rerun job wrote nothing: the receipt stands, and UNKNOWN",
               {**base, **rerun_retry, ann_path(70013): served(said("Process completed with exit code 1."))}, [lost_again], True)
    sweep_case("sweep: a retry run rerun by a person: the later attempt's jobs 502: the receipt stands, and UNKNOWN",
               {**base, **rerun_retry, retry_jobs_path(7001, 2): bad_gateway}, [lost_again], True)
    s = sweep_case("sweep: the rerun job ran and found the run moved on (no POST)",
                   {**base, ann_path(70012): served(said("run 49883823365 is at attempt and status '2 completed', not '1 completed': not rerun"))},
                   [], False, ["49888084102/2"])
    if s:
        check("sweep: a confirmed no-op is not tracked", s.get("tracked"), [49888084102])
    sweep_case("sweep: the rerun job ran and left no receipt and no 'not rerun' warning",
               {**base, ann_path(70012): served(said("Process completed with exit code 1."))}, [], True)
    sweep_case("sweep: the rerun job's 'not rerun' warning names another run",
               {**base, ann_path(70012): served(said("run 49810697136 is at attempt and status '2 completed', not '1 completed': not rerun"))},
               [], True)
    sweep_case("sweep: the rerun job cancelled with nothing written",
               {**base, retry_jobs_path(7001): retry_jobs(7001, rerun="cancelled", ended="2026-12-16T20:21:00Z"),
                ann_path(70012): served([])}, [], True)
    sweep_case("sweep: the notice names another run than the run name", {**base, **notice(7001, 49810697136)}, [], True)
    sweep_case("sweep: no rerun job among a retry run's jobs",
               {**base, retry_jobs_path(7001): retry_jobs(7001, rerun_name="rerun, renamed")}, [], True)
    sweep_case("sweep: a retry run's name that does not parse",
               {**base, retry_path(): listing(rows + [retry_row(7006, "sami runner retry", "2026-12-16T21:10:00Z")])},
               [lost_again], True)
    sweep_case("sweep: attempt 2 rate-limited", {**base, attempt2_path(49883823365): rate_limited}, [], True)
    sweep_case("sweep: attempt 2's annotations rate-limited", {**base, ann_path(153754787534): rate_limited}, [], True)
    sweep_case("sweep: a retry run's jobs 502", {**base, retry_jobs_path(7001): bad_gateway}, [], True)
    sweep_case("sweep: the retry runs list shorter than its total_count", {**base, retry_path(): listing(rows, total=6)},
               [], True)
    # A report is written as soon as it is found: a later read that never returns loses nothing found before.
    sweep_case("sweep: a read after a report never returns", {**base, latest_path(49888084102): latest(49888084102, 2)},
               None, None, stop_at=retry_jobs_path(7005), want_emitted=[lost_again])
    # A listing GitHub answered in full with no run (200, total_count 0, no runs) is a true zero: `listed: 0`, exit
    # 0 (round 7 read it UNKNOWN, exit 2, which an idle repository would mail every hour). A listing that was
    # refused, or that is incomplete (no total_count, fewer runs than it counts), stays UNKNOWN: exit 2.
    s = sweep_case("sweep: no retry run listed, by a complete answer", {retry_path(): listing([]), sweeps_path: listing([])},
                   [], False, [], [], 0)
    if s:
        check("sweep: no retry run listed reads listed: 0, and no UNKNOWN", ("listed: 0" in sweep_md(s), "UNKNOWN" in sweep_md(s)),
              (True, False))
        check("sweep: no retry run listed exits 0", sweep_exit(s), 0)
    for label, answer in (("refused (403)", rate_limited),
                          ("with no total_count", served({"workflow_runs": []})),
                          ("with fewer runs than its total_count", listing([], total=3)),
                          ("whose runs are no list", served({"total_count": 0, "workflow_runs": None}))):
        s = sweep_case(f"sweep: the retry runs listing {label}", {retry_path(): answer, sweeps_path: listing([])}, [], True,
                       want_listed=None)
        if s:
            check(f"sweep: the retry runs listing {label}: listed unknown, exit 2", (s.get("listed"), sweep_exit(s)), (None, 2))
    try:
        check("sweep: UNKNOWN alone exits 2", sweep_exit({"reports": [], "unknown": ["x"]}), 2)
    except Exception as e:
        fails.append(f"sweep_exit: raised {type(e).__name__}: {e}")

    # 10. The rerun job's own step (sami-runner-retry.yml, jobs.rerun), run with a fake gh: it posts once
    #     only on "1 completed", writes the notice the sweep reads after its POST, and fails naming the run
    #     when the run is at any attempt but 2 after it (GitHub's API has no compare-and-set). A fake sleep
    #     keeps the seconds slept, and the fake gh logs that clock at each read.
    def rerun_step(reads, post_exit=0):
        """(exit code, POSTs made, stdout, the clock at each read) of the step, with gh answering `reads` to
        its reads in turn."""
        wf = os.path.join(HERE, "..", "workflows", "sami-runner-retry.yml")
        script = subprocess.run(["yq", ".jobs.rerun.steps[0].run", wf], capture_output=True, text=True, check=True).stdout
        d = tempfile.mkdtemp()
        try:
            with open(os.path.join(d, "gh"), "w") as f:
                f.write("#!/usr/bin/env python3\nimport os, sys\nlog = os.environ['FAKE_LOG']\n"
                        "clock = os.environ['FAKE_CLOCK']\nt = sum(int(x) for x in open(clock)) if os.path.exists(clock) else 0\n"
                        "post = '-X' in sys.argv\nopen(log, 'a').write(('POST ' if post else f'GET {t} ') + ' '.join(sys.argv[1:]) + '\\n')\n"
                        "if post:\n    sys.exit(int(os.environ['FAKE_POST_EXIT']))\n"
                        "n = sum(1 for l in open(log) if l.startswith('GET ')) - 1\n"
                        "reads = os.environ['FAKE_READS'].split(',')\nr = reads[min(n, len(reads) - 1)]\n"
                        "sys.exit(1) if r == 'ERR' else print(r)\n")
            with open(os.path.join(d, "sleep"), "w") as f:
                f.write('#!/bin/sh\necho "$1" >> "$FAKE_CLOCK"\n')
            for n in ("gh", "sleep"):
                os.chmod(os.path.join(d, n), 0o755)
            with open(os.path.join(d, "step.sh"), "w") as f:
                f.write(script)
            env = dict(os.environ, PATH=d + os.pathsep + os.environ["PATH"], FAKE_LOG=os.path.join(d, "log"),
                       FAKE_CLOCK=os.path.join(d, "clock"), FAKE_READS=",".join(reads), FAKE_POST_EXIT=str(post_exit),
                       GITHUB_REPOSITORY=REPO, RR_RUN="49883823365", RR_ATTEMPT="1",
                       RR_URL=f"https://github.com/{REPO}/actions/runs/49883823365",
                       GITHUB_STEP_SUMMARY=os.path.join(d, "summary"), GH_TOKEN="fake")
            p = subprocess.run(["bash", "--noprofile", "--norc", "-eo", "pipefail", os.path.join(d, "step.sh")],
                               capture_output=True, text=True, env=env, timeout=60)
            log = open(os.path.join(d, "log")).read() if os.path.exists(os.path.join(d, "log")) else ""
            return (p.returncode, [l.split()[0] for l in log.splitlines()], p.stdout,
                    [int(l.split()[1]) for l in log.splitlines() if l.startswith("GET ")])
        finally:
            shutil.rmtree(d)

    asked = "::notice title=runner retry::rerun-failed-jobs requested for run 49883823365 attempt 1"
    # Each case: the reads gh answers in turn ("ERR": the read fails), the POST's exit; then whether the step
    # passed, the POSTs it made, its notice (the receipt), an error naming the run (with the attempt the
    # POST made, when it read one), and a warning in NOT_RERUN's form for the run (no POST, for the sweep).
    for label, reads, post_exit, want_ok, want_posts, want_notice, want_error, want_not_rerun in (
            ("1 completed, then attempt 2", ["1 completed", "2 queued"], 0, True, 1, True, None, False),
            ("1 completed, attempt 1 a moment longer, then 2", ["1 completed", "1 completed", "2 queued"], 0, True, 1, True, None, False),
            ("1 completed, attempt 2 at the read 30 s after the POST", ["1 completed"] * 7 + ["2 queued"], 0, True, 1, True, None, False),
            ("1 completed, then attempt 3: another actor advanced it", ["1 completed", "3 queued"], 0, False, 1, True, "attempt 3", False),
            ("1 completed, and still attempt 1 after the POST", ["1 completed"], 0, False, 1, True, "attempt 1", False),
            ("1 completed, the read after the POST failed", ["1 completed", "ERR"], 0, False, 1, True, "UNKNOWN", False),
            ("already 2 completed: no POST", ["2 completed"], 0, True, 0, False, None, True),
            ("the POST refused", ["1 completed", "2 queued"], 1, False, 1, False, None, False),
            ("the first read failed: no POST, and the sweep can tell", ["ERR"], 0, False, 0, False, None, True)):
        try:
            rc, calls, out, clock = rerun_step(reads, post_exit)
        except Exception as e:
            fails.append(f"rerun step, {label}: raised {type(e).__name__}: {e}")
            continue
        lines = out.splitlines()
        errors = [l for l in lines if l.startswith("::error") and "49883823365" in l]
        warned = [l.split("::", 2)[2] for l in lines if l.startswith("::warning title=runner retry::")]
        check(f"rerun step, {label}: passed", rc == 0, want_ok)
        check(f"rerun step, {label}: POSTs", calls.count("POST"), want_posts)
        check(f"rerun step, {label}: the notice", asked in lines, want_notice)
        check(f"rerun step, {label}: an error naming the run", bool(errors), want_error is not None)
        if want_error:
            check(f"rerun step, {label}: its error names {want_error}", any(want_error in l for l in errors), True)
        check(f"rerun step, {label}: a NOT_RERUN warning for the run",
              any((m := NOT_RERUN.fullmatch(w)) and m.group(1) == "49883823365" for w in warned), want_not_rerun)
        if want_posts:
            # The read that gates the POST is the call just before it, and the run is read again after it,
            # unless GitHub refused the POST.
            check(f"rerun step, {label}: a read just before the POST, and one after it",
                  [calls[calls.index("POST") - 1] if calls.index("POST") else None, "GET" in calls[calls.index("POST") + 1:]],
                  ["GET", post_exit == 0])
        if label == "1 completed, and still attempt 1 after the POST":
            check(f"rerun step, {label}: it reads at 0, 5, ... 30 s after the POST", clock[1:], [0, 5, 10, 15, 20, 25, 30])
        if label.startswith("the first read failed"):
            # The sweep reads that warning, as the step wrote it, as a rerun job that posted nothing: a failed
            # rerun job that is no UNKNOWN, so one fault does not turn every sweep of the window red.
            sweep_case("sweep: the rerun job's first read failed, and its warning says it posted nothing",
                       {**base, retry_jobs_path(7001): retry_jobs(7001, rerun="failure", ended="2026-12-16T20:21:00Z"),
                        ann_path(70012): served(said("Process completed with exit code 1.", *warned))},
                       [], False, ["49888084102/2"])

    if fails:
        print(f"SELFTEST FAILED: {len(fails)} checks failed, {checks} passed", file=sys.stderr)
        for f in fails:
            print("  " + f, file=sys.stderr)
        sys.exit(1)
    print(f"RUNNER RETRY SELFTEST OK: {checks} checks")


def main(argv):
    if argv == ["selftest"]:
        selftest()
    elif argv == ["decide"]:
        cmd_decide()
    elif argv == ["sweep"]:
        cmd_sweep()
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
