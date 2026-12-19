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
                           junit.xml), then one line per test
  pc.py report RESULTS BUILDS OUT
                           the verdicts as markdown on stdout, plus OUT/summary.md,
                           OUT/verdicts.tsv and OUT/tests.tsv; exit 1 unless the run passed.
                           verdicts.tsv names, per group, missing_legs (each leg whose results
                           are incomplete: no results, no JUnit report for a repeat, cut short by
                           its deadline, or records that contradict themselves), missing_why (each
                           such leg and why) and read_runs (each planned leg and the JUnit sub-runs
                           of it the verdict read, `leg=s,s;leg=`; none for a leg it discarded or a
                           group with no test list), so a reader of the legs' own reports reads
                           only what the verdict read. A plant comparison with no catch seen is
                           UNKNOWN only where a missing result could still hold one (a test with
                           no verdict, or hidden in a partition no leg gave a list for, whose other
                           side could still give a catch), and names the side that lacks it

Verdicts follow the PP109 classifier (scratch-pp109-run.sh), read from nextest's test list
and JUnit report instead of libtest's text. Per tree, platform and user, over every repeat:
  TIMEOUT  a test the filter selects ran past the per-test time bound and nextest ended it
           (nextest's own TIMEOUT status, with the test named)
  FAIL     a test the filter selects failed in some repeat
           (either one also when some leg of the group left incomplete results: a failure in
           a leg that reported decides the group, and the verdict names each such leg)
  UNKNOWN  some leg of the group left incomplete results (no test list, or no JUnit report for
           one of its repeats) and no test failed or timed out in the legs that reported; the
           legs are named
  UNKNOWN  the leg was cut short by its deadline (leg.sh stops nextest in time for it to write
           its report before the job limit) with no failure in the repeats it finished; the
           repeat it stopped is never counted
  UNKNOWN  the filter selected no test that runs here (none, or only #[ignore] ones), no test
           list from any leg, a repeat with no JUnit report from any leg (build failed, crash,
           job ended), a selected test missing from a report or unable to start, a reported
           test the list did not select (pc.py verdict)
  A leg whose JUnit report holds a test its own list did not select, or names one test twice
  in a repeat the verdict reads, contradicts itself: the report discards every status it
  reports, and names the leg as one whose results are incomplete. A duplicate only in the
  repeat a deadline stopped is not read, so it leaves the finished repeats standing.
  FLAKY    every selected test passed in every repeat, some only on a nextest retry
  PASS     every selected test passed on its first try in every repeat, at least one ran;
           #[ignore] tests are counted apart, never as a pass or a failure
"""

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
# nextest's JUnit types (nextest-runner reporter/aggregator/junit.rs): a timed-out test is
# `test timeout`; a test failed for leaked handles is an <error> of this type.
TIMEOUT_TYPE = "test timeout"
LEAK_FAIL = "leaked handles so was marked failed"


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


def junit_runs(path):
    """{sub-run index: {(binary id, test name): status}} for one JUnit report.

    A stress run names each suite `<binary id>@stress-<N>` (N from 0); a plain run is sub-run 0.
    Status: PASS, FLAKY, FAIL, TIMEOUT, ERROR (could not start) or SKIPPED. Only nextest's
    `type` attribute decides TIMEOUT; the message (a panic line naming the test) never does.
    """
    runs = defaultdict(dict)
    for suite in ET.parse(path).getroot().iter("testsuite"):
        m = STRESS.search(suite.get("name", ""))
        index = int(m.group(1)) if m else 0
        for case in suite.iter("testcase"):
            binary = case.get("classname") or STRESS.sub("", suite.get("name", ""))
            key = (binary, case.get("name", ""))
            types = {child.tag: [] for child in case}
            for child in case:
                types[child.tag].append(child.get("type") or "")
            timed_out = TIMEOUT_TYPE in types.get("failure", []) + types.get("rerunFailure", [])
            if "skipped" in types:
                status = "SKIPPED"
            elif "error" in types:
                status = "FAIL" if any(LEAK_FAIL in t for t in types["error"]) else "ERROR"
            elif "failure" in types:
                status = "TIMEOUT" if timed_out else "FAIL"
            elif "flakyFailure" in types or "flakyError" in types:
                status = "FLAKY"
            else:
                status = "PASS"
            runs[index][key] = status
    return dict(runs)


def junit_duplicates(path):
    """The (sub-run index, (binary id, test name)) keys that junit_runs meets more than once in one
    JUnit report, by its own identity (a suite's @stress-N or 0; the case's classname, else the suite
    name less @stress-N). junit_runs keeps the last of them, which a reader of the cases cannot tell
    apart, so a report that has any contradicts itself. Empty for a report that does not parse."""
    seen, dups = set(), set()
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError):
        return dups
    for suite in root.iter("testsuite"):
        m = STRESS.search(suite.get("name", ""))
        index = int(m.group(1)) if m else 0
        for case in suite.iter("testcase"):
            k = (index, (case.get("classname") or STRESS.sub("", suite.get("name", "")), case.get("name", "")))
            (dups if k in seen else seen).add(k)
    return dups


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


# Why a leg's results are incomplete (group_results' missing, verdicts.tsv's missing_why). A leg its
# deadline cut short is named in missing_why, and its own text is the verdict's cut-short note.
LEG_NO_RESULTS = "left no results"
LEG_CUT = "was cut short by its deadline"
LEG_OTHER_LEG = "has a meta.env that names another leg"
LEG_EXTRA = "reported tests its own list did not select"
LEG_LIST_DIFFERS = "has a test list that differs from another leg's"
LEG_SHARES = "has a test list that shares tests with another partition's"
LEG_DUP = "reported a test twice in one repeat"


def classify(runnable, ignored, reports, repeat, listed=True, cut_short=False, missing=None, hidden=None):
    """One group's verdict: one tree, platform and user over every repeat.

    reports: {repeat index from 1: {key: status}, or None when that repeat left no report}.
    missing: {leg: why its results are incomplete} (group_results). A failure or timeout in the
    legs that reported still decides the verdict and names them; with none the group is UNKNOWN.
    A leg its deadline cut short is named by the cut-short note instead. A repeat counts as done
    only when every selected test has a status in it. hidden: hidden_legs' legs (the partitions no
    leg gave a list for); None counts every leg that left no results as hiding its partition.
    Returns (verdict line, {key: per-test row}).
    """
    if not listed:
        return "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=?", {}
    n_ign = len(ignored)
    told = [f"leg {n} {why}" for n, why in sorted((missing or {}).items()) if why != LEG_CUT]
    inc = "incomplete: " + "; ".join(told)
    if not runnable:
        if told:
            return f"UNKNOWN ({inc}; the legs that reported select no test that runs here) run=0 ignored={n_ign}", {}
        return f"UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored={n_ign}", {}
    rows = {key: {"PASS": 0, "FLAKY": 0, "FAIL": 0, "TIMEOUT": 0, "ERROR": 0, "MISSING": 0} for key in runnable}
    no_report, extra, done = [], set(), 0
    for i in range(1, repeat + 1):
        got = reports.get(i)
        if got is None:
            no_report.append(i)
            for key in runnable:
                rows[key]["MISSING"] += 1
            continue
        ran = {k: v for k, v in got.items() if v != "SKIPPED"}
        extra |= set(ran) - runnable
        done += runnable <= set(ran)
        for key in runnable:
            status = ran.get(key)
            rows[key]["MISSING" if status is None else status] += 1
    tests = {}
    for key, c in rows.items():
        if c["TIMEOUT"]:
            v = "TIMEOUT"
        elif c["FAIL"]:
            v = "FAIL"
        elif c["ERROR"] or c["MISSING"]:
            v = "UNKNOWN"
        elif c["FLAKY"]:
            v = "FLAKY"
        else:
            v = "PASS"
        tests[key] = dict(c, verdict=v, passed=c["PASS"] + c["FLAKY"], of=repeat)
    counts = defaultdict(int)
    for t in tests.values():
        counts[t["verdict"]] += 1

    def named(v):
        return ", ".join(sorted(f"{b} {n}" for (b, n), t in tests.items() if t["verdict"] == v)[:5])

    tail = f"run={len(runnable)} ignored={n_ign}"
    # A repeat is done when every planned partition finished it. A partition no leg gave a list for
    # hides its tests, so the repeats done cannot be counted from the lists read.
    hides = bool(hidden) if hidden is not None else LEG_NO_RESULTS in (missing or {}).values()
    if hides:
        cut = (f"cut short by the leg's deadline; how many of the {repeat} repeats every partition finished is not known, "
               "since a leg left no test list; the repeat it stopped is not counted")
    else:
        cut = f"cut short by the leg's deadline after {done} of {repeat} repeats; the repeat it stopped is not counted"
    # A failure in a finished repeat stands even when the leg was cut short, and in a leg that
    # reported even when another leg left no results: what is known to fail decides the group.
    after = (f" ({inc})" if told else "") + (f" ({cut})" if cut_short else "")
    if counts["TIMEOUT"]:
        return f"TIMEOUT ({counts['TIMEOUT']} past the time bound: {named('TIMEOUT')}) {tail}{after}", tests
    if counts["FAIL"]:
        return f"FAIL ({counts['FAIL']} failed: {named('FAIL')}) {tail}{after}", tests
    if told:
        said = ("no test failed in the legs that reported" if any(got is not None for got in reports.values())
                else "no leg reported a test result")
        return f"UNKNOWN ({inc}; {said}) {tail}" + (f" ({cut})" if cut_short else ""), tests
    if cut_short:
        return f"UNKNOWN ({cut}) {tail}", tests
    if no_report:
        shown = ",".join(map(str, no_report[:10])) + ("..." if len(no_report) > 10 else "")
        return f"UNKNOWN (no JUnit report for repeat {shown}) {tail}", tests
    if extra:
        return f"UNKNOWN (the reports hold {len(extra)} tests the list did not select) {tail}", tests
    if counts["UNKNOWN"]:
        return f"UNKNOWN ({counts['UNKNOWN']} tests missing from a report or not started: {named('UNKNOWN')}) {tail}", tests
    if counts["FLAKY"]:
        return f"FLAKY ({counts['FLAKY']} passed only on a retry: {named('FLAKY')}) {tail}", tests
    return f"PASS ({len(runnable)} passed in {repeat} of {repeat} repeats) {tail}", tests


def brief(path):
    try:
        runs = junit_runs(path)
    except (OSError, ET.ParseError) as err:
        print(f"no JUnit report ({type(err).__name__})")
        return
    c = defaultdict(int)
    for statuses in runs.values():
        for v in statuses.values():
            c[v] += 1
    parts = [f"{k.lower()} {c[k]}" for k in ("PASS", "FLAKY", "FAIL", "TIMEOUT", "ERROR", "SKIPPED") if c[k]]
    print(f"{len(runs)} sub-run(s): " + (", ".join(parts) or "no tests"))


def read_kv(path):
    out = {}
    if path.is_file():
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip()
    return out


def leg_results(d, offset, count):
    """(runnable, ignored, {repeat: statuses or None}, cut_short, note) for one leg's folder;
    runnable is None when the leg left no usable test list."""
    meta = read_kv(d / "meta.env")
    reports = {offset + s + 1: None for s in range(count)}
    if meta.get("list_exit") != "0" or not (d / "list.json").is_file():
        return None, None, reports, False, meta.get("note") or "no results (the leg failed early, or the scan refused its logs)"
    try:
        runnable, ignored = list_sets(d / "list.json")
    except (OSError, ValueError) as err:
        return None, None, reports, False, f"test list unreadable ({type(err).__name__})"
    note = ""
    try:
        runs = junit_runs(d / "junit.xml") if (d / "junit.xml").is_file() else {}
    except ET.ParseError:
        runs, note = {}, "JUnit report unreadable"
    cut = meta.get("cancelled") == "deadline"
    if cut and runs:
        # The repeat the deadline stopped is no repeat: the tests it stopped are not failures.
        runs.pop(max(runs))
    for s in range(count):
        reports[offset + s + 1] = runs.get(s)
    return runnable, ignored, reports, cut, note or meta.get("note", "")


def verdict(d):
    d = Path(d)
    meta = read_kv(d / "meta.env")
    offset, count = int(meta.get("offset", "0")), int(meta.get("count", "1"))
    runnable, ignored, reports, cut, _ = leg_results(d, offset, count)
    line, tests = classify(runnable or set(), ignored or set(), {i - offset: r for i, r in reports.items()},
                           count, runnable is not None, cut)
    print(line)
    for (binary, name), t in sorted(tests.items()):
        print(f"  {binary} {name} {t['verdict']} {t['passed']}/{t['of']}")


# ---------------------------------------------------------------- report


def group_results(results_dir, platform, tree, who, members, repeat, images):
    """(runnable, ignored, reports, listed, cut, notes, missing, read) of one tree, platform and
    user over its legs.

    The legs of one partition run the same tests (their lists must agree); the partitions'
    lists must not share a test, and the group's tests are their union. Each leg's statuses are
    checked against its own list first: a leg whose report holds a test its list did not select
    contradicts itself, and none of its statuses is read. A repeat's statuses are those of every
    partition that reported it; it has no report only when none did. missing: {leg: why} for each
    leg whose results are incomplete (no test list, no JUnit report for one of its repeats, cut
    short by its deadline) or contradict themselves (the LEG_* texts). No list from any leg is no
    test list. read: {leg: the JUnit sub-run indices (nextest's @stress-N, 0 for a plain run) whose
    statuses the verdict read}, empty for a leg none of whose statuses it read.
    """
    parts = defaultdict(list)
    for leg in members:
        parts[leg.get("partition", 1)].append(leg)
    runnable, ignored, notes, missing = set(), set(), [], {}
    read = {leg["leg"]: [] for leg in members}
    reports = {i: None for i in range(1, repeat + 1)}
    listed, cut, any_list = True, False, False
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
                missing[leg["leg"]] = LEG_OTHER_LEG
                notes.append(f"leg {leg['leg']}: its meta.env names another leg")
                continue
            r, ig, reps, leg_cut, note = leg_results(d, leg["offset"], leg["count"])
            if note:
                notes.append(f"leg {leg['leg']}: {note}")
            if r is None:
                preps.update(reps)
                missing[leg["leg"]] = LEG_NO_RESULTS
                continue
            extra = {k for got in reps.values() if got for k, v in got.items() if v != "SKIPPED"} - r
            # A duplicate counts only in a repeat the verdict reads: one in the repeat a deadline stopped
            # (not read) leaves the finished repeats standing.
            dups = {(i, k) for i, k in (junit_duplicates(d / "junit.xml") if (d / "junit.xml").is_file() else set())
                    if reps.get(leg["offset"] + i + 1) is not None}
            if extra or dups:
                reps = dict.fromkeys(reps)
                missing[leg["leg"]] = LEG_EXTRA if extra else LEG_DUP
                notes.append(f"leg {leg['leg']}: its JUnit report holds "
                             + (f"{len(extra)} tests its list did not select" if extra else f"{len(dups)} test(s) twice in one repeat")
                             + ", so none of its statuses is read")
            elif leg_cut:
                cut = True
                missing[leg["leg"]] = LEG_CUT
            elif None in reps.values():
                gaps = [i for i, got in sorted(reps.items()) if got is None]
                missing[leg["leg"]] = (f"left no JUnit report for repeat {','.join(map(str, gaps[:10]))}"
                                       + ("..." if len(gaps) > 10 else ""))
            preps.update(reps)
            read[leg["leg"]] = [s for s in range(leg["count"]) if reps.get(leg["offset"] + s + 1) is not None]
            if pr is None:
                pr, pi = r, ig
            elif (r, ig) != (pr, pi):
                listed = False
                missing[leg["leg"]] = LEG_LIST_DIFFERS
                notes.append(f"leg {leg['leg']}: its test list differs from another leg's")
        if pr is not None:
            any_list = True
            if runnable & pr or ignored & pi:
                listed = False
                missing.update((leg["leg"], LEG_SHARES) for leg in legs)
                notes.append(f"partition {part}: its test list shares tests with another partition's")
            runnable |= pr
            ignored |= pi
        for i in range(1, repeat + 1):
            got = preps.get(i)
            if got is not None:
                reports[i] = {**(reports[i] or {}), **got}
    if not (listed and any_list):
        read = dict.fromkeys(read, [])  # a group with no usable test list read no status at all
    return runnable, ignored, reports, listed and any_list, cut, notes, missing, read


def hidden_legs(missing, members):
    """The legs of each partition no leg of which gave a test list (every leg's reason is that it
    left no results): that partition's tests are not in the group's tests at all. A leg with no
    results whose partition another leg listed hides nothing."""
    parts = defaultdict(list)
    for leg in members:
        parts[leg.get("partition", 1)].append(leg["leg"])
    return sorted(n for legs in parts.values() if all(missing.get(n) == LEG_NO_RESULTS for n in legs) for n in legs)


def plant_open(tp, th, plant_missing, head_missing, plant_hidden, head_hidden, head_line, passing):
    """Why a plant comparison that saw no catch is not "not caught", or "" when it is: the missing
    results that could still hold a catch (a test that fails at the plant and passes at head).

    tp, th: {key: per-test row} at the plant and at head; plant_missing, head_missing: group_results'
    missing; plant_hidden, head_hidden: hidden_legs' legs of each side; head_line: the head group's
    verdict line (None for no head group). A test with no verdict on one side, or hidden there (a
    partition of that side with no list from any leg, or head read none), could fail at the plant
    or pass at head. It counts only where its other side could still give a catch: a test failing
    at head, one head never selected while every head partition gave its list, or one passing at
    the plant, never does."""
    p_hidden = bool(plant_hidden)
    h_hidden = bool(head_hidden) or head_line is None or head_line.startswith("UNKNOWN (no test list")
    hidden_plant, plant_side, head_side, both = [], [], [], []
    for k in sorted(set(tp) | set(th)):
        pv, hv = tp.get(k, {}).get("verdict"), th.get(k, {}).get("verdict")
        p_fail, h_pass = pv in ("FAIL", "TIMEOUT"), hv in passing
        p_open = pv == "UNKNOWN" if k in tp else p_hidden
        h_open = hv == "UNKNOWN" if k in th else h_hidden
        if not ((p_fail or p_open) and (h_pass or h_open)) or (p_fail and h_pass):
            continue
        if p_open and k not in tp:
            hidden_plant.append(k)
        elif p_open and h_open:
            both.append(k)
        elif p_open:
            plant_side.append(k)
        else:
            head_side.append(k)

    def names(ks):
        return ", ".join(f"{k[0]} {k[1]}" for k in ks[:10]) + (", ..." if len(ks) > 10 else "")

    def legs(missing, every=False):
        return "; ".join(f"leg {n} {w}" for n, w in sorted(missing.items()) if every or w == LEG_NO_RESULTS)

    def hid(ns):
        return "; ".join(f"leg {n} {LEG_NO_RESULTS}" for n in ns)

    why = []
    if hidden_plant or (p_hidden and h_hidden):
        why.append(f"at the plant, {hid(plant_hidden)}")
    if p_hidden and h_hidden:
        why.append(f"at head, {hid(head_hidden) or head_line or 'no head verdict'}")
    if plant_side:
        why.append(f"at the plant, {len(plant_side)} test(s) have no verdict: {names(plant_side)}")
    if head_side:
        gone = [k for k in head_side if k not in th]
        why.append(f"at head, {len(head_side)} test(s) that fail at the plant have no verdict: {names(head_side)}"
                   + (f" ({legs(head_missing, every=True) or head_line or 'no head verdict'})" if gone else ""))
    if both:
        why.append(f"at head and at the plant, {len(both)} test(s) have no verdict: {names(both)}")
    return "; ".join(why)


def report(results_dir, builds_dir, out_dir):
    env = os.environ
    repeat = int(env["PC_REPEAT"])
    legs = json.loads(env["PC_LEGS_JSON"])
    builds = json.loads(env["PC_BUILDS_JSON"])
    flaky_passes = env.get("PC_FLAKY_PASSES") == "true"
    passing = ("PASS", "FLAKY") if flaky_passes else ("PASS",)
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
    verdict_rows, test_rows, group_tests, group_lines, group_missing = [], [], {}, {}, {}
    md.append("## Verdicts")
    md.append("")
    md.append("| platform | tree | user | verdict |")
    md.append("|---|---|---|---|")
    for (platform, tree, who), members in groups.items():
        runnable, ignored, reports, listed, cut, notes, missing, read = group_results(results_dir, platform, tree, who, members, repeat, images)
        line, tests = classify(runnable, ignored, reports, repeat, listed, cut, missing, hidden=hidden_legs(missing, members))
        if notes:
            line += " (" + "; ".join(notes) + ")"
        group_tests[(platform, tree, who)] = tests
        group_lines[(platform, tree, who)] = line
        group_missing[(platform, tree, who)] = missing
        verdict_rows.append((platform, tree, who, line, ",".join(map(str, sorted(missing))),
                             "; ".join(f"leg {n} {why}" for n, why in sorted(missing.items())),
                             ";".join(f"{n}={','.join(map(str, runs))}" for n, runs in sorted(read.items()))))
        md.append(f"| {platform} | {tree} | {who} | {line} |")
        for (binary, test), t in sorted(tests.items()):
            test_rows.append((platform, tree, who, binary, test, t["verdict"], f"{t['passed']}/{t['of']}",
                              t["FLAKY"], t["FAIL"], t["TIMEOUT"], t["ERROR"] + t["MISSING"]))
    md.append("")

    # The run passes when head and base pass everywhere and, with a plant, the plant is caught
    # everywhere: some test fails or times out at the plant and passes at head.
    caught, unsure = {}, {}
    for (platform, tree, who), line in group_lines.items():
        if tree != "plant":
            if not line.startswith(passing):
                ok = False
            continue
        th, tp = group_tests.get((platform, "head", who), {}), group_tests[(platform, tree, who)]
        if not tp:
            caught[(platform, who)] = None  # nothing usable ran at the plant: not a blind test
            continue
        keys = sorted(k for k, t in tp.items() if t["verdict"] in ("FAIL", "TIMEOUT") and th.get(k, {}).get("verdict") in passing)
        caught[(platform, who)] = keys
        if keys:
            continue
        pm, hm = group_missing[(platform, tree, who)], group_missing.get((platform, "head", who), {})
        why = plant_open(tp, th, pm, hm, hidden_legs(pm, groups[(platform, tree, who)]),
                         hidden_legs(hm, groups.get((platform, "head", who), [])), group_lines.get((platform, "head", who)), passing)
        if why:
            caught[(platform, who)], unsure[(platform, who)] = None, why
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
            md.append("| " + " | ".join(str(x) for x in r[:4]) + f" | `{r[4]}` | " + " | ".join(str(x) for x in r[5:]) + " |")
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
            return f"- {platform} {who}: PLANT UNKNOWN: {unsure.get((platform, who)) or group_lines[(platform, 'plant', who)]}"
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
        f.write("platform\ttree\tuser\tverdict\tmissing_legs\tmissing_why\tread_runs\n")
        for r in verdict_rows:
            f.write("\t".join(r) + "\n")
    with open(out_dir / "tests.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n")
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
    kind pass|fail|timeout|flaky|error|leak|skip. More than one sub-run names suites @stress-N."""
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
                ET.SubElement(case, "failure", type=TIMEOUT_TYPE)
            elif kind == "flaky":
                ET.SubElement(case, "flakyFailure", type="test failure with exit code 101", message=panic)
            elif kind == "error":
                ET.SubElement(case, "error", type="execution failure")
            elif kind == "leak":
                ET.SubElement(case, "error", type="test exited with code 0, but " + LEAK_FAIL)
            elif kind == "skip":
                ET.SubElement(case, "skipped", message="Skipped: test ignored")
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
        rows.append(("a test the list did not select in the report", "UNKNOWN (the reports hold 1 tests",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass"), ("pi-shell", "c::z", "pass")]), 1)))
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
    with no report and no failure elsewhere, is UNKNOWN."""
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
            r, ig, reps, listed, cut, notes, missing, _ = group_results(d, "macos", "head", "user", members, 1, defaultdict(set))
            return classify(r, ig, reps, 1, listed, cut, missing)[0] + (" (" + "; ".join(notes) + ")" if notes else "")

        a, b = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"]), leg(2, 2, ["b::z"], ["fail"])
        rows.append(("two partitions, one failure", "FAIL (1 failed: pi-shell b::z) run=3", verdict([a, b])))
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("two partitions, all passed", "PASS (3 passed in 1 of 1 repeats) run=3", verdict([a, b])))
        b = leg(2, 2, ["a::y", "b::z"], ["pass", "pass"])
        rows.append(("partitions that share a test", "UNKNOWN (no test list", verdict([a, b])))
        b = leg(2, 2, ["b::z"])
        (Path(d) / "pc-results-macos-head-user-2" / "junit.xml").unlink()
        rows.append(("a partition with no report", "UNKNOWN (incomplete: leg 2 left no JUnit report for repeat 1; no test failed in the legs that reported) run=3", verdict([a, b])))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got.startswith(want) else 'MISMATCH'} partitions: {name}: {got}")
        bad |= not got.startswith(want)
    return int(bad)


def incomplete_selftest():
    """A group whose legs are not all present, read through the report: a failed test in a leg
    that ran decides it (FAIL or TIMEOUT, naming the test and each leg whose results are
    incomplete); with no failure it stays UNKNOWN, naming the legs; a complete group names none.
    missing_legs and missing_why name every leg that left incomplete results, a leg its deadline
    cut short and a leg whose records contradict themselves too."""
    rows = []
    with tempfile.TemporaryDirectory() as d:
        def leg(res, n, part, tests, kinds=None, offset=0, partitions=3, count=1, tree="head", meta="",
                report_runs=None, names=None):
            """A leg's folder under res and its plan row. tests None: no folder; kinds (one list per
            repeat, a kind per test) None: listed, no JUnit report. report_runs: the JUnit report's
            sub-runs as [(test, kind)] lists instead. names: the leg number its meta.env gives."""
            if tests is not None:
                f = Path(res) / f"pc-results-macos-{tree}-user-{n}"
                f.mkdir(parents=True)
                (f / "meta.env").write_text(f"platform=macos\ntree={tree}\nwho=user\nleg={names or n}\nlist_exit=0\n{meta}",
                                            encoding="utf-8")
                (f / "list.json").write_text(json.dumps({"rust-suites": {"pi-shell": {"testcases": {
                    t: {"ignored": False, "filter-match": {"status": "matches"}} for t in tests}}}}), encoding="utf-8")
                runs = report_runs if report_runs is not None else (
                    None if kinds is None else [list(zip(tests, k_)) for k_ in kinds])
                if runs is not None:
                    (f / "junit.xml").write_bytes(_junit([[("pi-shell", t, k) for t, k in r] for r in runs]))
            return {"platform": "macos", "runner": "macos-15", "tree": tree, "build": "head", "who": "user",
                    "leg": n, "offset": offset, "count": count, "partition": part, "partitions": partitions}

        def run(name, legs, repeat=1, plant=()):
            """(exit, {tree: its verdict row}, tests.tsv rows, summary.md) of the report over these legs;
            plant: the planted tree's legs, when the run has a plant."""
            res, builds, out = (Path(d) / name / x for x in ("results", "builds", "out"))
            res.mkdir(parents=True, exist_ok=True)
            (builds / "pc-build-macos-head").mkdir(parents=True)
            (builds / "pc-build-macos-head" / "build.env").write_text(
                f"sha={'c' * 40}\nexit=0\n" + (f"plant_tree={'t' * 40}\nplant_exit=0\n" if plant else ""), encoding="utf-8")
            plan = [leg(res, *a) if isinstance(a, tuple) else leg(res, **a) for a in legs]
            plan += [leg(res, **dict(a, tree="plant")) for a in plant]
            saved = dict(os.environ)
            os.environ.update({
                "PC_REPEAT": str(repeat), "PC_LEGS": str(repeat), "PC_LEGS_JSON": json.dumps(plan),
                "PC_BUILDS_JSON": json.dumps([{"platform": "macos", "runner": "macos-15", "tree": "head"}]),
                "PC_HEAD": "c" * 40, "PC_BASE": "", "PC_PLANT": "p" * 40 if plant else "", "PC_PLANT_TREE": "t" * 40,
                "PC_CRATES": "pi-shell", "PC_FILTER": "all()",
                "PC_RETRIES": "1", "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false"})
            with open(os.devnull, "w") as null:
                stdout, sys.stdout = sys.stdout, null
                try:
                    rc = report(res, builds, out)
                finally:
                    sys.stdout = stdout
                    os.environ.clear()
                    os.environ.update(saved)
            verdicts = [l.split("\t") for l in (out / "verdicts.tsv").read_text(encoding="utf-8").splitlines()]
            tests = [l.split("\t") for l in (out / "tests.tsv").read_text(encoding="utf-8").splitlines()[1:]]
            return (rc, {r[1]: dict(zip(verdicts[0], r)) for r in verdicts[1:]}, tests,
                    (out / "summary.md").read_text(encoding="utf-8"))

        def row(name, want, got_line, want_rc, rc, want_missing=None, verdicts=None, exact=False, want_why=None, want_read=None):
            v = verdicts or {}
            ok = (got_line == want if exact else got_line.startswith(want)) and rc == want_rc
            if want_missing is not None:
                ok = ok and v.get("missing_legs") == want_missing
            if want_why is not None:
                ok = ok and v.get("missing_why") == want_why
            if want_read is not None:
                ok = ok and v.get("read_runs") == want_read
            rows.append((name, ok, f"exit {rc}, missing_legs {v.get('missing_legs')!r}, missing_why {v.get('missing_why')!r}, "
                                   f"read_runs {v.get('read_runs')!r}: {got_line}"))

        def test_row(t, name):
            return next((" ".join(r[5:7]) for r in t if r[4] == name), "no row")

        a_pass = (1, 1, ["a::x", "a::y"], [["pass", "pass"]])
        b_fail = (2, 2, ["b::z"], [["fail"]])
        c_gone = (3, 3, None)
        rc, vs, t, _ = run("fail", [a_pass, b_fail, c_gone])
        row("a missing leg and a failed test in a leg that ran: FAIL, naming the test and the leg",
            "FAIL (1 failed: pi-shell b::z) run=3 ignored=0 (incomplete: leg 3 left no results)", vs["head"]["verdict"], 1, rc, "3",
            vs["head"], want_why="leg 3 left no results")
        row("  the failed test's own row", "FAIL 0/1", test_row(t, "b::z"), 1, rc)
        rc, vs, _, _ = run("unknown", [a_pass, (2, 2, ["b::z"], [["pass"]]), c_gone])
        row("a missing leg and no failure: UNKNOWN, naming the leg",
            "UNKNOWN (incomplete: leg 3 left no results; no test failed in the legs that reported) run=3 ignored=0",
            vs["head"]["verdict"], 1, rc, "3", vs["head"])
        rc, vs, _, _ = run("timeout", [a_pass, (2, 2, ["b::z"], [["timeout"]]), c_gone])
        row("a missing leg and a test past its time bound: TIMEOUT, naming the leg",
            "TIMEOUT (1 past the time bound: pi-shell b::z) run=3 ignored=0 (incomplete: leg 3 left no results)",
            vs["head"]["verdict"], 1, rc, "3", vs["head"])
        rc, vs, t, _ = run("nojunit", [a_pass, b_fail, (3, 3, ["c::w"])])
        row("a leg that listed its tests and left no JUnit report, beside a failure: FAIL, naming the leg",
            "FAIL (1 failed: pi-shell b::z) run=4 ignored=0 (incomplete: leg 3 left no JUnit report for repeat 1)",
            vs["head"]["verdict"], 1, rc, "3", vs["head"], want_why="leg 3 left no JUnit report for repeat 1")
        row("  its tests read UNKNOWN, not run", "UNKNOWN 0/1", test_row(t, "c::w"), 1, rc)
        rc, vs, _, _ = run("repeats", [dict(n=1, part=1, tests=["a::x", "a::y"], kinds=[["pass", "fail"]], partitions=1),
                                       dict(n=2, part=1, tests=None, offset=1, partitions=1)], repeat=2)
        row("one partition over two legs, the second missing, a failure in the first: FAIL, naming the leg",
            "FAIL (1 failed: pi-shell a::y) run=2 ignored=0 (incomplete: leg 2 left no results)", vs["head"]["verdict"], 1, rc, "2",
            vs["head"])
        rc, vs, _, _ = run("none", [(1, 1, None), (2, 2, None), c_gone])
        row("every leg missing: UNKNOWN, no test list", "UNKNOWN (no test list", vs["head"]["verdict"], 1, rc, "1,2,3", vs["head"],
            want_why="leg 1 left no results; leg 2 left no results; leg 3 left no results")
        # A leg its deadline cut short covers fewer repeats than the plan: its failure in a finished
        # repeat stands, the repeat it stopped is done only where every partition reported it, and
        # the leg is named, so a reader of verdicts.tsv sees the coverage is incomplete.
        cut = [dict(n=1, part=1, tests=["a::x"], kinds=[["fail"], ["pass"]], partitions=2, count=2, meta="cancelled=deadline\n"),
               dict(n=2, part=2, tests=["b::z"], kinds=[["pass"], ["pass"]], partitions=2, count=2)]
        rc, vs, t, _ = run("cut", cut, repeat=2)
        row("a leg cut short in repeat 2 after a failure in repeat 1: FAIL, repeat 2 not done, the leg named, its sub-run 2 not read",
            "FAIL (1 failed: pi-shell a::x) run=2 ignored=0 (cut short by the leg's deadline after 1 of 2 repeats",
            vs["head"]["verdict"], 1, rc, "1", vs["head"], want_why="leg 1 was cut short by its deadline", want_read="1=0;2=0,1")
        # A whole partition with no list: no repeat covered every planned partition, and how many did
        # is not known, so the count is not given.
        rc, vs, _, _ = run("cut-gone", [cut[0], dict(n=2, part=2, tests=None, partitions=2, count=2)], repeat=2)
        row("a cut leg beside a partition that left no results: the repeats done are not counted against the lists read",
            "FAIL (1 failed: pi-shell a::x) run=1 ignored=0 (incomplete: leg 2 left no results) (cut short by the leg's deadline; "
            "how many of the 2 repeats every partition finished is not known, since a leg left no test list",
            vs["head"]["verdict"], 1, rc, "1,2", vs["head"], want_read="1=0;2=")
        # A leg with no results whose partition another leg listed hides no test: the count is given.
        rc, vs, _, _ = run("cut-split", [cut[0], dict(n=2, part=2, tests=["b::z"], kinds=[["pass"]], partitions=2, count=1),
                                         dict(n=3, part=2, tests=None, offset=1, partitions=2, count=1)], repeat=2)
        row("a cut leg beside a leg with no results whose partition another leg listed: the repeats done are counted",
            "FAIL (1 failed: pi-shell a::x) run=2 ignored=0 (incomplete: leg 3 left no results) (cut short by the leg's deadline "
            "after 1 of 2 repeats", vs["head"]["verdict"], 1, rc, "1,3", vs["head"])
        rc, vs, _, _ = run("cut-pass", [dict(cut[0], kinds=[["pass"], ["pass"]]), cut[1]], repeat=2)
        row("a leg cut short with no failure: UNKNOWN, cut short after 1 of 2 repeats, the leg named",
            "UNKNOWN (cut short by the leg's deadline after 1 of 2 repeats", vs["head"]["verdict"], 1, rc, "1", vs["head"],
            want_why="leg 1 was cut short by its deadline")
        # A leg whose JUnit report holds a test its own list did not select contradicts itself: none
        # of its statuses is read, so no failure is pinned on a test another leg lists.
        rc, vs, t, _ = run("contradicts", [dict(n=1, part=1, tests=["a::x"], report_runs=[[("b::z", "fail")]], partitions=2),
                                           dict(n=2, part=2, tests=["b::z"], partitions=2)])
        row("a leg that reports a test its list did not select, beside a leg with no report: UNKNOWN, no failure pinned",
            "UNKNOWN (incomplete: leg 1 reported tests its own list did not select; leg 2 left no JUnit report for repeat 1; "
            "no leg reported a test result) run=2 ignored=0", vs["head"]["verdict"], 1, rc, "1,2", vs["head"], want_read="1=;2=")
        row("  the test it reported is not a FAIL", "UNKNOWN 0/1", test_row(t, "b::z"), 1, rc)
        # A leg whose meta.env names another leg: the group reads no test list, and the leg is named
        # as contradictory, not as a leg that left no results.
        rc, vs, _, _ = run("names", [a_pass, b_fail, dict(n=3, part=3, tests=["c::w"], kinds=[["pass"]], names=9)])
        row("a leg whose meta.env names another leg, beside a failure: UNKNOWN, named as contradictory",
            "UNKNOWN (no test list", vs["head"]["verdict"], 1, rc, "3", vs["head"], want_why="leg 3 has a meta.env that names another leg",
            want_read="1=;2=;3=")
        # A leg whose report names one test twice in one repeat contradicts itself too: which of the
        # two cases counts is not known, so none of its statuses is read.
        rc, vs, _, _ = run("duplicate", [dict(n=1, part=1, tests=["a::x"], report_runs=[[("a::x", "pass"), ("a::x", "fail")]], partitions=2),
                                         dict(n=2, part=2, tests=["b::z"], kinds=[["pass"]], partitions=2)])
        row("a leg that reports a test twice in one repeat: UNKNOWN, none of its statuses read",
            "UNKNOWN (incomplete: leg 1 reported a test twice in one repeat; no test failed in the legs that reported) run=2 ignored=0",
            vs["head"]["verdict"], 1, rc, "1", vs["head"], want_read="1=;2=0")
        # A duplicate only in the repeat a deadline stopped: that repeat is not read, so the finished
        # repeat's failure stands (GPT's two-repeat probe of 856f769c, which read UNKNOWN there).
        rc, vs, _, _ = run("duplicate-cut", [dict(n=1, part=1, tests=["a::x"], count=2, partitions=2, meta="cancelled=deadline\n",
                                                  report_runs=[[("a::x", "fail")], [("a::x", "pass"), ("a::x", "pass")]]),
                                             dict(n=2, part=2, tests=["b::z"], kinds=[["pass"], ["pass"]], count=2, partitions=2)],
                           repeat=2)
        row("a duplicate only in the repeat a deadline stopped: the finished repeat's failure stands, FAIL",
            "FAIL (1 failed: pi-shell a::x) run=2 ignored=0 (cut short by the leg's deadline after 1 of 2 repeats",
            vs["head"]["verdict"], 1, rc, "1", vs["head"], want_read="1=0;2=0,1")
        # A plant: a catching test seen in an incomplete plant group is a catch; with no catching test
        # seen and a plant leg missing, the comparison is UNKNOWN, never NOT CAUGHT.
        head3 = [a_pass, b_fail, (3, 3, ["c::w"], [["pass"]])]
        p_a, p_b = dict(n=1, part=1, tests=["a::x", "a::y"], kinds=[["pass", "pass"]]), dict(n=2, part=2, tests=["b::z"], kinds=[["fail"]])
        rc, vs, _, md = run("plant-unknown", head3, plant=[p_a, p_b, dict(n=3, part=3, tests=None)])
        row("an incomplete plant group whose only failure fails at head too: PLANT UNKNOWN, naming the plant side",
            "- macos user: PLANT UNKNOWN: at the plant, leg 3 left no results",
            next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc, "3", vs["plant"])
        rc, vs, _, md = run("plant-caught", head3, plant=[dict(p_a, kinds=[["fail", "pass"]]), p_b, dict(n=3, part=3, tests=None)])
        row("an incomplete plant group with a test that fails there and passes at head: PLANT CAUGHT",
            "- macos user: PLANT CAUGHT by 1 test(s)", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"),
            1, rc, "3", vs["plant"])
        rc, vs, _, md = run("plant-not-caught", head3, plant=[p_a, p_b, dict(n=3, part=3, tests=["c::w"], kinds=[["pass"]])])
        row("a complete plant group with no catching test: PLANT NOT CAUGHT",
            "- macos user: PLANT NOT CAUGHT", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc,
            "", vs["plant"])
        # The same at head: a head leg with no results could hold the catching test.
        p_c = dict(n=3, part=3, tests=["c::w"], kinds=[["fail"]])
        rc, vs, _, md = run("plant-head-gone", [a_pass, b_fail, c_gone], plant=[p_a, p_b, p_c])
        row("a complete plant group beside a head group with a leg that left no results: PLANT UNKNOWN, naming head",
            "- macos user: PLANT UNKNOWN: at head, 1 test(s) that fail at the plant have no verdict: pi-shell c::w",
            next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc, "", vs["plant"])
        rc, vs, _, md = run("plant-head-whole", head3, plant=[p_a, p_b, p_c])
        row("the same with the head group complete: PLANT CAUGHT by the test in that leg (the control)",
            "- macos user: PLANT CAUGHT by 1 test(s)", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"),
            1, rc, "", vs["plant"])
        # Missing evidence counts only where it could change the answer: a complete plant that passed
        # everywhere has no catching failure whatever head is missing; a head test with no verdict that
        # fails at the plant could be a catch even when every head leg reported.
        rc, vs, _, md = run("plant-all-pass", [a_pass, b_fail, c_gone],
                            plant=[p_a, dict(p_b, kinds=[["pass"]]), dict(p_c, kinds=[["pass"]])])
        row("a complete plant group that passed beside an incomplete head group: PLANT NOT CAUGHT",
            "- macos user: PLANT NOT CAUGHT", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc,
            "", vs["plant"])
        rc, vs, _, md = run("plant-head-case", [a_pass, b_fail, dict(n=3, part=3, tests=["c::w", "c::v"], report_runs=[[("c::v", "pass")]])],
                            plant=[p_a, p_b, dict(n=3, part=3, tests=["c::w", "c::v"], kinds=[["fail", "pass"]])])
        row("a head test with no verdict, in legs that all reported, that fails at the plant: PLANT UNKNOWN, naming head",
            "- macos user: PLANT UNKNOWN: at head, 1 test(s) that fail at the plant have no verdict: pi-shell c::w",
            next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc, "", vs["plant"])
        # Each missing result counts only where it could change the comparison.
        head_open = [a_pass, b_fail, dict(n=3, part=3, tests=["c::w", "c::v"], report_runs=[[("c::w", "pass")]])]
        rc, vs, _, md = run("plant-both-open", head_open,
                            plant=[p_a, p_b, dict(n=3, part=3, tests=["c::w", "c::v"], report_runs=[[("c::w", "pass")]])])
        row("a test with no verdict at head and at the plant beside a failure at both: PLANT UNKNOWN, naming both sides",
            "- macos user: PLANT UNKNOWN: at head and at the plant, 1 test(s) have no verdict: pi-shell c::v",
            next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc, "", vs["plant"])
        rc, vs, _, md = run("plant-new-test", head3, plant=[p_a, p_b, dict(n=3, part=3, tests=["c::w", "c::new"], kinds=[["pass", "fail"]])])
        row("a failing test that only the plant selects, head complete: PLANT NOT CAUGHT",
            "- macos user: PLANT NOT CAUGHT", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc,
            "", vs["plant"])
        # A leg that left no results hides nothing when another leg of its partition supplied the
        # partition's list (one partition over two repeat legs, the second missing): a failing test
        # only the plant selects still cannot pass at head.
        rc, vs, _, md = run("plant-split-partition",
                            [dict(n=1, part=1, tests=["a::x"], kinds=[["fail"]], partitions=1),
                             dict(n=2, part=1, tests=None, offset=1, partitions=1)], repeat=2,
                            plant=[dict(n=1, part=1, tests=["a::x", "c::new"], kinds=[["fail", "fail"]], partitions=1),
                                   dict(n=2, part=1, tests=["a::x", "c::new"], kinds=[["fail", "fail"]], offset=1, partitions=1)])
        row("a head leg with no results whose partition another leg listed: a plant-only failing test is PLANT NOT CAUGHT",
            "- macos user: PLANT NOT CAUGHT", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc,
            "", vs["plant"])
        # A whole partition with no list at both sides could hide a catch: both sides are named.
        rc, vs, _, md = run("plant-both-hidden",
                            [dict(n=1, part=1, tests=["a::x"], kinds=[["fail"]], partitions=2), dict(n=2, part=2, tests=None, partitions=2)],
                            plant=[dict(n=1, part=1, tests=["a::x"], kinds=[["fail"]], partitions=2),
                                   dict(n=2, part=2, tests=None, partitions=2)])
        row("a partition with no list at head and at the plant: PLANT UNKNOWN, naming both sides",
            "- macos user: PLANT UNKNOWN: at the plant, leg 2 left no results; at head, leg 2 left no results",
            next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc, "2", vs["plant"], exact=True)
        p_b_open = dict(n=2, part=2, tests=["b::z"])
        rc, vs, _, md = run("plant-open-fails-at-head", head3, plant=[p_a, p_b_open, dict(n=3, part=3, tests=["c::w"], kinds=[["pass"]])])
        row("a plant test with no verdict that fails at head anyway: PLANT NOT CAUGHT",
            "- macos user: PLANT NOT CAUGHT", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc,
            "2", vs["plant"])
        rc, vs, _, md = run("plant-open-passes-at-head", [a_pass, (2, 2, ["b::z"], [["pass"]]), (3, 3, ["c::w"], [["pass"]])],
                            plant=[p_a, p_b_open, dict(n=3, part=3, tests=["c::w"], kinds=[["pass"]])])
        row("the same test passing at head (the control): PLANT UNKNOWN, naming the plant",
            "- macos user: PLANT UNKNOWN: at the plant, 1 test(s) have no verdict: pi-shell b::z",
            next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc, "2", vs["plant"])
        # A head group that reads UNKNOWN (a leg left no results, no failure) does not override
        # decisive per-test evidence: a catch seen is a catch, and a complete plant that passed
        # everywhere holds none.
        head_gone = [a_pass, (2, 2, ["b::z"], [["pass"]]), c_gone]
        rc, vs, _, md = run("plant-caught-head-unknown", head_gone, plant=[p_a, p_b, dict(p_c, kinds=[["pass"]])])
        row("a catch seen beside a head group that reads UNKNOWN for an unrelated missing leg: PLANT CAUGHT",
            "- macos user: PLANT CAUGHT by 1 test(s)", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"),
            1, rc, "", vs["plant"])
        rc, vs, _, md = run("plant-pass-head-unknown", head_gone, plant=[p_a, dict(p_b, kinds=[["pass"]]), dict(p_c, kinds=[["pass"]])])
        row("a complete plant that passed everywhere beside a head group that reads UNKNOWN: PLANT NOT CAUGHT",
            "- macos user: PLANT NOT CAUGHT", next((l for l in md.splitlines() if "macos user: PLANT" in l), "no plant line"), 1, rc,
            "", vs["plant"])
        rc, vs, _, _ = run("no-report", [(1, 1, ["a::x"])])
        row("a lone leg with a list and no JUnit report: UNKNOWN, no leg reported a result",
            "UNKNOWN (incomplete: leg 1 left no JUnit report for repeat 1; no leg reported a test result) run=1 ignored=0",
            vs["head"]["verdict"], 1, rc, "1", vs["head"], want_read="1=")
        rc, vs, _, _ = run("complete", head3)
        row("a complete group with a failure names no missing leg",
            "FAIL (1 failed: pi-shell b::z) run=4 ignored=0", vs["head"]["verdict"], 1, rc, "", vs["head"], exact=True, want_why="",
            want_read="1=0;2=0;3=0")
        rc, vs, _, _ = run("pass", [a_pass, (2, 2, ["b::z"], [["pass"]]), (3, 3, ["c::w"], [["pass"]])])
        row("a complete group that passed exits 0", "PASS (4 passed in 1 of 1 repeats) run=4 ignored=0", vs["head"]["verdict"], 0, rc,
            "", vs["head"], exact=True, want_why="")
    bad = 0
    for name, ok, got in rows:
        print(f"{'OK      ' if ok else 'MISMATCH'} incomplete: {name}: {got}")
        bad |= not ok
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
    bad = classifier_selftest() | scope_selftest() | partition_selftest() | incomplete_selftest()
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
