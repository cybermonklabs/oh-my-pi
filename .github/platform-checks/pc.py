#!/usr/bin/env python3
"""Platform checks: plan a dispatch, classify its nextest results, and scan logs before upload.

  pc.py plan               check the inputs of a dispatch or a call (PC_* environment
                           variables) as given, tell a dispatch from a call, and write the
                           build and leg matrices as step outputs
  pc.py selftest           the controls on hand-made inputs: classifier rows with known
                           verdicts, planted tokens the scan must find, and the plan's scope
                           rows; exit 1 on a miss (controls.sh runs the same classifier on real
                           nextest output)
  pc.py scan PATH...       exit 1 when a file under PATH holds a private key block, a token
                           shape, the run's own token or an ACTIONS_* value; prints file, line
                           and pattern name only, never the text. Runs the planted-token
                           control first and exits 2 when the scan misses its own canaries.
  pc.py brief JUNIT        one console line for one leg's JUnit report
  pc.py verdict DIR        the verdict of one leg's results (DIR: meta.env, list.json,
                           junit.xml), read with the known-unchecked list, then one line per test
  pc.py report RESULTS BUILDS OUT
                           the verdicts as markdown on stdout, plus OUT/summary.md,
                           OUT/verdicts.tsv and OUT/tests.tsv; exit 1 unless the run passed

Verdicts follow the PP109 classifier (scratch-pp109-run.sh), read from nextest's test list
and JUnit report instead of libtest's text. Per tree, platform and user, over every repeat:
  TIMEOUT  a test the filter selects ran past the per-test time bound and nextest ended it
           (nextest's own TIMEOUT status, with the test named)
  FAIL     a test the filter selects failed in some repeat
  UNKNOWN  the leg was cut short by its deadline (leg.sh stops nextest in time for it to write
           its report before the job limit) with no failure in the repeats it finished; the
           repeat it stopped is never counted
  UNKNOWN  the filter selected no test that runs here (none, or only #[ignore] ones), no test
           list, a repeat with no JUnit report (build failed, crash, job ended), a selected
           test missing from a report or unable to start, a reported test the list did not
           select
  UNKNOWN  a row that checked nothing said so (UNCHECKED) and the known-unchecked list
           (.github/sami/known-unchecked.txt) does not name it for its platform and user: every
           attempt of it that failed ended with a panic whose payload begins `UNKNOWN: <why>` on its
           FIRST line, or (with keep_success_output) it passed and printed that line. Such a row
           never reads PASS, and never FAIL either: it names what was not checked. One attempt that
           genuinely failed is the only evidence there is, so the row reads FAIL: a marker on a later
           payload line, or on the output of an attempt that failed, names nothing
  FLAKY    every selected test passed in every repeat, some only on a nextest retry; a retry that
           passed and said it checked nothing leaves the failure as the only evidence (FAIL)
  KNOWN    every selected test passed on its first try in every repeat, or was UNCHECKED and the
           known-unchecked list names it for this platform and user (each named with the list's
           reason); it passes as PASS does
  PASS     every selected test passed on its first try in every repeat, at least one ran;
           #[ignore] tests are counted apart, never as a pass or a failure
A known-unchecked entry whose test passed here is named after a KNOWN, PASS or FLAKY verdict as
stale. The list is read through .github/sami/known_unchecked.py, which .github/sami-checks/sc.py
loads too; a list that cannot be read stops the report (exit 2), naming it, before it writes a
verdict. On the list, a platform row is the platform, its user `runner` for a leg's own user (root
for an ubuntu leg as root), its unit the crate of the test's binary, its test <binary>::<test>.
"""

import contextlib
import importlib.util
import io
import json
import os
import random
import re
import string
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path

SHA = re.compile(r"^[0-9a-f]{40}$")
RUNNERS = {"macos": "macos-15", "windows": "windows-2025", "ubuntu": "ubuntu-24.04"}
# A nextest filterset: names, regexes and operators only. No quotes, backticks, semicolons,
# redirections or newlines: a public run shows its inputs, and the scripts pass this one on.
FILTER_OK = re.compile(r"^[A-Za-z0-9_:/^$.*+?|&!=~(),#{}\[\] \\-]{1,500}$")
CRATES_OK = re.compile(r"^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$")
WHOLE = re.compile(r"^(0|[1-9][0-9]{0,3})$")
STRESS = re.compile(r"@stress-([0-9]+)$")
MAX_LEGS = 200
# How each outcome element of a report reads is one definition, in .github/sami/nextest_outcomes.py,
# which .github/sami-checks/sc.py loads too: the type nextest wrote, what it names beyond the test's
# own non-zero exit, and whether the attempt may say it checked nothing. A selftest row here proves
# this reader follows that table for every shape in it.
OUTCOMES_AT = Path(__file__).resolve().parent.parent / "sami" / "nextest_outcomes.py"


def _load_outcomes(path=OUTCOMES_AT):
    spec = importlib.util.spec_from_file_location("nextest_outcomes", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


OUTCOMES = _load_outcomes()
# A row that cannot check what it is for says so and does not pass: the marker is the FIRST line of
# its own thread's panic payload and starts `UNKNOWN:` (crates/pi-natives/src/ipc/unix.rs as root),
# and the attempt names nothing else (a timeout, a leak and an abort are failures of their own). A
# later payload line, a backtrace, another thread's panic and a failing test's output never say it.
# A passing attempt says it in its own output, which the report holds only with keep_success_output.
UNCHECKED_MARK = re.compile(r"^UNKNOWN:", re.M)
# The known-unchecked list, read through its one reader, which .github/sami-checks/sc.py loads too.
KNOWN_UNCHECKED_AT = Path(__file__).resolve().parent.parent / "sami" / "known_unchecked.py"
KNOWN_UNCHECKED = Path(__file__).resolve().parent.parent / "sami" / "known-unchecked.txt"
# A leg's user as the list names it: the runner's own user, or root.
LIST_USER = {"user": "runner", "root": "root"}


def _load_known_unchecked(path=KNOWN_UNCHECKED_AT):
    spec = importlib.util.spec_from_file_location("known_unchecked", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


KU = _load_known_unchecked()


def group_known(known, platform, who, keys):
    """{(binary, test): reason} of the tests among KEYS that the known-unchecked list (KNOWN, as
    KU.read gives it) names for this platform and leg user (who: user or root)."""
    user = LIST_USER.get(who, who)
    out = {}
    for binary, test in keys:
        why = KU.reason(known, platform, user, binary.split("::", 1)[0], f"{binary}::{test}")
        if why is not None:
            out[(binary, test)] = why
    return out


def listed_names(dirs):
    """Every (binary, test) the test lists in the leg folders DIRS name, whatever the filter or the
    partition says of each (a test they do not select is still in the build), or None when a leg
    left no list that reads (leg_results' rule)."""
    names = set()
    for d in dirs:
        d = Path(d)
        if read_kv(d / "meta.env").get("list_exit") != "0":
            return None
        try:
            suites = json.loads((d / "list.json").read_text(encoding="utf-8")).get("rust-suites") or {}
            for binary_id, suite in suites.items():
                cases = (suite or {}).get("testcases") or {}
                names |= {(binary_id, n) for n in (cases if isinstance(cases, dict) else (c.get("name") for c in cases))}
        except (OSError, ValueError, AttributeError):
            return None
    return names


def group_gone(known, platform, who, names):
    """The tests (<binary>::<test>) that the known-unchecked list (KNOWN, as KU.read gives it) names
    for this platform and leg user, of a crate this leg's test lists name tests of, which those
    lists (NAMES, listed_names: every test they name, selected or not) no longer name: each entry
    is stale. An entry of a crate the leg holds no test of is not judged, as the summary judges no
    entry whose unit did not report, and none is judged where a leg's list did not read (None)."""
    if not names:
        return []
    user = LIST_USER.get(who, who)
    present = {f"{b}::{n}" for b, n in names}
    crates = {b.split("::", 1)[0] for b, _ in names}
    return sorted(test for (row, u, unit, test) in (known or {})
                  if row == platform and u == user and unit in crates and test not in present)


def unchecked_payload(tag, type_, text, test_names=(), output=""):
    """The payload line by which this attempt says it checked nothing, else "" (the shared table),
    read against the test's own captured OUTPUT where the caller has it."""
    return OUTCOMES.unchecked_payload(tag, type_, text, test_names, output)


def shape_problem(tag, type_):
    """Why an outcome element cannot be read, naming the shared table and its line, else "". The
    table is closed: a type no row of it names reads as a failure here, and the leg reads UNKNOWN
    with this text, the test's name and this file's."""
    return OUTCOMES.shape_problem(tag, type_)


def die(msg):
    print(f"::error::{msg}", file=sys.stderr)
    sys.exit(1)


def whole(name, value, lo, hi):
    """A whole number exactly as the scripts will read it: no sign, spaces or leading zeros."""
    if not WHOLE.fullmatch(value or ""):
        die(f"{name} must be a whole number from {lo} to {hi} written plainly, not {value!r}")
    n = int(value)
    if not lo <= n <= hi:
        die(f"{name} must be from {lo} to {hi}, not {n}")
    return n


# ---------------------------------------------------------------- plan

THIS_FILE = ".github/workflows/platform-checks.yml"


def scope(env):
    """(called, refusal) for this run.

    A dispatch of this file runs only from the ref platform-checks, whose caches no release ref
    reads. A call is told apart by github.workflow_ref, which names the caller's file: it runs in
    the caller's ref with the cache access the caller gives it (cache-mode), and the cache-prune
    job, which deletes this ref's superseded caches, does not run.
    """
    workflow = env.get("GITHUB_WORKFLOW_REF", "").split("@", 1)[0]
    if not workflow:
        return False, "GITHUB_WORKFLOW_REF is empty, so a dispatch cannot be told from a call"
    if not workflow.endswith("/" + THIS_FILE):
        return True, ""
    if env.get("GITHUB_REF") != "refs/heads/platform-checks":
        return False, (f"dispatch this workflow with --ref platform-checks, not {env.get('GITHUB_REF')}: "
                       "its caches and its permissions are scoped to that ref")
    return False, ""


def plan():
    """Check each input exactly as the jobs will use it (nothing is stripped or rewritten)."""
    env = os.environ
    called, refusal = scope(env)
    if refusal:
        die(refusal)
    head, base, plant = env.get("PC_HEAD", ""), env.get("PC_BASE", ""), env.get("PC_PLANT", "")
    if not SHA.fullmatch(head):
        die("head must be a full 40-character commit id")
    for name, value in (("base", base), ("plant", plant)):
        if value and not SHA.fullmatch(value):
            die(f"{name} must be empty or a full 40-character commit id")
    platforms = env.get("PC_PLATFORMS", "").split(",")
    if len(set(platforms)) != len(platforms) or any(p not in RUNNERS for p in platforms):
        die(f"platforms must be a comma-separated list of {', '.join(RUNNERS)}, with no spaces")
    if not CRATES_OK.fullmatch(env.get("PC_CRATES", "")):
        die("crates must be a comma-separated list of package names, with no spaces")
    if not FILTER_OK.fullmatch(env.get("PC_FILTER", "")):
        die("filter must be a nextest filterset of at most 500 characters from "
            "A-Z a-z 0-9 _ : / ^ $ . * + ? | & ! = ~ ( ) , # { } [ ] \\ - and space")
    repeat = whole("repeat", env.get("PC_REPEAT"), 1, 500)
    legs = whole("legs", env.get("PC_LEGS"), 1, 20)
    # partitions N splits the selected tests into N parallel legs (nextest --partition count:k/N);
    # each partition runs every repeat, split over `legs` as before.
    partitions = whole("partitions", env.get("PC_PARTITIONS") or "1", 1, 20)
    if legs > repeat:
        die(f"legs ({legs}) must not exceed repeat ({repeat})")
    whole("retries", env.get("PC_RETRIES"), 0, 5)
    whole("timeout_minutes", env.get("PC_TIMEOUT_MINUTES"), 1, 60)
    as_root = env.get("PC_AS_ROOT") == "true"

    # Leg k of L runs its share of the repeats as one nextest stress run.
    shares, offset = [], 0
    for k in range(1, legs + 1):
        count = repeat // legs + (1 if k <= repeat % legs else 0)
        shares.append((k, offset, count))
        offset += count
    out, total = {}, 0
    for p in RUNNERS:
        builds, leg_rows = [], []
        if p in platforms:
            for tree in ["head"] + (["base"] if base else []):
                builds.append({"platform": p, "runner": RUNNERS[p], "tree": tree})
            for tree in ["head"] + (["plant"] if plant else []) + (["base"] if base else []):
                for who in ["user"] + (["root"] if as_root and p == "ubuntu" else []):
                    n = 0
                    for part in range(1, partitions + 1):
                        for k, off, count in shares:
                            n += 1
                            leg_rows.append({
                                "platform": p, "runner": RUNNERS[p], "tree": tree,
                                "build": "base" if tree == "base" else "head", "who": who,
                                "leg": n, "offset": off, "count": count,
                                "partition": part, "partitions": partitions,
                            })
        out[f"builds_{p}"], out[f"legs_{p}"] = builds, leg_rows
        total += len(leg_rows)
    if total > MAX_LEGS:
        die(f"{total} test legs; at most {MAX_LEGS}: lower legs or platforms")
    compact = {"separators": (",", ":")}
    for k, v in out.items():
        print(f"{k}={json.dumps(v, **compact)}")
    print(f"builds={json.dumps([b for p in RUNNERS for b in out[f'builds_{p}']], **compact)}")
    print(f"legs={json.dumps([l for p in RUNNERS for l in out[f'legs_{p}']], **compact)}")
    print(f"called={str(called).lower()}")
    print(f"PLAN {sum(len(out[f'builds_{p}']) for p in RUNNERS)} build jobs, {total} test legs; "
          + (f"called by {env.get('GITHUB_WORKFLOW_REF')}" if called else "a dispatch"), file=sys.stderr)


# ---------------------------------------------------------------- nextest results


def junit_runs(path, unnamed=None):
    """{sub-run index: {(binary id, test name): status}} for one JUnit report.

    A stress run names each suite `<binary id>@stress-<N>` (N from 0); a plain run is sub-run 0.
    Status: PASS, FLAKY, FAIL, TIMEOUT, ERROR (could not start), SKIPPED, or UNCHECKED (every
    attempt of the row that failed said it could not check what it is for, in its own thread's
    panic payload's first line, or the row passed and printed that line: unchecked_payload and
    UNCHECKED_MARK). What each outcome element names comes from the shared table
    (.github/sami/nextest_outcomes.py): a timeout, a leak, an abort and a process that could not
    run are failures of their own, so an attempt that names one is never UNCHECKED, and one
    attempt that genuinely failed, in any repeat, makes the row FAIL. An outcome of a type no row
    of the table describes raises UnknownShape, which the readers of this function turn into an
    UNKNOWN that names the shape: it is never passed over.
    """
    runs = defaultdict(dict)
    for suite in ET.parse(path).getroot().iter("testsuite"):
        m = STRESS.search(suite.get("name", ""))
        index = int(m.group(1)) if m else 0
        for case in suite.iter("testcase"):
            binary = case.get("classname") or STRESS.sub("", suite.get("name", ""))
            name = case.get("name", "")
            key = (binary, name)
            own = (name, f"{binary}::{name}")
            types = {child.tag: [] for child in case}
            texts = defaultdict(list)
            for child in case:
                types[child.tag].append(child.get("type") or "")
                texts[child.tag].append(child.text or "")
            # Every attempt of the row that failed, the retries among them. nextest writes a retry
            # that failed as <rerunFailure> and one it could not run to its end as <rerunError>.
            # Each comes with its own captured output, against which its word is read
            # (unchecked_payload): nextest's element text is only its guess at the panic, and a
            # retry's output is inside its own element, not the case's (attempt_output).
            attempts = [(tag, child.get("type") or "", child.text or "", OUTCOMES.attempt_output(case, child))
                        for tag in ("failure", "rerunFailure", "rerunError") for child in case if child.tag == tag]
            how = [OUTCOMES.reads(tag, t, bool(unchecked_payload(tag, t, text, own, output)))
                   for tag, t, text, output in attempts]
            # Every outcome element of the case, the failed attempts of a flaky one among them:
            # a flaky case carries a type on each attempt it failed, and a pass on a retry counts
            # as a pass only where the table names what those attempts did.
            shapes = [(tag, t) for tag, t, _, _ in attempts] + [
                (tag, t) for tag in ("error", "flakyFailure", "flakyError") for t in types.get(tag, [])]
            flaky_attempts = "flakyFailure" in types or "flakyError" in types
            # A retry element with no <failure> or <error> beside it, which nextest never writes:
            # its type is read with the attempts above, and the case is a failure the leg cannot
            # read, whatever that type (the shared table's case_problem).
            alone = OUTCOMES.case_problem(types)
            problems = [p for p in dict.fromkeys(shape_problem(tag, t) for tag, t in shapes) if p] + (
                [alone] if alone else [])
            # One entry per test and shape: two tests of one shape are two results this reader
            # cannot read, and each is named.
            if unnamed is not None:
                for problem in problems:
                    if (f"{binary}::{name}", problem) not in unnamed:
                        unnamed.append((f"{binary}::{name}", problem))
            said_unchecked = any(UNCHECKED_MARK.search(t) for t in texts["system-out"] + texts["system-err"])
            if "skipped" in types:
                status = "SKIPPED"
            elif "error" in types:
                errors = [OUTCOMES.reads("error", t) for t in types["error"]]
                status = "FAIL" if "fail" in errors else "ERROR"
            elif "failure" in types:
                # Every attempt that failed must have checked nothing: one that genuinely failed,
                # an error while rerunning among them, is the only evidence there is, and it stands.
                # So does a flaky attempt beside the failure (nextest's flaky-fail, which counted
                # the case failed): it is no attempt that checked nothing, as sc.py's junit_cases
                # reads it too.
                status = ("TIMEOUT" if "timeout" in how else
                          "UNCHECKED" if all(h == "unchecked" for h in how) and not flaky_attempts else "FAIL")
            elif "flakyFailure" in types or "flakyError" in types:
                # An attempt failed and the last one passed. When that last attempt checked nothing,
                # the failure is again the only evidence: FLAKY would read as a pass. So is an
                # attempt whose shape has no row: the reader cannot say the retry undid it, and the
                # row's own count must not read as a pass while the leg reads UNKNOWN.
                status = "FAIL" if said_unchecked or problems else "FLAKY"
            elif alone:
                status = "FAIL"
            else:
                status = "UNCHECKED" if said_unchecked else "PASS"
            runs[index][key] = status
    return dict(runs)


def list_sets(path):
    """(runnable, ignored) test sets the filter selects, from `nextest list --run-ignored all`."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    runnable, ignored = set(), set()
    for binary_id, suite in data.get("rust-suites", {}).items():
        cases = suite.get("testcases", {})
        items = cases.items() if isinstance(cases, dict) else ((c.get("name"), c) for c in cases)
        for name, case in items:
            if (case.get("filter-match") or {}).get("status") != "matches":
                continue
            (ignored if case.get("ignored") else runnable).add((binary_id, name))
    return runnable, ignored


def classify(runnable, ignored, reports, repeat, listed=True, cut_short=False, known=None, gone=()):
    """One group's verdict: one tree, platform and user over every repeat.

    reports: {repeat index from 1: {key: status}, or None when that repeat left no report}.
    known: {key: reason} of the known-unchecked list's entries for this platform and user
    (group_known), or None when no list was read: then every UNCHECKED test reads UNKNOWN.
    gone: the tests (<binary>::<test>) of such entries that this leg's test list no longer holds
    (group_gone); each is named stale, as a listed test that passed here is.
    Returns (verdict line, {key: per-test row}). A test's own verdict stays UNCHECKED either way.
    """
    if not listed:
        return "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=?", {}
    n_ign = len(ignored)
    if not runnable:
        return f"UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored={n_ign}", {}
    rows = {key: {"PASS": 0, "FLAKY": 0, "FAIL": 0, "TIMEOUT": 0, "ERROR": 0, "UNCHECKED": 0, "MISSING": 0}
            for key in runnable}
    no_report, extra = [], {}
    for i in range(1, repeat + 1):
        got = reports.get(i)
        if got is None:
            no_report.append(i)
            for key in runnable:
                rows[key]["MISSING"] += 1
            continue
        ran = {k: v for k, v in got.items() if v != "SKIPPED"}
        for key in set(ran) - runnable:
            extra.setdefault(key, set()).add(ran[key])
        for key in runnable:
            status = ran.get(key)
            rows[key]["MISSING" if status is None else status] += 1
    tests = {}
    for key, c in rows.items():
        # A test that checked nothing in one repeat says nothing of another: a repeat that failed,
        # could not run it (ERROR), left no result for it (MISSING) or passed it only on a retry
        # (FLAKY) is read first, and a known-unchecked entry, which answers for UNCHECKED alone,
        # never covers it.
        if c["TIMEOUT"]:
            v = "TIMEOUT"
        elif c["FAIL"]:
            v = "FAIL"
        elif c["ERROR"] or c["MISSING"]:
            v = "UNKNOWN"
        elif c["FLAKY"]:
            v = "FLAKY"
        elif c["UNCHECKED"]:
            v = "UNCHECKED"
        else:
            v = "PASS"
        tests[key] = dict(c, verdict=v, passed=c["PASS"] + c["FLAKY"], of=repeat)
    counts = defaultdict(int)
    for t in tests.values():
        counts[t["verdict"]] += 1

    def named(v):
        return ", ".join(sorted(f"{b} {n}" for (b, n), t in tests.items() if t["verdict"] == v)[:5])

    tail = f"run={len(runnable)} ignored={n_ign}"
    done = repeat - len(no_report)
    cut = f"cut short by the leg's deadline after {done} of {repeat} repeats; the repeat it stopped is not counted"
    # Each test the reports hold that the list did not select is named with what the reports read of
    # it, on the line that says the leg failed too: a failure the leg counted must not hide a test
    # it did not count (sc.py platform_results reads such a test from the leg itself).
    unselected = ", ".join(f"{b} {n} ({'/'.join(sorted(s))})" for (b, n), s in sorted(extra.items()))
    also = f" (and the reports hold {len(extra)} tests the list did not select: {unselected})" if extra else ""
    # A failure in a finished repeat stands even when the leg was cut short.
    if counts["TIMEOUT"]:
        return f"TIMEOUT ({counts['TIMEOUT']} past the time bound: {named('TIMEOUT')}) {tail}" + (f" ({cut})" if cut_short else "") + also, tests
    if counts["FAIL"]:
        return f"FAIL ({counts['FAIL']} failed: {named('FAIL')}) {tail}" + (f" ({cut})" if cut_short else "") + also, tests
    if cut_short:
        return f"UNKNOWN ({cut}) {tail}", tests
    if no_report:
        shown = ",".join(map(str, no_report[:10])) + ("..." if len(no_report) > 10 else "")
        return f"UNKNOWN (no JUnit report for repeat {shown}) {tail}", tests
    if extra:
        return f"UNKNOWN (the reports hold {len(extra)} tests the list did not select: {unselected}) {tail}", tests
    if counts["UNKNOWN"]:
        return f"UNKNOWN ({counts['UNKNOWN']} tests missing from a report or not started: {named('UNKNOWN')}) {tail}", tests
    unchecked = sorted(k for k, t in tests.items() if t["verdict"] == "UNCHECKED")
    if counts["UNCHECKED"] and known is None:
        return f"UNKNOWN ({counts['UNCHECKED']} checked nothing and said so: {named('UNCHECKED')}) {tail}", tests
    unlisted = [k for k in unchecked if k not in (known or {})]
    if unlisted:
        return (f"UNKNOWN ({len(unlisted)} checked nothing and said so, and the known-unchecked list does not name "
                f"them here: {', '.join(f'{b} {n}' for b, n in unlisted[:5])}) {tail}"), tests
    # A listed test that passed here needs its entry no more: it is named, and changes no verdict.
    # So does a listed test this leg's test list no longer holds (gone), named apart.
    stale = sorted(k for k in (known or {}) if tests.get(k, {}).get("verdict") == "PASS")
    stale_note = (f" (stale known-unchecked entries, each test passed here: {', '.join(f'{b} {n}' for b, n in stale[:5])})"
                  if stale else "")
    gone = sorted(gone)
    stale_note += (f" (stale known-unchecked entries, each test no longer in this leg's test list: {', '.join(gone[:5])}"
                   + (f", and {len(gone) - 5} more" if len(gone) > 5 else "") + ")" if gone else "")
    if counts["FLAKY"]:
        return f"FLAKY ({counts['FLAKY']} passed only on a retry: {named('FLAKY')}) {tail}{stale_note}", tests
    if unchecked:
        return (f"KNOWN ({len(unchecked)} checked nothing, each on the known-unchecked list: "
                + "; ".join(f"{b} {n} ({known[(b, n)]})" for b, n in unchecked[:5]) + f") {tail}{stale_note}"), tests
    return f"PASS ({len(runnable)} passed in {repeat} of {repeat} repeats) {tail}{stale_note}", tests


def brief(path):
    unnamed = []
    try:
        runs = junit_runs(path, unnamed)
    except (OSError, ET.ParseError) as err:
        print(f"no JUnit report ({type(err).__name__})")
        return
    if unnamed:
        print(f"UNKNOWN: {Path(__file__).name}: {UNNAMED_NOTE}"
              + "; ".join(f"{t}: {p}" for t, p in unnamed))
        return
    c = defaultdict(int)
    for statuses in runs.values():
        for v in statuses.values():
            c[v] += 1
    parts = [f"{k.lower()} {c[k]}"
             for k in ("PASS", "FLAKY", "FAIL", "TIMEOUT", "ERROR", "UNCHECKED", "SKIPPED") if c[k]]
    print(f"{len(runs)} sub-run(s): " + (", ".join(parts) or "no tests"))


def read_kv(path):
    out = {}
    if path.is_file():
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip()
    return out


# The note a reader writes about an outcome no row of the shared table names. One text, so the
# report can tell such a note from any other and read the leg UNKNOWN for it.
UNNAMED_NOTE = "a result this reader has no row for: "


def leg_line(line, notes):
    """A group's verdict line: the verdict the rows counted, its notes after it, and UNKNOWN before
    both when a note says the reader has no row for a result of that group. The reading that could
    not be made outranks the one that could: no policy of this report — a pass on a retry counting
    as a pass among them — passes a leg holding a shape the table does not name, and the counted
    verdict and the test rows stay as they were read."""
    unreadable = [n for n in notes if UNNAMED_NOTE in n]
    rest = [n for n in notes if n not in unreadable]
    if rest:
        line += " (" + "; ".join(rest) + ")"
    if unreadable:
        line = f"UNKNOWN ({'; '.join(unreadable)}) over the counted verdict: {line}"
    return line


def leg_results(d, offset, count, shapes=None):
    """(runnable, ignored, {repeat: statuses or None}, cut_short, note) for one leg's folder;
    runnable is None when the leg left no usable test list. SHAPES, when given, gets each
    (binary::test, shape) the reader could not read, as junit_runs gives them."""
    meta = read_kv(d / "meta.env")
    reports = {offset + s + 1: None for s in range(count)}
    if meta.get("list_exit") != "0" or not (d / "list.json").is_file():
        return None, None, reports, False, meta.get("note") or "no results (the leg failed early, or the scan refused its logs)"
    try:
        runnable, ignored = list_sets(d / "list.json")
    except (OSError, ValueError) as err:
        return None, None, reports, False, f"test list unreadable ({type(err).__name__})"
    note, unnamed = "", []
    try:
        runs = junit_runs(d / "junit.xml", unnamed) if (d / "junit.xml").is_file() else {}
    except ET.ParseError:
        runs, note = {}, "JUnit report unreadable"
    if unnamed:
        # Decision of the round: the shared table is closed. Such a result is a failure already
        # (never a pass, never UNCHECKED), and the leg reads UNKNOWN naming this file, the test
        # and the type, so the shape is never passed over and the table gets its row. What the
        # reader did read of the repeat stands: every other test of it keeps the verdict it
        # earned, and the test whose shape has no row keeps the failure its element already is.
        # Dropping the repeat here would turn one unnamed type into "no JUnit report", and every
        # test of the leg, passes included, into a missing one.
        # Every test with such a shape is named, each with its own: a reader of the line must be
        # able to tell which failures of it are ones this reader could not read.
        note = (f"{Path(__file__).name}: {UNNAMED_NOTE}"
                + "; ".join(f"{t}: {p}" for t, p in unnamed))
        if shapes is not None:
            shapes.extend(pair for pair in unnamed if pair not in shapes)
    cut = meta.get("cancelled") == "deadline"
    if cut and runs:
        # The repeat the deadline stopped is no repeat: the tests it stopped are not failures.
        runs.pop(max(runs))
    for s in range(count):
        reports[offset + s + 1] = runs.get(s)
    return runnable, ignored, reports, cut, note or meta.get("note", "")


class _RowsButPlatforms(tuple):
    """The rows on which this reader accepts a `*` unit: every row but a platform's. A `*` entry is
    sc.py's (its rows whose units are shards, ANY_UNIT_ROWS there); on a platform row a unit is a
    crate, and a `*` there could name a test of another crate, so it is refused, naming the list."""

    def __contains__(self, row):
        return row not in RUNNERS


def read_known_unchecked(path=None):
    """The known-unchecked list (KNOWN_UNCHECKED unless PATH names another), as KU.read gives it.
    Raises KU.Unreadable, naming the list, when it cannot be read."""
    return KU.read(str(path or KNOWN_UNCHECKED), _RowsButPlatforms(("every row but " + ", ".join(RUNNERS),)))


def verdict(d, known_path=None):
    d = Path(d)
    meta = read_kv(d / "meta.env")
    offset, count = int(meta.get("offset", "0")), int(meta.get("count", "1"))
    try:
        known = read_known_unchecked(known_path)
    except KU.Unreadable as err:
        # The same first line a reader of this command takes for a leg it could not read.
        print(f"UNKNOWN ({err}) run=? ignored=?")
        sys.exit(2)
    runnable, ignored, reports, cut, note = leg_results(d, offset, count)
    line, tests = classify(runnable or set(), ignored or set(), {i - offset: r for i, r in reports.items()},
                           count, runnable is not None, cut,
                           group_known(known, meta.get("platform", ""), meta.get("who", ""), runnable or ()),
                           group_gone(known, meta.get("platform", ""), meta.get("who", ""), listed_names([d])))
    # The same line the report writes for this leg: controls.sh reads the first line of this
    # command, so a shape the table cannot read must reach it here too.
    print(leg_line(line, [note] if note else []))
    for (binary, name), t in sorted(tests.items()):
        print(f"  {binary} {name} {t['verdict']} {t['passed']}/{t['of']}")


# ---------------------------------------------------------------- report


def group_results(results_dir, platform, tree, who, members, repeat, images, shapes=None):
    """(runnable, ignored, reports, listed, cut, notes) of one tree, platform and user over its legs;
    SHAPES, when given, gets each (binary::test, shape) of its legs that the reader could not read.

    The legs of one partition run the same tests (their lists must agree); the partitions'
    lists must not share a test, and the group's tests are their union. A repeat has a report
    only when every partition reported it, and its statuses are the partitions' together.
    """
    parts = defaultdict(list)
    for leg in members:
        parts[leg.get("partition", 1)].append(leg)
    runnable, ignored, notes = set(), set(), []
    reports = {i: {} for i in range(1, repeat + 1)}
    listed, cut = True, False
    for part, legs in sorted(parts.items()):
        pr = pi = None
        preps = {}
        for leg in legs:
            d = Path(results_dir) / f"pc-results-{platform}-{tree}-{who}-{leg['leg']}"
            meta = read_kv(d / "meta.env")
            if meta.get("image"):
                images[platform].add(meta["image"])
            if d.is_dir() and [meta.get(k) for k in ("platform", "tree", "who", "leg")] != [platform, tree, who, str(leg["leg"])]:
                listed = False
                notes.append(f"leg {leg['leg']}: its meta.env names another leg")
                continue
            r, ig, reps, leg_cut, note = leg_results(d, leg["offset"], leg["count"], shapes)
            preps.update(reps)
            cut = cut or leg_cut
            if note:
                notes.append(f"leg {leg['leg']}: {note}")
            if r is None:
                listed = False
            elif pr is None:
                pr, pi = r, ig
            elif (r, ig) != (pr, pi):
                listed = False
                notes.append(f"leg {leg['leg']}: its test list differs from another leg's")
        if pr is not None:
            if runnable & pr or ignored & pi:
                listed = False
                notes.append(f"partition {part}: its test list shares tests with another partition's")
            runnable |= pr
            ignored |= pi
        for i in range(1, repeat + 1):
            got = preps.get(i)
            reports[i] = None if got is None or reports[i] is None else {**reports[i], **got}
    return runnable, ignored, reports, listed, cut, notes


def report(results_dir, builds_dir, out_dir, known_path=None):
    env = os.environ
    repeat = int(env["PC_REPEAT"])
    legs = json.loads(env["PC_LEGS_JSON"])
    builds = json.loads(env["PC_BUILDS_JSON"])
    flaky_passes = env.get("PC_FLAKY_PASSES") == "true"
    # KNOWN: every test that checked nothing is on the known-unchecked list for its platform and user.
    passing = ("PASS", "KNOWN", "FLAKY") if flaky_passes else ("PASS", "KNOWN")
    # A list that cannot be read stops the report here, naming it, before it writes any verdict:
    # without it no UNCHECKED test can be read as listed (the summary's rule, sc.py).
    try:
        known = read_known_unchecked(known_path)
    except KU.Unreadable as err:
        print(f"::error::{err}; the platform report stops before its verdicts", file=sys.stderr)
        return 2
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    md = []
    ok = True

    md.append("## Commits")
    md.append("")
    md.append("| what | commit |")
    md.append("|---|---|")
    md.append(f"| workflow ({env.get('GITHUB_REF_NAME', '?')}) | `{env.get('GITHUB_SHA', '?')}` |")
    md.append(f"| head | `{env['PC_HEAD']}` |")
    md.append(f"| base | `{env.get('PC_BASE') or '-'}` |")
    if env.get("PC_PLANT"):
        md.append(f"| plant: its own change applied to head | `{env['PC_PLANT']}`, planted tree `{env.get('PC_PLANT_TREE') or '?'}` |")
    md.append("")
    md.append(f"crates `{env['PC_CRATES']}`, filter `{env['PC_FILTER']}`, {repeat} repeat(s) over "
              f"{env['PC_LEGS']} leg(s), nextest retries {env['PC_RETRIES']} (a pass on a retry "
              f"{'counts as a pass' if flaky_passes else 'fails the run'}), time bound per test "
              f"{env['PC_TIMEOUT_MINUTES']} min, as root on ubuntu: {env['PC_AS_ROOT']}")
    md.append("")

    images = defaultdict(set)
    md.append("## Builds")
    md.append("")
    md.append("| platform | tree | result | cargo cache | build s | plant build s | image | rustc |")
    md.append("|---|---|---|---|---|---|---|---|")
    for b in builds:
        kv = read_kv(Path(builds_dir) / f"pc-build-{b['platform']}-{b['tree']}" / "build.env")
        if not kv:
            ok = False
            md.append(f"| {b['platform']} | {b['tree']} | UNKNOWN (no build record: the job failed early, "
                      "or the scan refused its logs) | | | | | |")
            continue
        images[b["platform"]].add(kv.get("image", "?"))
        result = "built" if kv.get("exit") == "0" else f"FAILED (exit {kv.get('exit', '?')})"
        if kv.get("exit") != "0":
            ok = False
        if kv.get("plant_exit", "") not in ("", "0"):
            ok = False
            result += f"; plant: {kv['plant_exit']}"
        want = env.get("PC_BASE") if b["tree"] == "base" else env["PC_HEAD"]
        if kv.get("sha") != want:
            ok = False
            result += f"; built {kv.get('sha', '?')}, not {want}"
        if env.get("PC_PLANT") and b["tree"] == "head" and kv.get("plant_tree") != env.get("PC_PLANT_TREE"):
            ok = False
            result += f"; planted tree {kv.get('plant_tree', '?')}, not {env.get('PC_PLANT_TREE')}"
        if kv.get("cache_hit") == "true":
            cache = "hit (exact key)"
        elif kv.get("restored_deps", "0") != "0":
            cache = f"hit (key prefix; {kv['restored_deps']} dependency files restored)"
        else:
            cache = "miss (nothing restored)"
        md.append(f"| {b['platform']} | {b['tree']} | {result} | {cache} | {kv.get('seconds', '?')} | "
                  f"{kv.get('plant_seconds', '-')} | {kv.get('image', '?')} | {kv.get('rustc', '?')} |")
    md.append("")

    groups = defaultdict(list)
    for leg in legs:
        groups[(leg["platform"], leg["tree"], leg["who"])].append(leg)
    verdict_rows, test_rows, group_tests, group_lines = [], [], {}, {}
    md.append("## Verdicts")
    md.append("")
    md.append("| platform | tree | user | verdict |")
    md.append("|---|---|---|---|")
    for (platform, tree, who), members in groups.items():
        shapes = []
        runnable, ignored, reports, listed, cut, notes = group_results(results_dir, platform, tree, who, members, repeat,
                                                                      images, shapes)
        line, tests = classify(runnable, ignored, reports, repeat, listed, cut, group_known(known, platform, who, runnable),
                               group_gone(known, platform, who, listed_names(
                                   [Path(results_dir) / f"pc-results-{platform}-{tree}-{who}-{leg['leg']}" for leg in members])))
        line = leg_line(line, notes)
        group_tests[(platform, tree, who)] = tests
        group_lines[(platform, tree, who)] = line
        verdict_rows.append((platform, tree, who, line))
        md.append(f"| {platform} | {tree} | {who} | {line} |")
        # Each test's shapes the reader could not read, in tests.tsv's last column: the leg's
        # line names them all, and a reader of the table sees which failures they are.
        for (binary, test), t in sorted(tests.items()):
            shape = "; ".join(p for n, p in shapes if n == f"{binary}::{test}")
            test_rows.append((platform, tree, who, binary, test, t["verdict"], f"{t['passed']}/{t['of']}",
                              t["FLAKY"], t["FAIL"], t["TIMEOUT"], t["ERROR"] + t["MISSING"], shape))
    md.append("")

    # The run passes when head and base pass everywhere and, with a plant, the plant is caught
    # everywhere: some test fails or times out at the plant and passes at head.
    caught = {}
    for (platform, tree, who), line in group_lines.items():
        if tree != "plant":
            if not line.startswith(passing):
                ok = False
            continue
        th, tp = group_tests.get((platform, "head", who), {}), group_tests[(platform, tree, who)]
        if line.startswith("UNKNOWN") or not tp:
            caught[(platform, who)] = None  # nothing usable ran at the plant: not a blind test
        else:
            caught[(platform, who)] = sorted(k for k, t in tp.items()
                                             if t["verdict"] in ("FAIL", "TIMEOUT") and th.get(k, {}).get("verdict") in passing)
    if any(not keys for keys in caught.values()):
        ok = False

    mixed = {p: sorted(v) for p, v in images.items() if len(v) > 1}
    if mixed:
        ok = False
        md.append("## The runner image changed inside one platform")
        md.append("")
        for p, v in mixed.items():
            md.append(f"- {p}: {', '.join(v)}. The trees did not all run on one image; compare them with care.")
        md.append("")

    shown = [r for r in test_rows if r[5] != "PASS" or len(test_rows) <= 60]
    if shown:
        md.append("## Tests" + ("" if len(shown) == len(test_rows) else " that did not pass every repeat (all in tests.tsv)"))
        md.append("")
        md.append("| platform | tree | user | binary | test | verdict | passed | flaky | failed | timed out | not run |")
        md.append("|---|---|---|---|---|---|---|---|---|---|---|")
        for r in shown[:300]:
            md.append("| " + " | ".join(str(x) for x in r[:4]) + f" | `{r[4]}` | " + " | ".join(str(x) for x in r[5:11]) + " |")
        if len(shown) > 300:
            md.append(f"\n{len(shown) - 300} more rows in tests.tsv (artifact pc-report).")
        md.append("")

    head_only = []
    for (platform, tree, who) in groups:
        if tree == "head" and (platform, "base", who) in groups:
            th, tb = group_tests[(platform, "head", who)], group_tests[(platform, "base", who)]
            keys = sorted(k for k, t in th.items() if t["verdict"] in ("FAIL", "TIMEOUT") and tb.get(k, {}).get("verdict") in passing)
            head_only.append(f"- {platform} {who}, head-only failures (fail at head, pass at base): {len(keys)}"
                             + ("" if not keys else ": " + ", ".join(f"`{k[0]} {k[1]}`" for k in keys[:20])))
    def plant_line(platform, who, keys):
        if keys is None:
            return f"- {platform} {who}: PLANT UNKNOWN: {group_lines[(platform, 'plant', who)]}"
        if not keys:
            return f"- {platform} {who}: PLANT NOT CAUGHT: no test fails at the plant and passes at head"
        return (f"- {platform} {who}: PLANT CAUGHT by {len(keys)} test(s) that fail at the plant and pass at head: "
                + ", ".join(f"`{k[0]} {k[1]}`" for k in keys[:20]))

    plant_lines = [plant_line(platform, who, keys) for (platform, who), keys in caught.items()]
    if head_only or plant_lines:
        md.append("## Comparisons")
        md.append("")
        md.extend(head_only + plant_lines)
        md.append("")

    md.append("Run conclusion: " + ("PASS: head" + (" and base" if env.get("PC_BASE") else "") + " passed everywhere"
                                    + (", and every plant was caught." if caught else ".")
                                    if ok else "not PASS (see the verdicts and comparisons above)."))
    with open(out_dir / "verdicts.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tverdict\n")
        for r in verdict_rows:
            f.write("\t".join(r) + "\n")
    with open(out_dir / "tests.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\tshape\n")
        for r in test_rows:
            f.write("\t".join(str(x) for x in r) + "\n")
    text = "\n".join(md) + "\n"
    (out_dir / "summary.md").write_text(text, encoding="utf-8")
    sys.stdout.write(text)
    return 0 if ok else 1


# ---------------------------------------------------------------- scan

PATTERNS = [
    ("private key block", r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    ("GitHub token", r"\bgh[pousr]_[A-Za-z0-9]{30,}"),
    ("GitHub fine-grained token", r"\bgithub_pat_[A-Za-z0-9_]{40,}"),
    ("AWS access key id", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    ("Slack token", r"\bxox[abposr]-[A-Za-z0-9-]{10,}"),
    ("Slack app token", r"\bxapp-[0-9]-[A-Za-z0-9-]{10,}"),
    ("Slack webhook", r"hooks\.slack\.com/services/[A-Za-z0-9_/]{20,}"),
    ("OpenAI or Anthropic key", r"\bsk-[A-Za-z0-9_-]{20,}"),
    ("Google API key", r"\bAIza[0-9A-Za-z_-]{35}"),
    ("Google OAuth client secret", r"\bGOCSPX-[A-Za-z0-9_-]{20,}"),
    ("Google OAuth access token", r"\bya29\.[0-9A-Za-z_-]{20,}"),
    # A JSON web token, such as the runner's ACTIONS_RUNTIME_TOKEN, which run steps never see.
    ("JSON web token", r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\."),
]


def literals():
    """The run's own secrets as text to look for: its token and every ACTIONS_* value."""
    vals = []
    if os.environ.get("PC_SCAN_TOKEN"):
        vals.append(("the run's GITHUB_TOKEN", os.environ["PC_SCAN_TOKEN"]))
    for k, v in os.environ.items():
        if k.startswith("ACTIONS_") and len(v) >= 16 and not re.fullmatch(r"https?://\S+", v):
            vals.append((k, v))
    return vals


def scan_files(paths, lits):
    regex = re.compile("|".join(f"(?P<p{i}>{p})" for i, (_, p) in enumerate(PATTERNS)).encode())
    hits, count = [], 0
    for root in paths:
        root = Path(root)
        files = [root] if root.is_file() else sorted(p for p in root.rglob("*") if p.is_file())
        for f in files:
            count += 1
            with open(f, "rb") as fh:
                for n, line in enumerate(fh, 1):
                    m = regex.search(line)
                    if m:
                        hits.append((str(f), n, PATTERNS[int(m.lastgroup[1:])][0]))
                    for name, value in lits:
                        if value.encode() in line:
                            hits.append((str(f), n, name))
    return hits, count


def canaries():
    """Token-shaped strings made at run time, so this file holds none."""
    r = random.Random()

    def s(n, alphabet=string.ascii_letters + string.digits):
        return "".join(r.choice(alphabet) for _ in range(n))

    up = string.ascii_uppercase + string.digits
    return [
        ("private key block", "-----BEGIN " + "RSA PRIVATE" + " KEY-----"),
        ("GitHub token", "gh" + "p_" + s(36)),
        ("GitHub fine-grained token", "github" + "_pat_" + s(22) + "_" + s(59)),
        ("AWS access key id", "AK" + "IA" + s(16, up)),
        ("Slack token", "xo" + "xb-" + s(12, string.digits) + "-" + s(24)),
        ("Slack app token", "xa" + "pp-1-" + s(11, up) + "-" + s(30)),
        ("Slack webhook", "https://hooks.slack" + ".com/services/T" + s(10, up) + "/B" + s(10, up) + "/" + s(24)),
        ("OpenAI or Anthropic key", "sk-" + "ant-api03-" + s(40)),
        ("Google API key", "AI" + "za" + s(35)),
        ("Google OAuth client secret", "GOC" + "SPX-" + s(28)),
        ("Google OAuth access token", "ya" + "29." + s(60)),
        ("JSON web token", "ey" + "J" + s(20) + ".ey" + "J" + s(40) + "." + s(43)),
    ]


def scan_selftest():
    """The planted-token control: every pattern finds its canary; known lookalikes pass."""
    bad = []
    token = "gh" + "s_" + "".join(random.choice(string.ascii_letters) for _ in range(36))
    lits = [("the run's GITHUB_TOKEN", token)]
    with tempfile.TemporaryDirectory() as d:
        f = Path(d) / "planted.log"
        # The token sits inside a word, where no pattern sees it: only the literal check can.
        for name, value in canaries() + [("the run's GITHUB_TOKEN", "x" + token + "x")]:
            f.write_text(f"before\nsome log text {value} more text\nafter\n", encoding="utf-8")
            hits, _ = scan_files([d], lits)
            if not any(h[2] == name and h[1] == 2 for h in hits):
                bad.append(f"planted {name} not found")
        f.write_text("sk-short AKIA1234 ghp_short xoxb- BEGIN PUBLIC KEY risk-free-task-name "
                     "test(/^ghp_/) AIza eyJhbGciOi.short\n", encoding="utf-8")
        hits, _ = scan_files([d], lits)
        if hits:
            bad.append(f"lookalikes matched: {sorted({h[2] for h in hits})}")
    return bad


def scan(paths):
    bad = scan_selftest()
    if bad:
        for b in bad:
            print(f"SCAN CONTROL FAILED: {b}")
        print("::error::the scan missed its own planted tokens; nothing is uploaded")
        return 2
    print(f"SCAN CONTROL ok: {len(PATTERNS)} patterns and the token literal found their planted canaries")
    if not os.environ.get("PC_SCAN_TOKEN"):
        print("::error::SCAN UNKNOWN: PC_SCAN_TOKEN is empty, so the run's own token cannot be looked for")
        return 1
    lits = literals()
    present = [p for p in paths if Path(p).exists()]
    if not present:
        print(f"::error::SCAN UNKNOWN: none of {' '.join(paths)} exists; nothing to upload")
        return 1
    hits, count = scan_files(present, lits)
    if count == 0:
        print(f"::error::SCAN UNKNOWN: {' '.join(present)} holds no file; nothing to upload")
        return 1
    if hits:
        for f, line, name in hits[:50]:
            print(f"SCAN MATCH {f}:{line}: {name}")
        print(f"::error::{len(hits)} matches in {count} files; the upload is skipped")
        return 1
    print(f"SCAN clean: {count} files, {len(PATTERNS)} patterns, {len(lits)} literal values")
    return 0


# ---------------------------------------------------------------- controls on hand-made inputs


def _junit(runs):
    """A JUnit report shaped like nextest's. runs: one list of (binary, name, kind) per sub-run;
    kind pass|fail|timeout|flaky|error|leak|skip|unchecked|said-unchecked|noisy-fail|
    later-line-marker|retry-unchecked|unchecked-twice|unchecked-then-fail|unchecked-then-error|
    alone-failed|alone-unchecked|retry-nested-failed|retry-nested-unchecked|unchecked-then-flaky.
    More than one sub-run
    names suites @stress-N. `unchecked` is a row whose panic payload starts with the UNKNOWN marker,
    `said-unchecked` one that printed it and passed (the report holds a passing row's output only
    with keep_success_output), `noisy-fail` a real failure whose own output held the marker,
    `later-line-marker` an assertion failure whose payload has the marker on a later line,
    `retry-unchecked` a failed attempt and then a retry that passed and printed the marker,
    `unchecked-twice` two attempts that each checked nothing, `unchecked-then-fail` an attempt
    that checked nothing and a retry that genuinely failed, and `unchecked-then-error` an attempt
    that checked nothing and a retry nextest could not run to its end (<rerunError>)."""
    root = ET.Element("testsuites")
    for index, cases in enumerate(runs):
        suites = {}
        for binary, name, kind in cases:
            suite = suites.get(binary)
            if suite is None:
                suite_name = binary + (f"@stress-{index}" if len(runs) > 1 else "")
                suite = suites[binary] = ET.SubElement(root, "testsuite", name=suite_name)
            case = ET.SubElement(suite, "testcase", name=name, classname=binary)
            panic = f"thread '{name}' panicked at src/lib.rs:1:1"
            if kind == "fail":
                ET.SubElement(case, "failure", type="test failure with exit code 101", message=panic)
            elif kind == "timeout":
                ET.SubElement(case, "failure", type="test timeout")
            elif kind == "flaky":
                ET.SubElement(case, "flakyFailure", type="test failure with exit code 101", message=panic)
            elif kind == "error":
                ET.SubElement(case, "error", type="execution failure")
            elif kind == "leak":
                ET.SubElement(case, "error", type="test exited with code 0, but leaked handles so was marked failed")
            elif kind == "skip":
                ET.SubElement(case, "skipped", message="Skipped: test ignored")
            elif kind == "unchecked":
                mark = "UNKNOWN: this row checked nothing"
                ET.SubElement(case, "failure", type="test failure with exit code 101",
                              message=panic).text = f"{panic}:\n{mark}\nstack backtrace:\n"
            elif kind == "said-unchecked":
                ET.SubElement(case, "system-err").text = "UNKNOWN: this row checked nothing\n"
            elif kind == "noisy-fail":
                ET.SubElement(case, "failure", type="test failure with exit code 101",
                              message=panic).text = f"{panic}:\nassertion failed\n"
                ET.SubElement(case, "system-err").text = "UNKNOWN: an earlier part was not checked\n"
            elif kind == "later-line-marker":
                ET.SubElement(case, "failure", type="test failure with exit code 101", message=panic).text = (
                    f"{panic}:\nassertion `left == right` failed\n  left: 1\n right: 2\n"
                    "UNKNOWN: a diagnostic line, not the payload's first\n")
            elif kind == "retry-unchecked":
                ET.SubElement(case, "flakyFailure", type="test failure with exit code 101",
                              message=panic).text = f"{panic}:\nassertion failed\n"
                ET.SubElement(case, "system-err").text = "UNKNOWN: this row checked nothing\n"
            elif kind in ("unchecked-twice", "unchecked-then-fail", "unchecked-then-error"):
                mark = f"{panic}:\nUNKNOWN: this row checked nothing\n"
                ET.SubElement(case, "failure", type="test failure with exit code 101", message=panic).text = mark
                tag = "rerunError" if kind == "unchecked-then-error" else "rerunFailure"
                ET.SubElement(case, tag, type="execution failure" if tag == "rerunError"
                              else "test failure with exit code 101", message=panic).text = (
                    mark if kind == "unchecked-twice" else "could not complete retry\n")
            elif kind in ("alone-failed", "alone-unchecked"):
                # A test that ran itself again in a child process (pi-vfs dir_handle::alone). nextest
                # takes the last panic header for the element's text: the child's, whose payload
                # says UNKNOWN. The test's own panic, first in its output, is a failure
                # (alone-failed) or says UNKNOWN itself (alone-unchecked).
                child = f"thread '{name}' (72) panicked at src/tests.rs:9:9:\nUNKNOWN: not root; nothing was checked\n"
                ET.SubElement(case, "failure", type="test failure with exit code 101",
                              message=panic).text = child
                own = (f"{name} failed in a process of its own:\n\nrunning 1 test\n\n{child}" if kind == "alone-failed"
                       else f"UNKNOWN: not root; nothing was checked\n({name} said so in a process of its own)\n")
                ET.SubElement(case, "system-err").text = f"\nthread '{name}' (70) panicked at src/mod.rs:1:1:\n{own}"
            elif kind in ("retry-nested-failed", "retry-nested-unchecked"):
                # A test that checked nothing on its first attempt and failed its retry. nextest
                # writes each retry's output inside the retry's own element (the case's streams are
                # the first attempt's). The retry's element text is its child's UNKNOWN panic, the
                # last header nextest found; the retry's own output holds the test's own panic first:
                # a real assertion (retry-nested-failed) or its own UNKNOWN (retry-nested-unchecked).
                mark = f"{panic}:\nUNKNOWN: this row checked nothing\n"
                ET.SubElement(case, "failure", type="test failure with exit code 101", message=panic).text = mark
                child = f"thread '{name}' (72) panicked at src/tests.rs:9:9:\nUNKNOWN: not root; nothing was checked\n"
                retry = ET.SubElement(case, "rerunFailure", type="test failure with exit code 101", message=panic)
                retry.text = child
                first = "assertion failed: the cleanup ran" if kind == "retry-nested-failed" else "UNKNOWN: this row checked nothing"
                ET.SubElement(retry, "system-err").text = f"\nthread '{name}' (70) panicked at src/mod.rs:1:1:\n{first}\n{child}"
                ET.SubElement(case, "system-err").text = f"\n{mark}"
            elif kind == "unchecked-then-flaky":
                # nextest's flaky-fail: a <failure> whose panic says UNKNOWN beside a flaky attempt that
                # genuinely failed.
                ET.SubElement(case, "failure", type="test failure with exit code 101",
                              message=panic).text = f"{panic}:\nUNKNOWN: this row checked nothing\n"
                ET.SubElement(case, "flakyFailure", type="test failure with exit code 101",
                              message=panic).text = f"{panic}:\nassertion failed\n"
    return ET.tostring(root)


def classifier_selftest():
    rows = []
    with tempfile.TemporaryDirectory() as d:
        def reports(*per_repeat):
            """One report per repeat, as separate plain runs (None: no report)."""
            out = {}
            for i, cases in enumerate(per_repeat, 1):
                if cases is None:
                    out[i] = None
                    continue
                f = Path(d) / f"j{i}.xml"
                f.write_bytes(_junit([cases]))
                out[i] = junit_runs(f).get(0, {})
            return out

        def lst(runnable, ignored=(), unmatched=()):
            suites = defaultdict(lambda: {"testcases": {}})
            for b, n in runnable:
                suites[b]["testcases"][n] = {"ignored": False, "filter-match": {"status": "matches"}}
            for b, n in ignored:
                suites[b]["testcases"][n] = {"ignored": True, "filter-match": {"status": "matches"}}
            for b, n in unmatched:
                suites[b]["testcases"][n] = {"ignored": False, "filter-match": {"status": "mismatch", "reason": "expression"}}
            f = Path(d) / "list.json"
            f.write_text(json.dumps({"rust-suites": suites}), encoding="utf-8")
            return list_sets(f)

        eleven = [("pi-shell", f"a::t{i}") for i in range(11)]
        r, ig = lst(eleven, [("pi-shell", "a::slow")], [("pi-shell", "b::other")])
        rows.append(("11 passed + 1 ignored (TxtBusy2's case)", "PASS (11 passed in 1 of 1 repeats) run=11 ignored=1",
                     classify(r, ig, reports([(b, n, "pass") for b, n in eleven] + [("pi-shell", "a::slow", "skip")]), 1)))
        r, ig = lst([], [("pi-shell", "a::x"), ("pi-shell", "a::y")])
        rows.append(("only ignored tests", "UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored=2",
                     classify(r, ig, reports([]), 1)))
        r, ig = lst([], [], [("pi-shell", "b::other")])
        rows.append(("matches nothing (a blind spot)", "UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored=0",
                     classify(r, ig, reports([]), 1)))
        two = [("pi-shell", "a::x"), ("pi-shell", "a::y")]
        r, ig = lst(two)
        rows.append(("a selected test failed", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")]), 1)))
        rows.append(("a selected test ran past the time bound", "TIMEOUT (1 past the time bound: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "timeout")]), 1)))
        rt, igt = lst([("pi-shell", "a::waits_for_a_timeout")])
        rows.append(("a failed test whose name holds 'timeout' is FAIL, not TIMEOUT",
                     "FAIL (1 failed: pi-shell a::waits_for_a_timeout)",
                     classify(rt, igt, reports([("pi-shell", "a::waits_for_a_timeout", "fail")]), 1)))
        rows.append(("failed once, passed on the nextest retry", "FLAKY (1 passed only on a retry: pi-shell a::x)",
                     classify(r, ig, reports([("pi-shell", "a::x", "flaky"), ("pi-shell", "a::y", "pass")]), 1)))
        rows.append(("no report for a repeat (a crash, a failed build)", "UNKNOWN (no JUnit report for repeat 2)",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass")], None), 2)))
        rows.append(("a selected test missing from the report (counts do not add up)", "UNKNOWN (1 tests missing",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass")]), 1)))
        rows.append(("a test that could not start", "UNKNOWN (1 tests missing from a report or not started: pi-shell a::y)",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "error")]), 1)))
        rows.append(("a test nextest failed for leaked handles", "FAIL (1 failed: pi-shell a::y)",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "leak")]), 1)))
        # A row that cannot check what it is for says so, and never reads PASS or FAIL.
        marked = classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked")]), 1)
        rows.append(("a row that panicked with the UNKNOWN marker",
                     "UNKNOWN (1 checked nothing and said so: pi-shell a::y) run=2 ignored=0", marked))
        rows.append(("a row that printed the marker and passed (keep_success_output)",
                     "UNKNOWN (1 checked nothing and said so: pi-shell a::y)",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "said-unchecked")]), 1)))
        unchecked = marked[1][("pi-shell", "a::y")]
        rows.append(("  the row that checked nothing is neither a pass nor a failure", "UNCHECKED 0/1",
                     (f"{unchecked['verdict']} {unchecked['passed']}/{unchecked['of']}", None)))
        # Control: a real failure whose output holds the marker from an earlier line is a failure.
        rows.append(("a failure whose own output holds the marker", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "noisy-fail")]), 1)))
        # Control: a marked row in one repeat and a failure in another is a failure.
        rows.append(("a row marked in one repeat and failed in another", "FAIL (1 failed: pi-shell a::y)",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked")],
                                             [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")]), 2)))
        # Control: the marker counts only as a panic payload's first line. A failure's own
        # diagnostics can hold `UNKNOWN:` on a later line, and that failure stands.
        rows.append(("a failure whose payload holds the marker on a later line",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "later-line-marker")]), 1)))
        # nextest's element text can be a child's panic held in the test's own failure payload: the
        # test's own output says what its thread said first. Red before (sami-checks run
        # 52691183021, Rust mutant RM2): the failed parent read UNCHECKED. The control: a parent
        # whose own panic says UNKNOWN reads as having checked nothing.
        rows.append(("a test whose element text is its child's UNKNOWN but whose own panic failed",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "alone-failed")]), 1)))
        rows.append(("  the control: its own panic says UNKNOWN",
                     "UNKNOWN (1 checked nothing and said so: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "alone-unchecked")]), 1)))
        # An attempt that genuinely failed is evidence; one that checked nothing is not. A row with
        # both failed, whichever order nextest ran them in.
        retried = classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "retry-unchecked")]), 1)
        rows.append(("a row that failed and then checked nothing on its retry",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0", retried))
        failed_retry = retried[1][("pi-shell", "a::y")]
        rows.append(("  the row that failed and then checked nothing is a failure, not a flake",
                     "FAIL 0/1", (f"{failed_retry['verdict']} {failed_retry['passed']}/{failed_retry['of']}", None)))
        rows.append(("a row that checked nothing and then failed on its retry",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked-then-fail")]), 1)))
        rows.append(("a row that checked nothing and whose retry could not run to its end",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked-then-error")]), 1)))
        # A retry's output is inside its own element (the shared table's attempt_output), and its
        # word is read against that output, not the first attempt's. Red before (the LL Sol review,
        # finding 1): the retry read as having checked nothing, and the row UNCHECKED. The control:
        # a retry whose own output says UNKNOWN only checked nothing.
        rows.append(("a retry whose element text is its child's UNKNOWN and whose own output holds a real panic",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "retry-nested-failed")]), 1)))
        rows.append(("  the control: the retry's own output says UNKNOWN only",
                     "UNKNOWN (1 checked nothing and said so: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "retry-nested-unchecked")]), 1)))
        # A <failure> that says UNKNOWN beside a flaky attempt that failed (nextest's flaky-fail) is
        # a failure, as sc.py's junit_cases reads it. Red before (the LL Anthropic review, F8):
        # UNCHECKED. The control: the same <failure> alone checked nothing.
        rows.append(("a row that checked nothing beside a flaky attempt that failed",
                     "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked-then-flaky")]), 1)))
        rows.append(("  the control: the same <failure> alone",
                     "UNKNOWN (1 checked nothing and said so: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked")]), 1)))
        # One table for every consumer of a test result (.github/sami/nextest_outcomes.py). Each
        # shape in it, carried by a case whose panic payload says it checked nothing: this reader's
        # status must be what the table reads for that shape, so the three consumers agree.
        def one_case(elements, name="a::y", binary="pi-shell"):
            root = ET.Element("testsuites")
            suite = ET.SubElement(root, "testsuite", name=binary)
            case = ET.SubElement(suite, "testcase", name=name, classname=binary)
            for tag, type_, text in elements:
                ET.SubElement(case, tag, type=type_).text = text
            f = Path(d) / "shape.xml"
            f.write_bytes(ET.tostring(root))
            return junit_runs(f)[0][(binary, name)]

        own_mark = "thread 'a::y' (7) panicked at src/lib.rs:1:1:\nUNKNOWN: this row checked nothing\n"
        as_status = {"timeout": "TIMEOUT", "fail": "FAIL", "error": "ERROR", "unchecked": "UNCHECKED"}
        disagree = []
        for tag, type_, _ in OUTCOMES.SHAPES:
            elements = [(tag, type_, own_mark)]
            if tag in ("rerunFailure", "rerunError"):
                elements.insert(0, ("failure", "test failure with exit code 101", own_mark))
            got = one_case(elements)
            unchecked = bool(unchecked_payload(tag, type_, own_mark, ("a::y", "pi-shell::a::y")))
            want = as_status[OUTCOMES.reads(tag, type_, unchecked)]
            if got != want:
                disagree.append(f"<{tag}> type {type_!r}: {got}, the table reads {want}")
        shapes = len(OUTCOMES.SHAPES)
        rows.append(("every shape of the shared table reads as the table says",
                     f"all {shapes} shapes agree",
                     (f"all {shapes} shapes agree" if not disagree else "; ".join(disagree), None)))
        # The reader's shapes, each red before this round: an outcome that names a timeout, a leak
        # or a process that could not run is a failure, whatever the panic in it says; a panic from
        # another thread is not the test saying it checked nothing.
        rows.append(("a timeout whose panic payload says the row checked nothing", "TIMEOUT",
                     (one_case([("failure", "test timeout", own_mark)]), None)))
        rows.append(("a retry that timed out after the same payload", "TIMEOUT",
                     (one_case([("failure", "test failure with exit code 101", own_mark),
                                ("rerunFailure", "test timeout", own_mark)]), None)))
        rows.append(("a leak failure whose text says the row checked nothing", "FAIL",
                     (one_case([("error", "test exited with code 0, but leaked handles so was marked failed",
                                 own_mark)]), None)))
        rows.append(("a retry nextest could not run, whose text says the row checked nothing", "FAIL",
                     (one_case([("failure", "test failure with exit code 101", own_mark),
                                ("rerunError", "execution failure", own_mark)]), None)))
        rows.append(("the only panic in the attempt is another thread's", "FAIL",
                     (one_case([("failure", "test failure with exit code 101",
                                 "thread '<unnamed>' (8) panicked at src/lib.rs:1:1:\n"
                                 "UNKNOWN: a helper could not check\n")]), None)))
        rows.append(("  control: the row's own thread said it", "UNCHECKED",
                     (one_case([("failure", "test failure with exit code 101", own_mark)]), None)))
        # The table is closed: a type no row of it names is a failure of the test — never a pass,
        # never UNCHECKED — and the leg reads UNKNOWN naming this file, the test and the type.
        # A type that holds a word of its own (`test infrastructure failure`) is such a shape:
        # only `test`, `benchmark` and `script` name the unit's kind.
        for type_, label in (("test wat", "a type the table does not name"),
                             ("test infrastructure failure", "a type that reads like a plain failure")):
            rows.append((f"{label} is a failure, not an attempt that checked nothing", "FAIL",
                         (one_case([("failure", type_, own_mark)]), None)))
            leg = Path(d) / f"shape-leg-{type_.replace(' ', '-')}"
            leg.mkdir()
            (leg / "meta.env").write_text("list_exit=0\n", encoding="utf-8")
            (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
                "a::y": {"ignored": False, "filter-match": {"status": "matches"}}}}}}), encoding="utf-8")
            (leg / "junit.xml").write_text('<testsuites><testsuite name="pi-shell"><testcase name="a::y" '
                                           f'classname="pi-shell"><failure type="{type_}"/></testcase>'
                                           "</testsuite></testsuites>", encoding="utf-8")
            rs, igs, reps, cuts, shape_note = leg_results(leg, 0, 1)
            rows.append((f"  and {label} makes the leg UNKNOWN, named with the test and the type",
                         f"{Path(__file__).name}: a result this reader has no row for: pi-shell::a::y: "
                         f"nextest_outcomes.py:", (shape_note, None)))
            rows.append(("  and the type it could not read is in that note", "named",
                         ("named" if type_ in shape_note else f"not named: {shape_note}", None)))
            # What the reader did read of that repeat stands beside the note: every test keeps the
            # verdict it earned, and the one whose shape has no row keeps the failure its element
            # already is. Dropping the repeat read the whole leg as "no JUnit report", so a passing
            # test of it read as missing.
            rows.append((f"  and the repeat it read stands: {label} still fails its own test",
                         "FAIL (1 failed: pi-shell a::y) run=1 ignored=0",
                         (classify(rs or set(), igs or set(), reps, 1, rs is not None)[0], None)))
        # A flaky case (an attempt failed, the last passed) carries a type on each failed attempt.
        # Where a report counts a pass on a retry as a pass, that is the one place a shape the
        # table cannot read could pass the gate, so the attempts of a flaky case are read too.
        for type_, want in (("test infrastructure failure", "UNKNOWN ("), ("test failure with exit code 101", "FLAKY (")):
            leg = Path(d) / f"flaky-leg-{type_.replace(' ', '-')}"
            leg.mkdir()
            (leg / "meta.env").write_text("list_exit=0\n", encoding="utf-8")
            (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
                "a::y": {"ignored": False, "filter-match": {"status": "matches"}}}}}}), encoding="utf-8")
            (leg / "junit.xml").write_text('<testsuites><testsuite name="pi-shell"><testcase name="a::y" '
                                           f'classname="pi-shell"><flakyFailure type="{type_}"/></testcase>'
                                           "</testsuite></testsuites>", encoding="utf-8")
            rs, igs, reps, cuts, note = leg_results(leg, 0, 1)
            line = leg_line(classify(rs or set(), igs or set(), reps, 1, rs is not None)[0], [n for n in [note] if n])
            rows.append((f"a flaky attempt of type {type_!r} reads {want.split(' ')[0]}", want, (line, None)))
            # The case's own row, not only the leg: an attempt whose shape has no row is a failure
            # of that test, as a direct one is. The reader cannot say its retry undid what it did,
            # so counting the last attempt as a pass would publish a pass inside an UNKNOWN leg.
            t = classify(rs or set(), igs or set(), reps, 1, rs is not None)[1][("pi-shell", "a::y")]
            rows.append((f"  and the case's own row reads {'FAIL' if want.startswith('UNKNOWN') else 'FLAKY'}",
                         "FAIL 0/1" if want.startswith("UNKNOWN") else "FLAKY 1/1",
                         (f"{t['verdict']} {t['passed']}/{t['of']}", None)))
            # `pc.py verdict LEG` writes the line controls.sh reads: the same line the report
            # writes for that leg, the UNKNOWN among it.
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                verdict(leg)
            rows.append(("  and `pc.py verdict` prints that same line", want,
                         (printed.getvalue().splitlines()[0], None)))
            if want.startswith("UNKNOWN"):
                rows.append(("  the leg's line names the test and the type it could not read", "named",
                             ("named" if "pi-shell::a::y" in line and type_ in line else f"not named: {line}", None)))
        # A retry element alone on its case, with no <failure> or <error>: nextest writes a retry
        # only beside the failure it retried, so no row reads one alone, whatever its type. The case
        # is a failure, never a pass, and the leg reads UNKNOWN naming the test and the shape. Red
        # before: a lone element of a type the table names read PASS, and its leg read PASS.
        for type_ in ("test failure with exit code 101", "test wat"):
            rows.append((f"a <rerunFailure> of type {type_!r} alone on its case is a failure", "FAIL",
                         (one_case([("rerunFailure", type_, "thread 'a::y' (7) panicked at src/lib.rs:1:1:\n"
                                     "left 1, right 2\n")]), None)))
            leg = Path(d) / f"alone-leg-{type_.replace(' ', '-')}"
            leg.mkdir()
            (leg / "meta.env").write_text("list_exit=0\n", encoding="utf-8")
            (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
                "a::y": {"ignored": False, "filter-match": {"status": "matches"}}}}}}), encoding="utf-8")
            (leg / "junit.xml").write_text('<testsuites><testsuite name="pi-shell"><testcase name="a::y" '
                                           f'classname="pi-shell"><rerunFailure type="{type_}"/></testcase>'
                                           "</testsuite></testsuites>", encoding="utf-8")
            rs, igs, reps, cuts, note = leg_results(leg, 0, 1)
            line = leg_line(classify(rs or set(), igs or set(), reps, 1, rs is not None)[0], [n for n in [note] if n])
            rows.append(("  and the leg reads UNKNOWN, naming the test and the shape", "UNKNOWN (", (line, None)))
            rows.append(("  the leg's line names the test and the lone element", "named",
                         ("named" if "pi-shell::a::y" in line and "<rerunFailure> with no <failure> or <error>" in line
                          else f"not named: {line}", None)))
        rows.append(("a row that checked nothing on every attempt",
                     "UNKNOWN (1 checked nothing and said so: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "unchecked-twice")]), 1)))
        rows.append(("a test the list did not select in the report", "UNKNOWN (the reports hold 1 tests",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass"), ("pi-shell", "c::z", "pass")]), 1)))
        # A test the list did not select is named, with what the reports read of it, on the line that
        # says the leg failed too: the failure the leg counted must not hide it. Red before: the line
        # named the counted failure alone. The control: the same failure with no such test names none.
        line, _ = classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail"), ("pi-shell", "c::z", "fail")]), 1)
        rows.append(("a failure beside a test the list did not select names that test", "named",
                     ("named" if line == "FAIL (1 failed: pi-shell a::y) run=2 ignored=0 (and the reports hold 1 tests the list "
                      "did not select: pi-shell c::z (FAIL))" else f"not named: {line}", None)))
        line, _ = classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")]), 1)
        rows.append(("  the control: the failure alone names no such test", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     (line if "did not select" not in line else f"named: {line}", None)))
        line, _ = classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "timeout"), ("pi-shell", "c::z", "pass")]), 1)
        rows.append(("a time-out beside a test the list did not select names that test", "named",
                     ("named" if line == "TIMEOUT (1 past the time bound: pi-shell a::y) run=2 ignored=0 (and the reports hold 1 "
                      "tests the list did not select: pi-shell c::z (PASS))" else f"not named: {line}", None)))
        rows.append(("ignored tests outside the filter in the report are not counted", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass"), ("pi-shell", "z::ign", "skip")]), 1)))
        rows.append(("no test list (no archive, the leg did not run)", "UNKNOWN (no test list",
                     classify(set(), set(), {}, 1, listed=False)))
        # A leg the deadline stopped inside its second repeat: the stopped test (an abort, which
        # nextest writes as a failure) must not read FAIL, here or in the head-only list.
        leg = Path(d) / "cut"
        leg.mkdir()
        (leg / "meta.env").write_text("list_exit=0\ncancelled=deadline\n", encoding="utf-8")
        (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
            n: {"ignored": False, "filter-match": {"status": "matches"}} for _, n in two}}}}), encoding="utf-8")
        (leg / "junit.xml").write_bytes(_junit([[("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass")],
                                                [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")]]))
        rc, igc, repc, cutc, _ = leg_results(leg, 0, 2)
        line, tests = classify(rc, igc, repc, 2, True, cutc)
        rows.append(("a leg its deadline stopped in repeat 2", "UNKNOWN (cut short by the leg's deadline after 1 of 2", (line, tests)))
        rows.append(("  the test it stopped is not a FAIL", "UNKNOWN 1/2",
                     (f"{tests[('pi-shell', 'a::y')]['verdict']} {tests[('pi-shell', 'a::y')]['passed']}/2", None)))
        (leg / "junit.xml").write_bytes(_junit([[("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")],
                                                [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass")]]))
        rows.append(("a failure in a finished repeat of a cut leg stands", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0 (cut short",
                     classify(*leg_results(leg, 0, 2)[:3], 2, True, True)))
        # A stress run of 3: one JUnit report, suites named @stress-0..2, repeat 2 fails.
        f = Path(d) / "stress.xml"
        f.write_bytes(_junit([
            [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass")],
            [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")],
            [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass")],
        ]))
        runs = junit_runs(f)
        line, tests = classify(r, ig, {s + 1: runs.get(s) for s in range(3)}, 3)
        rows.append(("stress run of 3, one failed: FAIL", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0", (line, tests)))
        per = tests[("pi-shell", "a::y")]
        rows.append(("per-test count n/N", "2/3", (f"{per['passed']}/{per['of']}", None)))
        rows.append(("a stress run that stopped after 2 of 3", "UNKNOWN (no JUnit report for repeat 3)",
                     classify(r, ig, {1: runs.get(0), 2: runs.get(2), 3: runs.get(3)}, 3)))
    bad = 0
    for name, want, (got, _) in rows:
        if got.startswith(want):
            print(f"OK       {name}: {got}")
        else:
            print(f"MISMATCH {name}: want {want!r}, got {got!r}")
            bad = 1
    return bad


def partition_selftest():
    """Two partitions of one group: disjoint lists read as one; a shared test, or a partition
    with no report, is UNKNOWN."""
    rows = []
    with tempfile.TemporaryDirectory() as d:
        def leg(n, part, tests, kinds=None):
            f = Path(d) / f"pc-results-macos-head-user-{n}"
            f.mkdir(exist_ok=True)
            (f / "meta.env").write_text(f"platform=macos\ntree=head\nwho=user\nleg={n}\nlist_exit=0\n", encoding="utf-8")
            (f / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
                t: {"ignored": False, "filter-match": {"status": "matches"}} for t in tests}}}}), encoding="utf-8")
            if kinds is not None:
                (f / "junit.xml").write_bytes(_junit([[("pi-shell", t, k) for t, k in zip(tests, kinds)]]))
            return {"platform": "macos", "tree": "head", "who": "user", "leg": n, "offset": 0, "count": 1,
                    "partition": part, "partitions": 2}

        def verdict(members):
            r, ig, reps, listed, cut, notes = group_results(d, "macos", "head", "user", members, 1, defaultdict(set))
            return classify(r, ig, reps, 1, listed, cut)[0] + (" (" + "; ".join(notes) + ")" if notes else "")

        a, b = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"]), leg(2, 2, ["b::z"], ["fail"])
        rows.append(("two partitions, one failure", "FAIL (1 failed: pi-shell b::z) run=3", verdict([a, b])))
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("two partitions, all passed", "PASS (3 passed in 1 of 1 repeats) run=3", verdict([a, b])))
        b = leg(2, 2, ["a::y", "b::z"], ["pass", "pass"])
        rows.append(("partitions that share a test", "UNKNOWN (no test list", verdict([a, b])))
        b = leg(2, 2, ["b::z"])
        (Path(d) / "pc-results-macos-head-user-2" / "junit.xml").unlink()
        rows.append(("a partition with no report", "UNKNOWN (no JUnit report for repeat 1)", verdict([a, b])))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got.startswith(want) else 'MISMATCH'} partitions: {name}: {got}")
        bad |= not got.startswith(want)
    return int(bad)


def shapes_selftest():
    """Several tests of one leg with shapes no row of the table names: the leg's line names every
    test with its shape, and tests.tsv gives each test its own. Two tests of one shape are two
    results the reader cannot read; reading them as one named only the first, and the second read
    as a plain failure in the table. The control: two shapes, one test each."""
    rows = []
    env = {"PC_REPEAT": "1", "PC_BUILDS_JSON": "[]", "PC_LEGS": "1", "PC_HEAD": "0" * 40, "PC_CRATES": "pi-shell",
           "PC_FILTER": "all()", "PC_RETRIES": "1", "PC_FLAKY_PASSES": "true", "PC_TIMEOUT_MINUTES": "3",
           "PC_AS_ROOT": "false", "PC_LEGS_JSON": json.dumps([{"platform": "windows", "tree": "head", "who": "user",
                                                               "leg": 1, "offset": 0, "count": 1}])}
    for label, second in (("two tests of one shape", "test wat"), ("  the control: two shapes, one test each", "test wot")):
        with tempfile.TemporaryDirectory() as d:
            leg = Path(d) / "pc-results-windows-head-user-1"
            leg.mkdir()
            (leg / "meta.env").write_text("platform=windows\ntree=head\nwho=user\nleg=1\nlist_exit=0\n", encoding="utf-8")
            (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
                t: {"ignored": False, "filter-match": {"status": "matches"}} for t in ("first", "second", "clean")}}}}),
                encoding="utf-8")
            (leg / "junit.xml").write_text(
                '<testsuites><testsuite name="pi-shell">'
                '<testcase classname="pi-shell" name="first"><flakyFailure type="test wat"/></testcase>'
                f'<testcase classname="pi-shell" name="second"><flakyFailure type="{second}"/></testcase>'
                '<testcase classname="pi-shell" name="clean"/></testsuite></testsuites>', encoding="utf-8")
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed):
                verdict(leg)
            line = printed.getvalue().splitlines()[0]
            named = [f"pi-shell::{t}: nextest_outcomes.py:{OUTCOMES.TYPES_AT}: no row names a <flakyFailure> of type {y!r}"
                     for t, y in (("first", "test wat"), ("second", second))]
            rows.append((f"{label}: `pc.py verdict` names each test with its shape", "named",
                         "named" if all(n in line for n in named) else f"not named: {line}"))
            kept = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    report(d, Path(d) / "builds", Path(d) / "out")
            finally:
                for k, v in kept.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            lines = [l.split("\t") for l in (Path(d) / "out" / "tests.tsv").read_text(encoding="utf-8").splitlines()]
            table = [dict(zip(lines[0], l)) for l in lines[1:]]
            got = {r["test"]: (r["verdict"], r.get("shape", "").endswith(f"<flakyFailure> of type {y!r}; add one to TYPES") if y
                               else r.get("shape", "")) for r in table
                   for y in [{"first": "test wat", "second": second}.get(r["test"])]}
            rows.append((f"{label}: tests.tsv gives each test its shape", "each",
                         "each" if got == {"first": ("FAIL", True), "second": ("FAIL", True), "clean": ("PASS", "")}
                         else f"not each: {got}"))
            verdicts = (Path(d) / "out" / "verdicts.tsv").read_text(encoding="utf-8")
            rows.append((f"{label}: the report's verdict names each test with its shape", "named",
                         "named" if all(n in verdicts for n in named) else f"not named: {verdicts}"))
    # No cap on the names: eight tests of one shape are eight named.
    with tempfile.TemporaryDirectory() as d:
        leg = Path(d) / "pc-results-windows-head-user-1"
        leg.mkdir()
        many = [f"t{i}" for i in range(8)]
        (leg / "meta.env").write_text("list_exit=0\n", encoding="utf-8")
        (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
            t: {"ignored": False, "filter-match": {"status": "matches"}} for t in many}}}}), encoding="utf-8")
        (leg / "junit.xml").write_text('<testsuites><testsuite name="pi-shell">' + "".join(
            f'<testcase classname="pi-shell" name="{t}"><flakyFailure type="test wat"/></testcase>' for t in many)
            + "</testsuite></testsuites>", encoding="utf-8")
        note = leg_results(leg, 0, 1)[4]
        rows.append(("eight tests of one shape: the leg's note names all eight", "8 named",
                     f"{sum(f'pi-shell::{t}: nextest_outcomes.py:' in note for t in many)} named"))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got.startswith(want) else 'MISMATCH'} shapes: {name}: {got}")
        bad |= not got.startswith(want)
    return int(bad)


def known_unchecked_selftest():
    """The known-unchecked list on the platform rows (.github/sami/known_unchecked.py, which sc.py
    reads too): a listed UNCHECKED test reads KNOWN with its reason, an unlisted one UNKNOWN naming
    it, a listed test that passed is named stale, FLAKY and a failure outrank KNOWN, the list's keys
    are the platform, the leg's user, the crate and <binary>::<test>, and a list that cannot be read
    stops `report` (exit 2, naming it, no verdict written) and `verdict`."""
    rows = []
    with tempfile.TemporaryDirectory() as d:
        d = Path(d)

        def reports(cases):
            f = d / "j.xml"
            f.write_bytes(_junit([cases]))
            return {1: junit_runs(f).get(0, {})}

        two = {("pi-vfs", "a::x"), ("pi-vfs", "a::y")}
        why = {("pi-vfs", "a::y"): "no leg has it"}
        unchecked = reports([("pi-vfs", "a::x", "pass"), ("pi-vfs", "a::y", "unchecked")])
        line, tests = classify(two, set(), unchecked, 1, known=why)
        rows.append(("a listed UNCHECKED test reads KNOWN with its reason",
                     "KNOWN (1 checked nothing, each on the known-unchecked list: pi-vfs a::y (no leg has it)) run=2 ignored=0", line))
        rows.append(("  its own verdict stays UNCHECKED", "UNCHECKED 0/1",
                     f"{tests[('pi-vfs', 'a::y')]['verdict']} {tests[('pi-vfs', 'a::y')]['passed']}/1"))
        rows.append(("an UNCHECKED test the list does not name reads UNKNOWN, named",
                     "UNKNOWN (1 checked nothing and said so, and the known-unchecked list does not name them here: "
                     "pi-vfs a::y) run=2 ignored=0", classify(two, set(), unchecked, 1, known={})[0]))
        rows.append(("  with no list read, the line before the list", "UNKNOWN (1 checked nothing and said so: pi-vfs a::y) run=2",
                     classify(two, set(), unchecked, 1)[0]))
        passed = reports([("pi-vfs", "a::x", "pass"), ("pi-vfs", "a::y", "pass")])
        rows.append(("a listed test that passed is named stale after the PASS",
                     "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0 (stale known-unchecked entries, each test passed here: "
                     "pi-vfs a::y)", classify(two, set(), passed, 1, known=why)[0]))
        plain = classify(two, set(), passed, 1, known={})[0]
        rows.append(("  the control: with no entry, no stale note", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0|",
                     plain + "|"))
        rows.append(("FLAKY outranks KNOWN", "FLAKY (1 passed only on a retry: pi-vfs a::x) run=2 ignored=0",
                     classify(two, set(), reports([("pi-vfs", "a::x", "flaky"), ("pi-vfs", "a::y", "unchecked")]), 1, known=why)[0]))
        rows.append(("a failure outranks a listed UNCHECKED test", "FAIL (1 failed: pi-vfs a::x) run=2 ignored=0",
                     classify(two, set(), reports([("pi-vfs", "a::x", "fail"), ("pi-vfs", "a::y", "unchecked")]), 1, known=why)[0]))
        # A listed test that checked nothing in one repeat says nothing of another: an execution
        # error, a missing result or a flaky attempt there is read first, never KNOWN. Red before
        # (the LL Sol review, finding 2; the Anthropic review, F9): KNOWN. The control: UNCHECKED in
        # both repeats reads KNOWN.
        def repeats(*per_repeat):
            out = {}
            for i, cases in enumerate(per_repeat, 1):
                f = d / f"r{i}.xml"
                f.write_bytes(_junit([cases]))
                out[i] = junit_runs(f).get(0, {})
            return out

        first = [("pi-vfs", "a::x", "pass"), ("pi-vfs", "a::y", "unchecked")]
        for label, second, want in (
                ("an execution error", [("pi-vfs", "a::x", "pass"), ("pi-vfs", "a::y", "error")],
                 "UNKNOWN (1 tests missing from a report or not started: pi-vfs a::y) run=2"),
                ("no result", [("pi-vfs", "a::x", "pass")], "UNKNOWN (1 tests missing from a report or not started: pi-vfs a::y) run=2"),
                ("a flaky attempt", [("pi-vfs", "a::x", "pass"), ("pi-vfs", "a::y", "flaky")],
                 "FLAKY (1 passed only on a retry: pi-vfs a::y) run=2")):
            rows.append((f"a listed test UNCHECKED in one repeat and with {label} in the other is not KNOWN", want,
                         classify(two, set(), repeats(first, second), 2, known=why)[0]))
        rows.append(("  the control: UNCHECKED in both repeats reads KNOWN",
                     "KNOWN (1 checked nothing, each on the known-unchecked list: pi-vfs a::y (no leg has it)) run=2",
                     classify(two, set(), repeats(first, first), 2, known=why)[0]))
        # A listed test this leg's test list no longer holds is named stale, as one that passed is;
        # an entry of a crate the leg holds no test of, or of the other user, is not judged. Red
        # before (the LL Sol review, finding 4): nothing named it. The control: an entry whose test
        # the leg still holds (ignored) is not stale.
        gone_list = {("windows", "runner", "pi-vfs", "pi-vfs::a::gone"): "r1", ("windows", "runner", "pi-vfs", "pi-vfs::a::y"): "r2",
                     ("windows", "runner", "pi-walker", "pi-walker::b::w"): "r3", ("windows", "root", "pi-vfs", "pi-vfs::a::z"): "r4"}
        rows.append(("group_gone: the entry of a test no longer in the leg's list, of a crate the leg holds",
                     repr(["pi-vfs::a::gone"]), repr(group_gone(gone_list, "windows", "user", two))))
        rows.append(("  the control: an entry whose test the leg's list still names is not stale",
                     repr([]), repr(group_gone(gone_list, "windows", "user", two | {("pi-vfs", "a::gone")}))))
        rows.append(("  and where a leg's list did not read, no entry is judged gone",
                     repr([]), repr(group_gone(gone_list, "windows", "user", None))))
        rows.append(("a listed test no longer in the leg's list is named stale after the PASS",
                     "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0 (stale known-unchecked entries, each test no longer "
                     "in this leg's test list: pi-vfs::a::gone)",
                     classify(two, set(), passed, 1, known={}, gone=group_gone(gone_list, "windows", "user", two))[0]))
        # The list's keys on a platform row: the platform, `runner` for the leg's own user (root for
        # root), the crate of the test's binary, and <binary>::<test>.
        known = {("windows", "runner", "pi-vfs", "pi-vfs::a::y"): "r1", ("ubuntu", "root", "pi-shell", "pi-shell::b::z"): "r2",
                 ("windows", "runner", "pi-walker", "pi-walker::walk::c::w"): "r3"}
        keys = {("pi-vfs", "a::y"), ("pi-vfs::other", "a::y"), ("pi-shell", "a::y"), ("pi-walker::walk", "c::w")}
        rows.append(("the list's keys: platform, leg user, crate, binary::test",
                     repr({("pi-vfs", "a::y"): "r1", ("pi-walker::walk", "c::w"): "r3"}),
                     repr(dict(sorted(group_known(known, "windows", "user", keys).items())))))
        rows.append(("  root's legs read root's entries, and the user's legs none of them",
                     repr(({("pi-shell", "b::z"): "r2"}, {})),
                     repr((group_known(known, "ubuntu", "root", {("pi-shell", "b::z")}),
                           group_known(known, "ubuntu", "user", {("pi-shell", "b::z")})))))
        # The list itself: the tree's own reads (the control), and each shape it cannot be read in
        # stops its reader with the list named.
        rows.append(("the tree's own list reads", "read",
                     "read" if isinstance(read_known_unchecked(), dict) else "not read"))
        bad_lists = {"missing": None, "symlink": None, "four fields": "windows\trunner\tpi-vfs\tpi-vfs::a\n",
                     "duplicate": "windows\trunner\tpi-vfs\tpi-vfs::a\tr\nwindows\trunner\tpi-vfs\tpi-vfs::a\tr\n",
                     "* on a platform row": "windows\trunner\t*\tpi-vfs::a\tr\n", "padded field": "windows\trunner \tpi-vfs\tt\tr\n"}
        target = d / "good.txt"
        target.write_text("# none\n", encoding="utf-8")
        for label, text in bad_lists.items():
            path = d / f"list-{label.replace(' ', '-').replace('*', 'star')}.txt"
            if label == "symlink":
                path.symlink_to(target)
            elif text is not None:
                path.write_text(text, encoding="utf-8")
            try:
                read_known_unchecked(path)
                got = "read"
            except KU.Unreadable as err:
                got = "refused, named" if str(path) in str(err) else f"refused, not named: {err}"
            rows.append((f"a list that cannot be read ({label}) is refused, named", "refused, named", got))
        ws = d / "workspace-star.txt"
        ws.write_text("workspace\trunner\t*\tx::y\tr\n", encoding="utf-8")
        rows.append(("  the control: `*` on a row whose units are shards (sc.py's) reads",
                     repr({("workspace", "runner", "*", "x::y"): "r"}), repr(read_known_unchecked(ws))))
        # The report: a listed UNCHECKED test passes as KNOWN; unlisted it is UNKNOWN and fails the
        # run; a list that cannot be read stops it before any verdict, naming the list.
        leg = d / "res" / "pc-results-windows-head-user-1"
        leg.mkdir(parents=True)
        (leg / "meta.env").write_text("platform=windows\ntree=head\nwho=user\nleg=1\nlist_exit=0\n", encoding="utf-8")
        (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-vfs": {"testcases": {
            t: {"ignored": False, "filter-match": {"status": "matches"}} for t in ("a::x", "a::y")}}}}), encoding="utf-8")
        (leg / "junit.xml").write_bytes(_junit([[("pi-vfs", "a::x", "pass"), ("pi-vfs", "a::y", "unchecked")]]))
        env = {"PC_REPEAT": "1", "PC_BUILDS_JSON": "[]", "PC_LEGS": "1", "PC_HEAD": "0" * 40, "PC_CRATES": "pi-vfs",
               "PC_FILTER": "all()", "PC_RETRIES": "1", "PC_FLAKY_PASSES": "false", "PC_TIMEOUT_MINUTES": "3",
               "PC_AS_ROOT": "false", "PC_LEGS_JSON": json.dumps([{"platform": "windows", "tree": "head", "who": "user",
                                                                   "leg": 1, "offset": 0, "count": 1}])}
        listed = d / "listed.txt"
        listed.write_text("windows\trunner\tpi-vfs\tpi-vfs::a::y\tWindows has no such call\n", encoding="utf-8")

        def run_report(out, path):
            kept = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            err = io.StringIO()
            try:
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
                    rc = report(d / "res", d / "builds", d / out, path)
            finally:
                for k, v in kept.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            verdicts = d / out / "verdicts.tsv"
            return rc, (verdicts.read_text(encoding="utf-8") if verdicts.exists() else None), err.getvalue()

        rc, verdicts, _ = run_report("out-listed", listed)
        rows.append(("report: a listed UNCHECKED test passes as KNOWN, its reason named", "0 KNOWN Windows has no such call",
                     f"{rc} {'KNOWN' if verdicts and chr(9) + 'KNOWN (' in verdicts else verdicts} "
                     f"{'Windows has no such call' if verdicts and 'Windows has no such call' in verdicts else ''}"))
        listed_verdicts = verdicts
        # The report names a listed test this leg's test list no longer holds as stale, and its exit
        # stays. Red before (the LL Sol review, finding 4): the verdict said nothing of it. The
        # control: the list above, with no such entry, names nothing stale.
        gone_path = d / "gone.txt"
        gone_path.write_text(listed.read_text(encoding="utf-8") + "windows\trunner\tpi-vfs\tpi-vfs::a::gone\ta test that left\n",
                             encoding="utf-8")
        rc, verdicts, _ = run_report("out-gone", gone_path)
        rows.append(("report: a listed test the leg's list no longer holds is named stale, the exit unchanged", "0 KNOWN named",
                     f"{rc} {'KNOWN' if verdicts and chr(9) + 'KNOWN (' in verdicts else verdicts} "
                     f"{'named' if verdicts and 'no longer in this leg' in verdicts and 'pi-vfs::a::gone' in verdicts else ''}"))
        rows.append(("  the control: with no such entry, nothing is named stale", "no stale note",
                     "no stale note" if listed_verdicts and "stale" not in listed_verdicts else repr(listed_verdicts)))
        # A test the filter does not select is still in the leg's list (nextest lists it as a
        # mismatch): its entry is not gone. Red before (dc13db11, which read the selected tests
        # only): the report named it stale.
        kept_list = (leg / "list.json").read_text(encoding="utf-8")
        (leg / "list.json").write_text(json.dumps({"rust-suites": {"pi-vfs": {"testcases": dict(
            {t: {"ignored": False, "filter-match": {"status": "matches"}} for t in ("a::x", "a::y")},
            **{"a::gone": {"ignored": False, "filter-match": {"status": "mismatch", "reason": "expression"}}})}}}), encoding="utf-8")
        rc, verdicts, _ = run_report("out-gone-unselected", gone_path)
        (leg / "list.json").write_text(kept_list, encoding="utf-8")
        rows.append(("report: an entry whose test the filter did not select is not named stale", "0 KNOWN not named",
                     f"{rc} {'KNOWN' if verdicts and chr(9) + 'KNOWN (' in verdicts else verdicts} "
                     f"{'named' if verdicts and 'pi-vfs::a::gone' in verdicts else 'not named'}"))
        rc, verdicts, _ = run_report("out-unlisted", target)
        rows.append(("report: the same test unlisted is UNKNOWN, named, and fails the run", "1 UNKNOWN named",
                     f"{rc} {'UNKNOWN' if verdicts and chr(9) + 'UNKNOWN (' in verdicts else verdicts} "
                     f"{'named' if verdicts and 'pi-vfs a::y' in verdicts else ''}"))
        rc, verdicts, err = run_report("out-unreadable", d / "list-four-fields.txt")
        rows.append(("report: a list that cannot be read stops it, exit 2, the list named, no verdict written",
                     "2 named no-verdicts", f"{rc} {'named' if str(d / 'list-four-fields.txt') in err else repr(err)} "
                                            f"{'no-verdicts' if verdicts is None else 'verdicts written'}"))
        printed = io.StringIO()
        try:
            with contextlib.redirect_stdout(printed):
                verdict(leg, d / "list-missing.txt")
            code = 0
        except SystemExit as e:
            code = e.code
        rows.append(("verdict: a list that cannot be read prints UNKNOWN naming it, exit 2", "2 UNKNOWN named",
                     f"{code} {printed.getvalue().split(' ', 1)[0]} "
                     f"{'named' if str(d / 'list-missing.txt') in printed.getvalue() else repr(printed.getvalue())}"))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got.startswith(want) else 'MISMATCH'} known-unchecked: {name}: {got}")
        bad |= not got.startswith(want)
    return int(bad)


def scope_selftest():
    """The plan's scope rows: a dispatch runs only from platform-checks; a call runs anywhere."""
    caller = "cybermonklabs/oh-my-pi/.github/workflows/sami-checks.yml"
    rows = [
        ("a dispatch from platform-checks", (False, False),
         {"GITHUB_WORKFLOW_REF": f"cybermonklabs/oh-my-pi/{THIS_FILE}@refs/heads/platform-checks", "GITHUB_REF": "refs/heads/platform-checks"}),
        ("a dispatch from another ref is refused", (False, True),
         {"GITHUB_WORKFLOW_REF": f"cybermonklabs/oh-my-pi/{THIS_FILE}@refs/heads/release-candidate", "GITHUB_REF": "refs/heads/release-candidate"}),
        ("a call from a push to release-candidate", (True, False),
         {"GITHUB_WORKFLOW_REF": f"{caller}@refs/heads/release-candidate", "GITHUB_REF": "refs/heads/release-candidate"}),
        ("a call from a dispatch of another branch", (True, False),
         {"GITHUB_WORKFLOW_REF": f"{caller}@refs/heads/feat/x", "GITHUB_REF": "refs/heads/feat/x"}),
        ("no workflow ref is refused", (False, True), {"GITHUB_REF": "refs/heads/platform-checks"}),
    ]
    bad = 0
    for name, want, env in rows:
        called, refusal = scope(env)
        got = (called, bool(refusal))
        print(f"{'OK      ' if got == want else 'MISMATCH'} scope: {name}: called={called} refused={bool(refusal)}")
        bad |= got != want
    return int(bad)


def selftest():
    bad = classifier_selftest() | scope_selftest() | partition_selftest() | shapes_selftest() | known_unchecked_selftest()
    problems = scan_selftest()
    for p in problems:
        print(f"MISMATCH scan control: {p}")
    if not problems:
        print(f"OK       scan control: {len(PATTERNS)} planted tokens and the run's token found; lookalikes pass")
    return 1 if bad or problems else 0


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd == "plan":
        plan()
        return 0
    if cmd == "selftest":
        return selftest()
    if cmd == "scan" and len(argv) > 2:
        return scan(argv[2:])
    if cmd == "brief" and len(argv) == 3:
        brief(argv[2])
        return 0
    if cmd == "verdict" and len(argv) == 3:
        verdict(argv[2])
        return 0
    if cmd == "report" and len(argv) == 5:
        return report(argv[2], argv[3], argv[4])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
