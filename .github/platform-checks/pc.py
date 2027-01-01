#!/usr/bin/env python3
"""Platform checks: plan a dispatch, classify its nextest results, and scan logs before upload.

  pc.py plan               check the dispatch inputs (PC_* environment variables) as given,
                           and write the build and leg matrices as step outputs
  pc.py selftest           the controls on hand-made inputs: classifier rows with known
                           verdicts, and planted tokens the scan must find; exit 1 on a miss
                           (controls.sh runs the same classifier on real nextest output)
  pc.py scan PATH...       exit 1 when a file under PATH holds a private key block, a token
                           shape, the run's own token or an ACTIONS_* value; prints file, line
                           and pattern name only, never the text. Runs the planted-token
                           control first and exits 2 when the scan misses its own canaries.
  pc.py brief JUNIT        one console line for one leg's JUnit report
  pc.py verdict DIR        the verdict of one leg's results (DIR: meta.env, list.json,
                           junit.xml), then one line per test
  pc.py report RESULTS BUILDS OUT
                           the verdicts as markdown on stdout, plus OUT/summary.md,
                           OUT/verdicts.tsv (each row naming this report's run and attempt)
                           and OUT/tests.tsv; exit 0 when the run passed, 1 when something
                           failed (a test, a build, a plant not caught, clippy), else 2
                           (UNKNOWN: something is not there or not this attempt's).
                           Each build and leg reads its folder NAME-a<attempt> for the attempt
                           its job last ran in (on a re-run, from PC_ATTEMPTS_DIR). A download
                           whose step outcome (PC_RESULTS_DOWNLOAD, PC_BUILDS_DOWNLOAD) is not
                           success is not read: its rows and the run read UNKNOWN
  pc.py pick-archive ARCHIVES STEM TREE
                           the archive a test leg of TREE runs: of the folders STEM-a<attempt>
                           under ARCHIVES (every attempt's pc-archive of the leg's build), the
                           newest attempt whose build succeeded for TREE and whose archive
                           `zstd -t` reads whole, never the highest artifact id; moves its
                           contents to $PC/archive. When none qualifies, or neither download
                           try completed (PC_ARCHIVES_TRY1, PC_ARCHIVES_TRY2: the steps'
                           outcomes), writes $PC/results/meta.env with a note that names the
                           build and each attempt seen (PC_PLATFORM, PC_BUILD, PC_WHO, PC_LEG),
                           and exits 1
  pc.py test-features CRATE...
                           `CRATE/test-support` a line for each CRATE that declares that
                           feature, from `cargo metadata --no-deps` on stdin: the features its
                           own tests need, which `-p` alone does not turn on

Verdicts follow the PP109 classifier (scratch-pp109-run.sh), read from nextest's test list
and JUnit report instead of libtest's text. Per tree, platform and user, over every repeat:
  TIMEOUT  a test the filter selects ran past the per-test time bound and nextest ended it
           (nextest's own TIMEOUT status, with the test named)
  FAIL     a test the filter selects failed in some repeat
  UNKNOWN  the leg was cut short by its deadline (leg.sh stops nextest in time for it to write
           its report before the job limit) with no failure in the repeats it finished; the
           repeat it stopped is never counted
  UNKNOWN  a leg whose job's last attempt is not known (no job list on a re-run), or whose
           meta.env names another run or attempt than the one its job last ran in, or none:
           its results are not counted, so its repeats have no report; a failure another leg
           shows still stands
  UNKNOWN  the filter selected no test that runs here (none, or only #[ignore] ones), no test
           list, a repeat with no JUnit report (build failed, crash, job ended), a selected
           test missing from a report or unable to start, a reported test the list did not
           select
  FLAKY    every selected test passed in every repeat, some only on a nextest retry
  PASS     every selected test passed on its first try in every repeat, at least one ran;
           #[ignore] tests are counted apart, never as a pass or a failure
"""

import contextlib
import hashlib
import io
import json
import os
import random
import re
import shlex
import shutil
import string
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime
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


def plan():
    """Check each input exactly as the jobs will use it (nothing is stripped or rewritten)."""
    env = os.environ
    if env.get("GITHUB_REF") != "refs/heads/platform-checks":
        die(f"dispatch this workflow with --ref platform-checks, not {env.get('GITHUB_REF')}: "
            "its caches and its permissions are scoped to that ref")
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
                    for k, off, count in shares:
                        leg_rows.append({
                            "platform": p, "runner": RUNNERS[p], "tree": tree,
                            "build": "base" if tree == "base" else "head", "who": who,
                            "leg": k, "offset": off, "count": count,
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
    print(f"PLAN {sum(len(out[f'builds_{p}']) for p in RUNNERS)} build jobs, {total} test legs", file=sys.stderr)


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


def classify(runnable, ignored, reports, repeat, listed=True, cut_short=False, unread="", unread_tests=()):
    """One group's verdict: one tree, platform and user over every repeat.

    reports: {repeat index from 1: {key: status}, or None when that repeat left no report}.
    unread: why this group's passes stand for nothing (reach_refusal), or "" when they stand.
    unread_tests: the (repeat, key) readings that refusal covers; a pass there is read as nothing,
        and a failure, a timeout or an error there is kept as reported. The verdict line then
        names the refusal beside the failures.
    Returns (verdict line, {key: per-test row}).
    """
    if not listed:
        return "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=?", {}
    n_ign = len(ignored)
    if not runnable:
        return f"UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored={n_ign}", {}
    rows = {key: {"PASS": 0, "FLAKY": 0, "FAIL": 0, "TIMEOUT": 0, "ERROR": 0, "MISSING": 0, "UNREAD": 0}
            for key in runnable}
    # (repeat, key) readings a refused leg covers (reach_refusal): that leg ran the test without the
    # namespace it needs and nextest reported the early return as a pass, so a pass there read
    # nothing of the test and is counted apart (UNREAD). A failure, a timeout or an error there is a
    # fault the leg did see, so it is kept as reported: dropping it hid an observed failure behind
    # UNKNOWN. Verdicts combine per leg, and UNKNOWN stands only where there is nothing to read.
    unread_reads = set(unread_tests)
    kept = ("FAIL", "TIMEOUT", "ERROR")
    no_report, extra = [], set()
    for i in range(1, repeat + 1):
        got = reports.get(i)
        if got is None:
            no_report.append(i)
            for key in runnable:
                rows[key]["MISSING"] += 1
            continue
        ran = {k: v for k, v in got.items() if v != "SKIPPED"}
        extra |= set(ran) - runnable
        for key in runnable:
            status = ran.get(key)
            if (i, key) in unread_reads and status not in kept:
                rows[key]["UNREAD"] += 1
            else:
                rows[key]["MISSING" if status is None else status] += 1
    tests = {}
    for key, c in rows.items():
        if c["TIMEOUT"]:
            v = "TIMEOUT"
        elif c["FAIL"]:
            v = "FAIL"
        elif c["ERROR"] or c["MISSING"] or c["UNREAD"]:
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
    done = repeat - len(no_report)
    cut = f"cut short by the leg's deadline after {done} of {repeat} repeats; the repeat it stopped is not counted"
    # A failure in a finished repeat stands even when the leg was cut short, and beside a refusal,
    # which the line names too: the failures and what was not read are reported together.
    beside = (f" ({cut})" if cut_short else "") + (f" (and passes it covers stand for nothing: {unread})" if unread else "")
    if counts["TIMEOUT"]:
        return f"TIMEOUT ({counts['TIMEOUT']} past the time bound: {named('TIMEOUT')}) {tail}{beside}", tests
    if counts["FAIL"]:
        return f"FAIL ({counts['FAIL']} failed: {named('FAIL')}) {tail}{beside}", tests
    if cut_short:
        return f"UNKNOWN ({cut}) {tail}", tests
    if no_report:
        shown = ",".join(map(str, no_report[:10])) + ("..." if len(no_report) > 10 else "")
        return f"UNKNOWN (no JUnit report for repeat {shown}) {tail}", tests
    if extra:
        return f"UNKNOWN (the reports hold {len(extra)} tests the list did not select) {tail}", tests
    if unread:
        return f"UNKNOWN ({unread}) {tail}", tests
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


class KV(dict):
    """read_kv's result: the last value of each key, and in `repeated` each key the file gives more
    than once (a dict keeps one value, so a reader of a key that must be written once asks here)."""
    repeated = ()


def read_kv(path):
    out, seen, repeated = KV(), set(), []
    if path.is_file():
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                k = k.strip()
                if k in seen and k not in repeated:
                    repeated.append(k)
                seen.add(k)
                out[k] = v.strip()
    out.repeated = tuple(repeated)
    return out


# leg.sh's REACH probe writes `reach=` into a Linux leg's meta.env: "reaches <path>: <the feature
# list obash printed for its own --supported flag>" when this leg's user, as root of a user
# namespace of its own, ran that obash there. The tests below start their shells in such a
# namespace, and return early where the host refuses one; nextest then reports them passed (run
# 52481667174: the user leg's namespace was refused and these three read PASS). So a leg that
# selected one of them and whose probe did not read the path says nothing about it: the group
# and each test the refusal covers read UNKNOWN. A leg that selected none of them needs
# no such reading, nor do the platforms that have no namespace of this kind. A test added to
# pi-shell that needs the namespace belongs in this set: it is named here, not read from the
# tree, because the report reads the artifacts of a run, not the source.
LINUX_PLATFORMS = ("ubuntu",)
NAMESPACE_TESTS = {
    ("pi-shell::process_shell", "a_uid_without_a_password_entry_has_each_shells_defaults"),
    ("pi-shell::process_shell", "a_login_shell_without_home_reads_the_profile_in_its_password_database_home"),
    ("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh"),
}


# A probe success line, whole (reach-probe.py's main): the path (no colon, no parenthesis), the
# sha256, the route (the sealed copy or the file's own descriptor, by execveat or /proc; the
# descriptor route may say why the sealed copy did not run), and the feature count and list.
REACH_LINE = re.compile(r"reaches (?P<path>/[^():\n]*): sha256 (?P<digest>[0-9a-f]{64}) "
                        r"\(run by (?P<route>(?:sealed copy|descriptor) by (?:execveat|/proc))(?P<why>; [^()\n]*)?\), "
                        r"(?P<count>[0-9]+) features: (?P<features>\[[^\n]*\])")


# The feature names the probe requires in obash's answer (reach-probe.py MARKERS).
REACH_MARKERS = ("trap", "kill", "job-control")
# The reasons the probe gives on its descriptor route (reach-probe.py reading_fd's why_not): the
# sealed copy could not be made, or it ran by neither route. Each is followed by the error.
REACH_FALLBACK_WHY = re.compile(r"; (?:no sealed copy|the sealed copy ran by neither route): \S[^()\n]*")
# The meta.env keys leg.sh writes once each for the REACH reading.
REACH_KEYS = ("reach", "obash_sha256")


def reach_doubt(reach, recorded):
    """Why a `reaches` line stands for nothing, or "" when it stands. The whole line must parse into
    its fields (REACH_LINE), its feature count must match its list, and its sha256 must be the one the
    build recorded (meta.env's obash_sha256), which leg.sh hands the probe. A line cut short, one
    whose fields contradict each other, one run by any other route, and one with no recorded digest
    beside it are no reading of the obash this job built. No field is taken from a part of the line."""
    if not re.fullmatch(r"[0-9a-f]{64}", recorded):
        return "there is no recorded sha256 to compare it with"
    m = REACH_LINE.fullmatch(reach)
    if not m:
        return "it is no whole success record (path, sha256, route, feature count and list)"
    if m.group("route").startswith("sealed copy") and m.group("why"):
        return f"it says it ran the sealed copy and gives a reason there was none ({m.group('why')[2:120]})"
    if m.group("route").startswith("descriptor") and not m.group("why"):
        return "it says it ran the file's own descriptor and gives no reason the sealed copy did not run"
    if m.group("why") and not REACH_FALLBACK_WHY.fullmatch(m.group("why")):
        return f"its reason the sealed copy did not run is none the probe gives ({m.group('why')[2:120]})"
    if len(m.group("count")) > 4:
        return f"its feature count has {len(m.group('count'))} digits"
    try:
        features = json.loads(m.group("features"))
    except (ValueError, RecursionError):
        return "its feature list is no JSON"
    if not isinstance(features, list) or len(features) != int(m.group("count")):
        return f"it says {m.group('count')} features and lists {len(features) if isinstance(features, list) else 'none'}"
    if not all(isinstance(f, str) and f for f in features) or any(k not in features for k in REACH_MARKERS):
        return f"its feature list is no list the probe accepts (names, holding {', '.join(REACH_MARKERS)})"
    if m.group("digest") != recorded:
        return f"it names sha256 {m.group('digest')}, and the build recorded {recorded}"
    return ""


def reach_refusal(meta, runnable):
    """(why one leg's passes stand for nothing, the tests that covers), or ("", ()) when they stand.

    meta: the leg's meta.env. runnable: the tests its filter selected, or None for no list.
    The second item is every selected test that needs the namespace: each reads UNKNOWN, since this
    leg ran it without one and nextest reported the early return as a pass."""
    if meta.get("platform") not in LINUX_PLATFORMS:
        return "", ()
    needs = sorted(NAMESPACE_TESTS & set(runnable or ()))
    if not needs:
        return "", ()
    reach = meta.get("reach", "")
    # The digest the build job recorded (build.env's obash_sha256, carried to the leg in the
    # archive) is named here: a leg with no recorded digest is the case the probe refuses, and
    # the reader of the report should see which of the two it was.
    recorded = meta.get("obash_sha256", "")
    said = f"the build recorded sha256 {recorded}" if recorded else "the build recorded no obash digest"
    # leg.sh writes each of these once: a meta.env that gives one twice holds two readings, and which
    # one the probe wrote cannot be told (a dict keeps the last).
    twice = [k for k in REACH_KEYS if k in getattr(meta, "repeated", ())]
    if twice:
        said = f"{said}; its meta.env gives {' and '.join(k + '=' for k in twice)} more than once, so which one the probe wrote cannot be told"
    elif reach.startswith("reaches "):
        doubt = reach_doubt(reach, recorded)
        if not doubt:
            return "", ()
        said = f"{said}; the success line is no reading: {doubt}"
    return (f"{len(needs)} test(s) of this leg need a user namespace ({', '.join(n for _, n in needs[:3])}) and it "
            f"was not read, so a test that returns early without one still reads as a pass: {said}; "
            f"REACH {reach or 'no reach line in its meta.env'}"), tuple(needs)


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
    gap, gap_tests = reach_refusal(meta, runnable)
    line, tests = classify(runnable or set(), ignored or set(), {i - offset: r for i, r in reports.items()},
                           count, runnable is not None, cut, gap,
                           [(i, key) for i in range(1, count + 1) for key in gap_tests])
    print(line)
    for (binary, name), t in sorted(tests.items()):
        print(f"  {binary} {name} {t['verdict']} {t['passed']}/{t['of']}")


# ---------------------------------------------------------------- the archive a leg runs


def archive_refusal(c, tree):
    """Why attempt record c cannot serve a test leg of `tree`, or "" when it can. c: {attempt,
    id, exit, plant_exit, archives}: the build record's fields and the archive files it holds."""
    if c.get("exit") is None:
        return "no build record"
    if c["exit"] != "0":
        return f"build exit={c['exit']}"
    if tree == "plant" and c.get("plant_exit", "") not in ("", "0"):
        return f"plant_exit={c['plant_exit']}"
    if f"{tree}.tar.zst" not in c["archives"]:
        return f"no {tree}.tar.zst"
    return ""


def pick_archive(candidates, tree, fault=lambda c: ""):
    """The candidate a test leg of `tree` runs, or None: the newest attempt whose build succeeded
    for that tree and whose archive `fault` finds whole (it returns why not, or ""). Never the
    highest artifact id, which is what a download by name returns: ids do not follow attempts (run
    52275580885: attempt 2's archive has id 18046686611, attempt 3's 18046559006). Sets c["why"]
    on each candidate it reads, newest first: why it was refused, or "" for the one it chose."""
    for c in sorted(candidates, key=lambda c: c["attempt"], reverse=True):
        c["why"] = archive_refusal(c, tree) or fault(c)
        if not c["why"]:
            return c
    return None


# How long `zstd -t` may take over all of one leg's archives together; an archive not tested by
# then is not taken. It comes out of the 20 minutes between the leg job's limit and leg.sh's
# watchdog (leg.sh), as the archive download does. pick-archive, zstd -t included, took 5.5 s on a
# 1.55 GB archive (run 53156827738, ubuntu-24.04); the largest archive artifact seen is 3.25 GB
# (run 53143085354).
ZSTD_SECONDS = 120


def archive_fault(path, deadline, budget):
    """Why the archive at path is not whole, or "": `zstd -t` decompresses every frame to its end
    and writes nothing. nextest reads an archive only as far as the end of its tar, so an archive
    one byte short still extracted, and its tests ran and passed; zstd -t reads it as a premature
    end. An archive zstd cannot test is not taken either, nor one it cannot test by `deadline`
    (time.monotonic()), the end of the `budget` seconds that all of the leg's archives share."""
    path = Path(path)
    zstd = shutil.which("zstd")
    if not zstd:
        return f"{path.name} not tested: zstd is not on PATH"
    left = deadline - time.monotonic()
    if left <= 0:
        return f"{path.name} not tested: the {budget} s for testing this leg's archives ran out"
    try:
        p = subprocess.run([zstd, "-t", "-q", str(path)], capture_output=True, text=True, errors="replace", timeout=left)
    except subprocess.TimeoutExpired:
        return f"{path.name} not tested: zstd -t did not end within the {budget} s for testing this leg's archives"
    except OSError as err:
        return f"{path.name} not tested: zstd -t did not start ({err})"
    if p.returncode != 0:
        said = " ".join(p.stderr.replace(str(path), path.name).split())[-200:] or "no message"
        return f"{path.name} is not whole: zstd -t exit {p.returncode}: {said}"
    return ""


def download_gap(what, tries):
    """"" when a try of a download completed, else why no file of it may be read. tries: each
    try's step outcome (steps.<id>.outcome: success, failure, cancelled or skipped; "" when not
    given). A try that fails or hits its time bound can leave part of a file that reads as whole:
    an archive one byte short runs and passes, a build.env cut short reads FAILED (exit ?), and a
    meta.env that lost its last line, cancelled=deadline, turns an UNKNOWN leg into a PASS."""
    if "success" in tries:
        return ""
    return f"the download of {what} did not complete (its tries: {', '.join(t or 'no outcome given' for t in tries)})"


def choose_archive(root, stem, tree, dest, meta_path, fields, tries, budget=ZSTD_SECONDS):
    """Moves the contents of the folder <stem>-a<attempt> under root that pick_archive chooses, its
    archive tested by archive_fault, into dest, and returns 0. tries: the download's step outcomes;
    when none is success, no folder is read. budget: the seconds `zstd -t` may take over all the
    archives it tests. When no attempt qualifies, writes meta_path with `fields` (platform, tree,
    who, leg) and a note that names the build and why each attempt seen was refused, and returns
    1. A leg cannot see artifact ids, so each candidate's id is None."""
    def refuse(note):
        path = Path(meta_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        ident = {"run_id": os.environ.get("GITHUB_RUN_ID", ""), "attempt": os.environ.get("GITHUB_RUN_ATTEMPT", "")}
        path.write_text("".join(f"{k}={fields[k]}\n" for k in ("platform", "tree", "who", "leg"))
                        + "".join(f"{k}={v}\n" for k, v in ident.items()) + f"note={note}\n", encoding="utf-8")
        print(f"::error::{note}")
        return 1

    gap = download_gap(f"the archives of build {fields['build']} on {fields['platform']}", tries)
    if gap:
        return refuse(f"no archive of {tree} is read: {gap}, and a try that fails can leave part of an archive")
    root = Path(root)
    candidates = []
    for d in sorted(root.glob(f"{stem}-a*")) if root.is_dir() else []:
        m = re.fullmatch(re.escape(stem) + r"-a([1-9][0-9]*)", d.name)
        if not (m and d.is_dir()):
            continue
        kv = read_kv(d / "build.env")
        candidates.append({"attempt": int(m.group(1)), "id": None, "dir": d, "exit": kv.get("exit"),
                           "plant_exit": kv.get("plant_exit", ""),
                           "archives": {f.name for f in d.glob("*.tar.zst") if f.is_file() and f.stat().st_size > 0}})
    candidates.sort(key=lambda c: c["attempt"])
    deadline = time.monotonic() + budget
    chosen = pick_archive(candidates, tree, lambda c: archive_fault(c["dir"] / f"{tree}.tar.zst", deadline, budget))

    def said(c):
        if "why" not in c:  # older than the one chosen, so not tested
            return archive_refusal(c, tree) or "not tested: a newer attempt was chosen"
        return c["why"] or "chosen"

    seen = ", ".join(f"a{c['attempt']}: {said(c)}" for c in candidates)
    seen = seen or f"none: no {stem}-a<attempt> folder was downloaded"
    if chosen is None:
        return refuse(f"no archive of {tree} from a build that succeeded: build {fields['build']} on "
                      f"{fields['platform']}, attempts seen [{seen}]")
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    for f in chosen["dir"].iterdir():
        shutil.move(str(f), str(dest / f.name))
    print(f"ARCHIVE {tree}: attempt {chosen['attempt']} of {stem} (attempts seen [{seen}])")
    return 0


# ---------------------------------------------------------------- report


def job_attempts(attempts_dir, run_attempt):
    """({job name: the attempt it last ran in}, "") for attempt run_attempt of a re-run, or
    (None, why) when the files the report job wrote cannot tell. starts.tsv: attempt, its start
    time. jobs.tsv: the job list of attempt run_attempt, name and start time. That list copies a
    job that did not run again with its own start time, so a job last ran in the latest attempt
    that started at or before it; a job with no start time has not started in this attempt."""
    def when(text):
        return datetime.fromisoformat(text.replace("Z", "+00:00"))

    d = Path(attempts_dir or "")
    try:
        starts = {}
        for line in (d / "starts.tsv").read_text(encoding="utf-8").splitlines():
            n, _, t = line.partition("\t")
            starts[int(n)] = when(t)
        rows = [line.split("\t") for line in (d / "jobs.tsv").read_text(encoding="utf-8").splitlines() if line]
    except (OSError, ValueError) as err:
        return None, f"the run's job list was not read ({type(err).__name__})"
    missing = [n for n in range(1, run_attempt + 1) if n not in starts]
    if missing or not rows or any(len(r) != 2 for r in rows):
        return None, f"the run's job list is incomplete (start time missing for attempts {missing}, {len(rows)} jobs)"
    out = {}
    try:
        for name, started in rows:
            t = when(started) if started else None
            out[name] = run_attempt if t is None else max([n for n, s in starts.items() if s <= t and n <= run_attempt], default=1)
    except ValueError as err:
        return None, f"a start time in the run's job list is unreadable ({err})"
    return out, ""


def newest_folder(root, stem, job, run_attempt, attempts, attempts_why):
    """(folder, attempt, note) for the artifact folder <stem>-a<attempt> of the attempt `job`
    last ran in; the folder may not exist. On a re-run whose job list could not tell (attempts
    None, or no row for `job`), the newest attempt with a folder, and a note that says so."""
    if run_attempt == 1:
        return Path(root) / f"{stem}-a1", 1, ""
    if attempts is not None and job in attempts:
        n = attempts[job]
        return Path(root) / f"{stem}-a{n}", n, ""
    found = [int(m.group(1)) for d in Path(root).glob(f"{stem}-a*")
             if d.is_dir() and (m := re.fullmatch(re.escape(stem) + r"-a([1-9][0-9]*)", d.name))]
    n = max(found, default=run_attempt)
    why = attempts_why or f"the run's job list has no job named {job!r}"
    return Path(root) / f"{stem}-a{n}", n, f"the attempt it last ran in is UNKNOWN ({why}); read attempt {n}, its newest artifact"


def leg_refusal(meta, attempt, why, env):
    """Why a test leg's results are not counted, else "": the attempt its job last ran in is not
    known (WHY, newest_folder's note: the newest folder read may be an older attempt's), or its
    meta.env (META) names another run or another attempt than that one (ATTEMPT), or names none,
    or this run's own id (GITHUB_RUN_ID) is not known. A folder with no meta.env is passed on:
    it has no results, which leg_results and the report say."""
    if why:
        return f"not counted: {why}"
    if not meta:
        return ""
    run_id = env.get("GITHUB_RUN_ID", "")
    if not run_id:
        return "not counted: this run's id (GITHUB_RUN_ID) is not known, so no leg can be shown to be of it"
    got = (meta.get("run_id", ""), meta.get("attempt", ""))
    if got == (run_id, str(attempt)):
        return ""
    if not all(got):
        return (f"stale: its results name no run or attempt (run {got[0] or '(none named)'} attempt "
                f"{got[1] or '(none named)'}), so they cannot be shown to be of attempt {attempt} (run {run_id}), "
                "the one its job last ran in: not counted")
    return (f"stale: its results name run {got[0]} attempt {got[1]}, not attempt {attempt} (run {run_id}), the one its "
            "job last ran in: not counted")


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
    # ok: the run passed. fault: something failed (exit 1); a run that is not ok with no fault is
    # UNKNOWN (exit 2): a record, a leg or a reading that is not there or not this attempt's.
    ok, fault = True, False
    # A re-run keeps the older attempts' artifacts beside the new ones: each build and leg reads
    # the attempt its job last ran in, and says which.
    run_attempt = int(env.get("GITHUB_RUN_ATTEMPT") or "1")
    attempts, attempts_why = job_attempts(env.get("PC_ATTEMPTS_DIR"), run_attempt) if run_attempt > 1 else ({}, "")
    read_from = []
    # A download of this job that did not complete (its step failed or hit its time bound) may
    # have left part of a file that reads as whole: no file of it is read, its rows read UNKNOWN,
    # and so does the run, whatever the other download's files say.
    gaps = {"results": download_gap("the leg results (pc-results-*)", [env.get("PC_RESULTS_DOWNLOAD", "")]),
            "builds": download_gap("the build records (pc-build-*)", [env.get("PC_BUILDS_DOWNLOAD", "")])}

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
    if any(gaps.values()):
        md.append("## Downloads")
        md.append("")
        md.extend(f"- UNKNOWN: {gap}. A download that fails or hits its time bound can leave part of a file that reads "
                  "as whole, so the report reads no file of it. A re-run of this job downloads it again."
                  for gap in gaps.values() if gap)
        md.append("")
    attempts_at = len(md)

    images = defaultdict(set)
    md.append("## Builds")
    md.append("")
    md.append("| platform | tree | result | cargo cache | build s | plant build s | image | rustc |")
    md.append("|---|---|---|---|---|---|---|---|")
    for b in builds:
        job = f"{b['platform']} / build {b['tree']}"
        d, n, why = newest_folder(builds_dir, f"pc-build-{b['platform']}-{b['tree']}", job, run_attempt, attempts, attempts_why)
        read_from.append((job, n, d.is_dir(), why))
        if gaps["builds"]:
            ok = False
            md.append(f"| {b['platform']} | {b['tree']} | UNKNOWN (not read: {gaps['builds']}) | | | | | |")
            continue
        kv = read_kv(d / "build.env")
        if not kv:
            ok = False
            where = f" from attempt {n}, the one it last ran in" if run_attempt > 1 else ""
            md.append(f"| {b['platform']} | {b['tree']} | UNKNOWN (no build record{where}: the job failed early, "
                      "or the scan refused its logs) | | | | | |")
            continue
        images[b["platform"]].add(kv.get("image", "?"))
        result = "built" if kv.get("exit") == "0" else f"FAILED (exit {kv.get('exit', '?')})"
        # A build that failed, built another commit or tree, or a plant that did not apply is a
        # fault (exit 1); a record that is not there is UNKNOWN (exit 2).
        if kv.get("exit") != "0":
            ok, fault = False, True
        if kv.get("plant_exit", "") not in ("", "0"):
            ok, fault = False, True
            result += f"; plant: {kv['plant_exit']}"
        want = env.get("PC_BASE") if b["tree"] == "base" else env["PC_HEAD"]
        if kv.get("sha") != want:
            ok, fault = False, True
            result += f"; built {kv.get('sha', '?')}, not {want}"
        if env.get("PC_PLANT") and b["tree"] == "head" and kv.get("plant_tree") != env.get("PC_PLANT_TREE"):
            ok, fault = False, True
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
        runnable = ignored = None
        listed, cut = True, False
        reports, notes, unread, unread_tests = {}, [], [], set()
        for leg in members:
            job = f"{platform} / test {tree} {who} {leg['leg']}"
            d, n, why = newest_folder(results_dir, f"pc-results-{platform}-{tree}-{who}-{leg['leg']}", job,
                                      run_attempt, attempts, attempts_why)
            read_from.append((job, n, d.is_dir(), why))
            if gaps["results"]:
                listed = False
                notes.append(f"leg {leg['leg']}: not read: {gaps['results']}")
                continue
            meta = read_kv(d / "meta.env")
            if meta.get("image"):
                images[platform].add(meta["image"])
            # A folder without meta.env (a leg cancelled before its tests wrote one) has no results;
            # only a meta.env that is there can name another leg.
            if meta and [meta.get(k) for k in ("platform", "tree", "who", "leg")] != [platform, tree, who, str(leg["leg"])]:
                listed = False
                notes.append(f"leg {leg['leg']}: its meta.env names another leg")
                continue
            # A leg whose job's last attempt is not known, or whose results name another run or
            # attempt (or none), is not counted: its repeats have no report here, and a failure
            # another leg of this attempt shows still stands.
            refused = leg_refusal(meta, n, why, env)
            if refused:
                notes.append(f"leg {leg['leg']}: {refused}")
                continue
            r, ig, reps, leg_cut, note = leg_results(d, leg["offset"], leg["count"])
            if run_attempt > 1 and not meta:
                note = (f"no results from attempt {n}, the one it last ran in (it failed early, was cancelled, "
                        "or the scan refused its logs)")
            reports.update(reps)
            cut = cut or leg_cut
            if note:
                notes.append(f"leg {leg['leg']}: {note}")
            gap, gap_tests = reach_refusal(meta, r)
            if gap and gap not in unread:
                unread.append(gap)
            # Only this leg's repeats read nothing: another leg of the group, whose probe reached
            # obash, read the test, and its failure stands (classify).
            unread_tests |= {(i, key) for i in range(leg["offset"] + 1, leg["offset"] + leg["count"] + 1)
                             for key in gap_tests}
            if r is None:
                listed = False
            elif runnable is None:
                runnable, ignored = r, ig
            elif (r, ig) != (runnable, ignored):
                listed = False
                notes.append(f"leg {leg['leg']}: its test list differs from another leg's")
        line, tests = classify(runnable or set(), ignored or set(), reports, repeat,
                               listed and runnable is not None, cut, "; ".join(unread), unread_tests)
        if notes:
            line += " (" + "; ".join(notes) + ")"
        group_tests[(platform, tree, who)] = tests
        group_lines[(platform, tree, who)] = line
        verdict_rows.append((platform, tree, who, line))
        md.append(f"| {platform} | {tree} | {who} | {line} |")
        for (binary, test), t in sorted(tests.items()):
            test_rows.append((platform, tree, who, binary, test, t["verdict"], f"{t['passed']}/{t['of']}",
                              t["FLAKY"], t["FAIL"], t["TIMEOUT"], t["ERROR"] + t["MISSING"]))
    md.append("")
    if run_attempt > 1:
        section = ["## Attempts", "",
                   f"Attempt {run_attempt} of this run. A re-run keeps the older attempts' artifacts; each build "
                   "and leg reads the artifact of the attempt its job last ran in.", "",
                   "| job | attempt read | artifact |", "|---|---|---|"]
        for job, n, there, why in read_from:
            section.append(f"| {job} | {n} | {'found' if there else 'none: UNKNOWN'}{'; ' + why if why else ''} |")
        md[attempts_at:attempts_at] = section + [""]

    # The run passes when head and base pass everywhere and, with a plant, the plant is caught
    # everywhere: some test fails or times out at the plant and passes at head.
    caught = {}
    for (platform, tree, who), line in group_lines.items():
        if tree != "plant":
            if not line.startswith(passing):
                ok = False
                # A failure, a timeout or a pass only on a retry was seen; an UNKNOWN was not.
                fault = fault or not line.startswith("UNKNOWN")
            continue
        th, tp = group_tests.get((platform, "head", who), {}), group_tests[(platform, tree, who)]
        if line.startswith("UNKNOWN") or not tp:
            caught[(platform, who)] = None  # nothing usable ran at the plant: not a blind test
        else:
            caught[(platform, who)] = sorted(k for k, t in tp.items()
                                             if t["verdict"] in ("FAIL", "TIMEOUT") and th.get(k, {}).get("verdict") in passing)
    if any(not keys for keys in caught.values()):
        ok = False
    # A plant no test caught is a fault; one nothing usable ran at is UNKNOWN.
    fault = fault or any(keys == [] for keys in caught.values())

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

    # Clippy on the macOS and Windows head trees (clippy.py), when the clippy input names crates:
    # a platform whose result is not PASS or KNOWN fails the run. A reader that fails is named.
    # Its record is read from the head build's folder of the attempt that job last ran in, as the
    # build row is, and from no other attempt, and not at all when the build records' download did
    # not complete.
    if env.get("PC_CLIPPY") and gaps["builds"]:
        ok = False
        md.extend(["## Clippy on the macOS and Windows head trees", "", f"UNKNOWN: not read: {gaps['builds']}", ""])
    elif env.get("PC_CLIPPY"):
        try:
            import importlib.util
            spec = importlib.util.spec_from_file_location("pc_clippy", Path(__file__).resolve().parent / "clippy.py")
            pc_clippy = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(pc_clippy)
            head_dirs = {p: newest_folder(builds_dir, f"pc-build-{p}-head", f"{p} / build head", run_attempt, attempts, attempts_why)
                         for p in ("macos", "windows")}
            clippy_md, clippy_ok = pc_clippy.report(builds_dir, out_dir, env, head_dirs)
        except Exception as e:  # noqa: BLE001 -- any failure of the reader is the run's UNKNOWN, named
            clippy_md, clippy_ok = ["## Clippy on the macOS and Windows head trees", "",
                                    f"UNKNOWN: the clippy reader failed: {type(e).__name__}: {e}", ""], False
        md.extend(clippy_md)
        ok = ok and clippy_ok
        # A platform clippy reads FAIL on is a fault; any other result short of PASS or KNOWN is
        # UNKNOWN, as is a clippy.json the reader did not write.
        try:
            judged = json.loads((out_dir / "clippy.json").read_text(encoding="utf-8")).get("platforms") or {}
            fault = fault or any(isinstance(g, dict) and g.get("verdict") == "FAIL" for g in judged.values())
        except (OSError, ValueError, AttributeError):
            pass

    if any(gaps.values()):
        # No PASS and no FAILED from files that may be cut short: the run is UNKNOWN (exit 2).
        ok, fault = False, False
        conclusion = "UNKNOWN: a download of this job did not complete, so the report read no file of it (see Downloads above)."
    elif ok:
        conclusion = ("PASS: head" + (" and base" if env.get("PC_BASE") else "") + " passed everywhere"
                      + (", and every plant was caught." if caught else "."))
    else:
        conclusion = "not PASS (see the verdicts and comparisons above)."
    md.append("Run conclusion: " + conclusion)
    # Each verdict names the run and the attempt of this report: a later attempt that does not run
    # the report again keeps this one, and its reader reads it as stale.
    with open(out_dir / "verdicts.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tverdict\trun_id\tattempt\n")
        for r in verdict_rows:
            f.write("\t".join(r + (env.get("GITHUB_RUN_ID", ""), env.get("GITHUB_RUN_ATTEMPT", ""))) + "\n")
    with open(out_dir / "tests.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n")
        for r in test_rows:
            f.write("\t".join(str(x) for x in r) + "\n")
    text = "\n".join(md) + "\n"
    (out_dir / "summary.md").write_text(text, encoding="utf-8")
    sys.stdout.write(text)
    return 0 if ok else 1 if fault else 2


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


# The report job's two downloads, each completed: the controls that call report() give it these.
DOWNLOADED = {"PC_RESULTS_DOWNLOAD": "success", "PC_BUILDS_DOWNLOAD": "success"}


def _zst(data):
    """A whole zstd frame holding `data` (under 256 bytes) as one raw block: the magic number, a
    single-segment frame header with a one-byte content size, the last block's header, the bytes.
    `zstd -t` reads it whole, and the same frame one byte short as a premature end."""
    assert len(data) < 256
    return b"\x28\xb5\x2f\xfd" + bytes([0x20, len(data)]) + (1 | len(data) << 3).to_bytes(3, "little") + data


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
        # The REACH reading of a Linux leg that selected a test needing a user namespace: such a
        # test returns early where the host refuses one, and nextest reports it passed, so passes
        # without that reading are no reading of it. The first two rows are the controls: a probe
        # that ran obash, and a leg that selected no such test, each leave the passes a PASS.
        passed = [("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "pass")]
        ns = set(NAMESPACE_TESTS)
        # The probe's descriptor route, with the reason it gives on that route (reading_fd's why_not).
        reached_route = "descriptor by execveat; no sealed copy: [Errno 38] Function not implemented"
        reached = {"platform": "ubuntu", "obash_sha256": "b" * 64,
                   "reach": f"reaches /p/target/debug/obash: sha256 {'b' * 64} (run by {reached_route}), 4 features: [\"trap\", \"kill\", \"job-control\", \"fifo\"]"}
        refused = {"platform": "ubuntu",
                   "reach": "UNKNOWN, the probe did not run: unshare: write failed /proc/self/uid_map: Operation not permitted"}

        def refusal(meta, selected, repeats=(1,)):
            """The refusal of one leg, as classify takes it: its reason and its own repeats' readings."""
            why, keys = reach_refusal(meta, selected)
            return dict(unread=why, unread_tests=[(i, key) for i in repeats for key in keys])

        rows.append(("a leg whose probe ran obash in the namespace passes", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                     classify(r, ig, reports(passed), 1, **refusal(reached, ns))))
        rows.append(("a leg that selected no test needing a namespace passes without the reading",
                     "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                     classify(r, ig, reports(passed), 1, **refusal(refused, r))))
        rows.append(("a leg whose user namespace the host refused is UNKNOWN, not PASS",
                     "UNKNOWN (3 test(s) of this leg need a user namespace",
                     classify(r, ig, reports(passed), 1, **refusal(refused, ns))))
        rows.append(("the UNKNOWN names the probe's own reading",
                     "UNKNOWN, the probe did not run: unshare: write failed /proc/self/uid_map: Operation not permitted)",
                     (classify(r, ig, reports(passed), 1, **refusal(refused, ns))[0].split("REACH ", 1)[1], None)))
        rows.append(("a leg whose build recorded no obash digest is UNKNOWN, and the report says so",
                     "UNKNOWN (1 test(s) of this leg need a user namespace (zsh_mod_watch_log_matches_zsh) and it was not read, so a test that returns early without one still reads as a pass: the build recorded no obash digest; REACH does not reach "
                     "/p/target/debug/obash: no expected digest",
                     (classify(r, ig, reports(passed), 1,
                               **refusal({"platform": "ubuntu",
                                          "reach": "does not reach /p/target/debug/obash: no expected digest: "
                                                   "this leg recorded no sha256 for the binary it built"},
                                         {("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh")}))[0], None)))
        rows.append(("  and a leg whose build did record one names it",
                     "UNKNOWN (1 test(s) of this leg need a user namespace (zsh_mod_watch_log_matches_zsh) and it was not read, so a test that returns early without one still reads as a pass: the build recorded sha256 " + "a" * 64 + "; REACH does not reach "
                     "/p/target/debug/obash: exit 126",
                     (classify(r, ig, reports(passed), 1,
                               **refusal({"platform": "ubuntu", "obash_sha256": "a" * 64,
                                          "reach": "does not reach /p/target/debug/obash: exit 126"},
                                         {("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh")}))[0], None)))
        # A success line stands only beside the digest the build recorded, and only when it names
        # that digest and a descriptor route (reach_doubt). The first row is the control.
        zmw_only = {("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh")}
        for label, meta_, want in (
                ("a success line naming the recorded sha256 and a descriptor route passes (the control)",
                 dict(reached), "PASS ("),
                ("a success line with no recorded sha256 beside it is UNKNOWN",
                 {k: v for k, v in reached.items() if k != "obash_sha256"}, "UNKNOWN (1 test(s)"),
                ("a success line beside an empty recorded sha256 is UNKNOWN", dict(reached, obash_sha256=""),
                 "UNKNOWN (1 test(s)"),
                ("a success line naming another sha256 than the recorded one is UNKNOWN",
                 dict(reached, obash_sha256="c" * 64), "UNKNOWN (1 test(s)"),
                ("a success line naming no sha256 is UNKNOWN",
                 dict(reached, reach='reaches /p/target/debug/obash: ["trap","kill","job-control","fifo"]'),
                 "UNKNOWN (1 test(s)"),
                ("a success line run by name is UNKNOWN",
                 dict(reached, reach=reached["reach"].replace(reached_route, "name")), "UNKNOWN (1 test(s)"),
                ("a success line by the sealed copy passes (the control)",
                 dict(reached, reach=reached["reach"].replace(reached_route, "sealed copy by execveat")), "PASS ("),
                ("a success line by the descriptor whose sealed copy ran by neither route, which it says, passes (the control)",
                 dict(reached, reach=reached["reach"].replace(reached_route, "descriptor by /proc; the sealed copy ran by neither "
                                                              "route: execveat: [Errno 38] refused; /proc/<pid>/fd: [Errno 13] refused")),
                 "PASS ("),
                ("a success line by the descriptor that gives no reason the sealed copy did not run is UNKNOWN",
                 dict(reached, reach=reached["reach"].replace(reached_route, "descriptor by execveat")), "UNKNOWN (1 test(s)"),
                ("a success line by the descriptor whose reason is none the probe gives is UNKNOWN",
                 dict(reached, reach=reached["reach"].replace(reached_route, "descriptor by /proc; because the file is absent")),
                 "UNKNOWN (1 test(s)"),
                ("  and one that gives the probe's words and no error after them",
                 dict(reached, reach=reached["reach"].replace(reached_route, "descriptor by /proc; no sealed copy: ")),
                 "UNKNOWN (1 test(s)"),
                ("a success line whose path holds the recorded sha256 and a descriptor route, run by name, is UNKNOWN",
                 dict(reached, reach=reached["reach"].replace("/obash: sha256", ": sha256 " + "b" * 64 + " (run by descriptor by "
                                                              "execveat), x/obash: sha256 " + "d" * 64 + " (run by name), y: sha256", 1)),
                 "UNKNOWN (1 test(s)"),
                ("a success line cut off after its route is UNKNOWN",
                 dict(reached, reach=reached["reach"].split("), ", 1)[0] + ")"), "UNKNOWN (1 test(s)"),
                ("a success line whose feature count contradicts its list is UNKNOWN",
                 dict(reached, reach=reached["reach"].replace("4 features", "5 features")), "UNKNOWN (1 test(s)"),
                ("a success line by the sealed copy that also says there was no sealed copy is UNKNOWN",
                 dict(reached, reach=reached["reach"].replace(reached_route, "sealed copy by execveat; no sealed copy: refused")),
                 "UNKNOWN (1 test(s)"),
                ("a success line whose list the probe would refuse is UNKNOWN",
                 dict(reached, reach=reached["reach"].split("), ", 1)[0] + "), 1 features: [17]"), "UNKNOWN (1 test(s)"),
                ("a success line with a 5,000-digit feature count is UNKNOWN, and the reader does not stop",
                 dict(reached, reach=reached["reach"].replace("4 features", "9" * 5000 + " features")), "UNKNOWN (1 test(s)")):
            try:
                got_ = classify(r, ig, reports(passed), 1, **refusal(meta_, zmw_only))
            except Exception as e:  # noqa: BLE001 - a reader that raises is a red row, never a stopped selftest
                got_ = (f"raised {type(e).__name__}: {e}"[:200], None)
            rows.append((label, want, got_))
        rows.append(("  the UNKNOWN names both digests",
                     "the build recorded sha256 " + "c" * 64 + "; the success line is no reading: it names sha256 "
                     + "b" * 64 + ", and the build recorded " + "c" * 64,
                     (reach_refusal(dict(reached, obash_sha256="c" * 64), zmw_only)[0].partition("pass: ")[2], None)))
        rows.append(("a probe that ran and did not reach obash is UNKNOWN too",
                     "UNKNOWN (1 test(s) of this leg need a user namespace (zsh_mod_watch_log_matches_zsh) and it was not "
                     "read, so a test that returns early without one still reads as a pass: the build recorded no obash "
                     "digest; REACH does not reach /p/target/debug/obash: exit 126",
                     classify(r, ig, reports(passed), 1,
                              **refusal({"platform": "ubuntu",
                                         "reach": "does not reach /p/target/debug/obash: exit 126: Permission denied"},
                                        {("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh")}))))
        rows.append(("a Linux leg that wrote no REACH line at all is UNKNOWN",
                     "UNKNOWN (3 test(s) of this leg need a user namespace",
                     classify(r, ig, reports(passed), 1, **refusal({"platform": "ubuntu"}, ns))))
        rows.append(("  and says there was no line", "the build recorded no obash digest; REACH no reach line in its meta.env)",
                     (classify(r, ig, reports(passed), 1,
                               **refusal({"platform": "ubuntu"}, ns))[0].split("so a test that returns early "
                                                                              "without one still reads as a pass: ", 1)[1], None)))
        rows.append(("a platform with no such namespace needs no REACH line", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                     classify(r, ig, reports(passed), 1, **refusal({"platform": "macos"}, ns))))
        rows.append(("a failure outranks the namespace the probe could not read", "FAIL (1 failed: pi-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("pi-shell", "a::x", "pass"), ("pi-shell", "a::y", "fail")]), 1,
                              **refusal(refused, ns))))
        # The refusal reads each test it covers, not only the group: a test that returns early
        # without the namespace reads UNKNOWN in its own row, so neither a head-only failure nor a
        # caught plant can be read from it (both comparisons need a PASS). A test of the same leg
        # that needs no namespace keeps the status the reports gave it.
        zmw = ("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh")
        both_sel = {zmw, ("pi-shell", "a::x")}
        both_rep = reports([(zmw[0], zmw[1], "pass"), ("pi-shell", "a::x", "pass")])
        refused_line, refused_tests = classify(both_sel, ig, both_rep, 1, **refusal(refused, both_sel))
        rows.append(("a test the refusal covers reads UNKNOWN, not the pass the reports gave it",
                     "UNKNOWN", (refused_tests[zmw]["verdict"], None)))
        rows.append(("  a test of the same leg that needs no namespace keeps its pass",
                     "PASS", (refused_tests[("pi-shell", "a::x")]["verdict"], None)))
        rows.append(("  the group line still names the probe's reading, not the count of UNKNOWN tests",
                     "UNKNOWN (1 test(s) of this leg need a user namespace (zsh_mod_watch_log_matches_zsh)",
                     (refused_line, None)))
        rows.append(("  and never the missing-from-a-report wording", "no",
                     ("yes" if "tests missing from a report" in refused_line else "no", None)))
        rows.append(("  so that test is neither a pass to compare against nor a failure that catches a plant",
                     "neither", ("neither" if refused_tests[zmw]["verdict"] not in ("PASS", "FAIL", "TIMEOUT", "FLAKY")
                                 else refused_tests[zmw]["verdict"], None)))
        reached_line, reached_tests = classify(both_sel, ig, both_rep, 1, **refusal(reached, both_sel))
        rows.append(("the same leg whose probe reached obash reads the pass, per test and as a group",
                     "PASS PASS", (f"{reached_tests[zmw]['verdict']} {reached_line.split(' (')[0]}", None)))
        # A failure or a timeout a covered reading reported is a fault that leg saw: only its pass
        # stands for nothing. The test reads FAIL (TIMEOUT), counted as one, and the group line
        # names the failure and the refusal together, so neither hides the other.
        fail_rep = reports([(zmw[0], zmw[1], "fail"), ("pi-shell", "a::x", "pass")])
        fail_line, fail_tests = classify(both_sel, ig, fail_rep, 1, **refusal(refused, both_sel))
        rows.append(("a failure reported by the covered reading itself is kept: FAIL, counted as a failure",
                     "FAIL 1 0", (f"{fail_tests[zmw]['verdict']} {fail_tests[zmw]['FAIL']} {fail_tests[zmw]['UNREAD']}", None)))
        rows.append(("  and the group is FAIL, naming the failure and the refusal",
                     "FAIL (1 failed: pi-shell::zsh_mod_watch zsh_mod_watch_log_matches_zsh) run=2 ignored=0 (and passes it covers "
                     "stand for nothing: 1 test(s) of this leg need a user namespace (zsh_mod_watch_log_matches_zsh)", (fail_line, None)))
        to_line, to_tests = classify(both_sel, ig, reports([(zmw[0], zmw[1], "timeout"), ("pi-shell", "a::x", "pass")]), 1,
                                     **refusal(refused, both_sel))
        rows.append(("a timeout reported by the covered reading itself is kept: TIMEOUT, counted as one",
                     "TIMEOUT 1 0", (f"{to_tests[zmw]['verdict']} {to_tests[zmw]['TIMEOUT']} {to_tests[zmw]['UNREAD']}", None)))
        rows.append(("  and the group is TIMEOUT, naming the timeout and the refusal",
                     "TIMEOUT (1 past the time bound: pi-shell::zsh_mod_watch zsh_mod_watch_log_matches_zsh) run=2 ignored=0 (and "
                     "passes it covers stand for nothing: 1 test(s)", (to_line, None)))
        # Two legs of one group, each with its own repeat: the first reached obash and saw the test
        # fail, the second was refused. Verdicts combine per leg, so the failure the first leg read
        # stands: UNKNOWN covers only the repeat that read nothing (run 52524952572's shape, with a
        # second leg added).
        mixed = {1: {zmw: "FAIL"}, 2: {zmw: "PASS"}}
        mixed_line, mixed_tests = classify({zmw}, ig, mixed, 2, unread=reach_refusal(refused, {zmw})[0],
                                           unread_tests=[(2, zmw)])
        rows.append(("a failure a leg that reached obash read stands, though another leg was refused",
                     "FAIL", (mixed_tests[zmw]["verdict"], None)))
        rows.append(("  and the group reads FAIL, not the refusal", "FAIL (1 failed:", (mixed_line, None)))
        rows.append(("  the counts show one failure read and one reading covered", "1 1",
                     (f"{mixed_tests[zmw]['FAIL']} {mixed_tests[zmw]['UNREAD']}", None)))
        both_refused = classify({zmw}, ig, mixed, 2, unread=reach_refusal(refused, {zmw})[0],
                                unread_tests=[(1, zmw), (2, zmw)])
        rows.append(("  with both legs refused, the failure one of them reported still stands",
                     "FAIL", (both_refused[1][zmw]["verdict"], None)))
        rows.append(("  with both legs refused and both passing there is nothing to read (the control)", "UNKNOWN",
                     (classify({zmw}, ig, {1: {zmw: "PASS"}, 2: {zmw: "PASS"}}, 2, unread=reach_refusal(refused, {zmw})[0],
                               unread_tests=[(1, zmw), (2, zmw)])[1][zmw]["verdict"], None)))
        reached_pair = classify({zmw}, ig, mixed, 2, unread="", unread_tests=[])
        rows.append(("  with neither refused the same reports read FAIL (the control)",
                     "FAIL", (reached_pair[1][zmw]["verdict"], None)))
        rows.append(("a failure of a test the refusal does not cover still reads FAIL",
                     "FAIL", (classify(both_sel, ig,
                                       reports([(zmw[0], zmw[1], "pass"), ("pi-shell", "a::x", "fail")]), 1,
                                       **refusal(refused, both_sel))[0], None)))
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


def attempts_selftest():
    """The re-run control: a leg that failed early in attempt 1 and ran again in attempt 2 reads
    attempt 2; a leg whose job last ran in attempt 3 and left nothing reads UNKNOWN, though an
    older attempt's folder exists; a first attempt reads attempt 1 only."""
    head, base, plant, planted = "1" * 40, "2" * 40, "3" * 40, "4" * 40
    two = [("pi-shell", "a::x"), ("pi-shell", "a::y")]
    listing = json.dumps({"rust-suites": {"pi-shell": {"testcases": {
        n: {"ignored": False, "filter-match": {"status": "matches"}} for _, n in two}}}})
    rows = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)

        def leg(tree, attempt, kinds=None, note=None):
            d = root / "results" / f"pc-results-macos-{tree}-user-1-a{attempt}"
            d.mkdir(parents=True)
            meta = f"platform=macos\ntree={tree}\nwho=user\nleg=1\nrun_id=7\nattempt={attempt}\noffset=0\ncount=1\nimage=macos15/1\n"
            if note:
                (d / "meta.env").write_text(meta + f"note={note}\n", encoding="utf-8")
                return
            (d / "meta.env").write_text(meta + "list_exit=0\nrun_exit=0\n", encoding="utf-8")
            (d / "list.json").write_text(listing, encoding="utf-8")
            (d / "junit.xml").write_bytes(_junit([[("pi-shell", n, k) for (_, n), k in zip(two, kinds)]]))

        def build(tree, attempt, code, sha):
            d = root / "builds" / f"pc-build-macos-{tree}-a{attempt}"
            d.mkdir(parents=True)
            (d / "build.env").write_text(f"exit={code}\nsha={sha}\nplant_tree={planted}\nimage=macos15/1\n", encoding="utf-8")

        leg("head", 1, ["pass", "pass"])
        leg("plant", 1, note="no archive of plant: its build failed or did not run")
        leg("plant", 2, ["pass", "fail"])
        leg("base", 1, ["pass", "pass"])
        build("head", 1, 1, head)
        build("head", 2, 0, head)
        build("base", 1, 0, base)
        att = root / "attempts"
        att.mkdir()
        (att / "starts.tsv").write_text("1\t2026-01-01T10:00:00Z\n2\t2026-01-01T11:00:00Z\n3\t2026-01-01T12:00:00Z\n",
                                        encoding="utf-8")
        (att / "jobs.tsv").write_text("plan\t2026-01-01T10:00:02Z\nmacos / build head\t2026-01-01T11:00:00Z\n"
                                      "macos / build base\t2026-01-01T10:01:00Z\nmacos / test head user 1\t2026-01-01T10:10:00Z\n"
                                      "macos / test plant user 1\t2026-01-01T11:20:00Z\nmacos / test base user 1\t\n",
                                      encoding="utf-8")
        got, _ = job_attempts(att, 3)
        rows.append(("each job's attempt from its start time", "build head 2, build base 1, plant 2, base 3",
                     f"build head {got['macos / build head']}, build base {got['macos / build base']}, "
                     f"plant {got['macos / test plant user 1']}, base {got['macos / test base user 1']}"))
        got, why = job_attempts(att, 4)
        rows.append(("a job list without every attempt's start cannot tell", "None: the run's job list is incomplete",
                     f"{got}: {why}"))

        def run_report(attempt, attempts_dir, extra=None):
            legs = [{"platform": "macos", "runner": "macos-15", "tree": t, "build": "base" if t == "base" else "head",
                     "who": "user", "leg": 1, "offset": 0, "count": 1} for t in ("head", "plant", "base")]
            env = {"PC_REPEAT": "1", "PC_LEGS": "1", "PC_LEGS_JSON": json.dumps(legs),
                   "PC_BUILDS_JSON": json.dumps([{"platform": "macos", "runner": "macos-15", "tree": t} for t in ("head", "base")]),
                   "PC_HEAD": head, "PC_BASE": base, "PC_PLANT": plant, "PC_PLANT_TREE": planted, "PC_CRATES": "pi-shell",
                   "PC_FILTER": "all()", "PC_RETRIES": "0", "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false",
                   "PC_FLAKY_PASSES": "false", "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": str(attempt),
                   "PC_ATTEMPTS_DIR": str(attempts_dir), **DOWNLOADED, **(extra or {})}
            saved = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            out = root / f"report-{attempt}-{Path(attempts_dir).name}"
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    report(root / "results", root / "builds", out)
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            lines = (out / "verdicts.tsv").read_text(encoding="utf-8").splitlines()[1:]
            return {r.split("\t")[1]: r.split("\t")[3] for r in lines}, (out / "summary.md").read_text(encoding="utf-8")

        v, md = run_report(3, att)
        rows.append(("re-run: the plant leg reads attempt 2, not attempt 1's early failure",
                     "FAIL (1 failed: pi-shell a::y)", v["plant"]))
        rows.append(("re-run: the head leg reads attempt 1, its last run", "PASS (2 passed", v["head"]))
        rows.append(("re-run: a leg that ran again and left nothing is UNKNOWN, named, not its older result",
                     "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? "
                     "(leg 1: no results from attempt 3", v["base"]))
        rows.append(("re-run: the head build reads attempt 2's record, not attempt 1's failure", "| macos | head | built |",
                     next((l for l in md.splitlines() if l.startswith("| macos | head |")), "no row")))
        rows.append(("re-run: the report names the attempt each job read", "| macos / test plant user 1 | 2 | found |",
                     next((l for l in md.splitlines() if l.startswith("| macos / test plant user 1 |")), "no row")))
        v, md = run_report(3, root / "no-such-dir")
        rows.append(("re-run without the job list: the newest artifact, and the report says it could not tell",
                     "| macos / test base user 1 | 1 | found; the attempt it last ran in is UNKNOWN",
                     next((l for l in md.splitlines() if l.startswith("| macos / test base user 1 |")), "no row")))
        rows.append(("re-run without the job list: that newest artifact's pass is not counted",
                     "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? "
                     "(leg 1: not counted: the attempt it last ran in is UNKNOWN", v["head"]))
        # Clippy reads the head build of the attempt that job last ran in (2), never attempt 1's
        # record: attempt 2 left none, so macOS reads UNKNOWN (a review's probe read attempt 1's PASS).
        clippy_dir = root / "builds" / "pc-build-macos-head-a1" / "clippy"
        clippy_dir.mkdir()
        (clippy_dir / "record.json").write_text(json.dumps({"platform": "macos", "sha": head, "attempt": "1", "known": "absent"}),
                                                encoding="utf-8")
        clippy_env = {"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "macos"}
        v, md = run_report(3, att, clippy_env)
        rows.append(("re-run: clippy reads the head build's attempt 2, which left no record, not attempt 1's",
                     "- macos: **UNKNOWN** (no clippy record from attempt 2: the head build job did not run its clippy step, or the "
                     "scan refused its logs); read from pc-build-macos-head-a2",
                     next((l for l in md.splitlines() if l.startswith("- macos: ")), "no line")))
        v, md = run_report(3, root / "no-such-dir", clippy_env)
        rows.append(("re-run without the job list: clippy says it could not tell the attempt",
                     "- macos: **UNKNOWN** (the attempt it last ran in is UNKNOWN (the run's job list was not read",
                     next((l for l in md.splitlines() if l.startswith("- macos: ")), "no line")))
        (clippy_dir / "record.json").unlink()
        clippy_dir.rmdir()
        v, md = run_report(1, root / "no-such-dir")
        rows.append(("first attempt: attempt 1 only, no attempts section",
                     "no attempts section; UNKNOWN (no test list: no archive, the list failed, or the leg did not run) "
                     "run=? ignored=? (leg 1: no archive of plant",
                     ("attempts section; " if "## Attempts" in md else "no attempts section; ") + v["plant"]))
        # A leg cancelled in its Host step uploads host.env alone (run 52300848858, attempt 4).
        stub = root / "results" / "pc-results-macos-base-user-1-a3"
        stub.mkdir(parents=True)
        (stub / "host.env").write_text("uname=Darwin\n", encoding="utf-8")
        v, md = run_report(3, att)
        rows.append(("re-run: a leg cancelled before its tests (host.env alone) has no results, not another leg's",
                     "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? "
                     "(leg 1: no results from attempt 3", v["base"]))
        (stub / "meta.env").write_text("platform=macos\ntree=base\nwho=user\nleg=2\nlist_exit=0\n", encoding="utf-8")
        v, md = run_report(3, att)
        rows.append(("re-run: a meta.env that names another leg is still refused",
                     "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? "
                     "(leg 1: its meta.env names another leg", v["base"]))
    bad = 0
    for name, want, got in rows:
        if got.startswith(want):
            print(f"OK       {name}: {got[:160]}")
        else:
            print(f"MISMATCH {name}: want {want!r}, got {got!r}")
            bad = 1
    return bad


def identity_selftest():
    """Each test leg is counted only for the attempt its job last ran in, by its own meta.env, and
    the report's exit tells a fault (1) from an UNKNOWN (2). Attempt 2 of run 7, one Windows head
    leg of one repeat: its job missing from the job list, a pass from attempt 1 is not counted (a
    review's replay read it PASS and exit 0); the job known in attempt 2 with only attempt 1's
    folder, a failure of attempt 2, a pass of attempt 2, and a job that last ran in attempt 1 are
    the controls. A folder of attempt 2 whose meta.env names attempt 1, another run, or none, is
    not counted either."""
    head = "1" * 40
    listing = json.dumps({"rust-suites": {"pi-shell": {"testcases": {
        "a::x": {"ignored": False, "filter-match": {"status": "matches"}}}}}})
    rows = []

    def replay(test_job, folders, build_exit=0):
        """test_job: the test job's start time in jobs.tsv (None: no row). folders: {attempt:
        (kind, meta.env's identity lines)}. Returns (the leg's verdict, the report's exit)."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for attempt, (kind, ident) in folders.items():
                d = root / "results" / f"pc-results-windows-head-user-1-a{attempt}"
                d.mkdir(parents=True)
                (d / "meta.env").write_text(f"platform=windows\ntree=head\nwho=user\nleg=1\n{ident}offset=0\ncount=1\n"
                                            "list_exit=0\nrun_exit=0\nimage=win25/1\n", encoding="utf-8")
                (d / "list.json").write_text(listing, encoding="utf-8")
                (d / "junit.xml").write_bytes(_junit([[("pi-shell", "a::x", kind)]]))
            b = root / "builds" / "pc-build-windows-head-a2"
            b.mkdir(parents=True)
            (b / "build.env").write_text(f"exit={build_exit}\nsha={head}\nimage=win25/1\n", encoding="utf-8")
            att = root / "attempts"
            att.mkdir()
            (att / "starts.tsv").write_text("1\t2026-01-01T10:00:00Z\n2\t2026-01-01T11:00:00Z\n", encoding="utf-8")
            (att / "jobs.tsv").write_text("windows / build head\t2026-01-01T11:00:05Z\n"
                                          + (f"windows / test head user 1\t{test_job}\n" if test_job is not None else ""),
                                          encoding="utf-8")
            legs = [{"platform": "windows", "runner": "windows-2025", "tree": "head", "build": "head", "who": "user",
                     "leg": 1, "offset": 0, "count": 1}]
            env = {"PC_REPEAT": "1", "PC_LEGS": "1", "PC_LEGS_JSON": json.dumps(legs),
                   "PC_BUILDS_JSON": json.dumps([{"platform": "windows", "runner": "windows-2025", "tree": "head"}]),
                   "PC_HEAD": head, "PC_CRATES": "pi-shell", "PC_FILTER": "all()", "PC_RETRIES": "0",
                   "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false",
                   "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "2", "PC_ATTEMPTS_DIR": str(att), **DOWNLOADED}
            saved = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    rc = report(root / "results", root / "builds", root / "report")
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            row = (root / "report" / "verdicts.tsv").read_text(encoding="utf-8").splitlines()[1].split("\t")
            return f"{row[3]} [exit {rc}; names run {row[4]} attempt {row[5]}]"

    a1, a2 = "run_id=7\nattempt=1\n", "run_id=7\nattempt=2\n"
    rows.append(("the test job missing from the job list, a pass from attempt 1: not counted",
                 "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? (leg 1: not counted: "
                 "the attempt it last ran in is UNKNOWN (the run's job list has no job named 'windows / test head user 1')",
                 replay(None, {1: ("pass", a1)})))
    rows.append(("  its exit is 2 (UNKNOWN), and the verdict names this report's run and attempt", "[exit 2; names run 7 attempt 2]",
                 replay(None, {1: ("pass", a1)}).rsplit(") ", 1)[-1]))
    rows.append(("  control: the test job known in attempt 2, attempt 1's folder alone: UNKNOWN",
                 "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? (leg 1: no results "
                 "from attempt 2", replay("2026-01-01T11:00:09Z", {1: ("pass", a1)})))
    rows.append(("  control: a failure of attempt 2: FAIL, exit 1", "FAIL (1 failed: pi-shell a::x) run=1 ignored=0 [exit 1;",
                 replay("2026-01-01T11:00:09Z", {1: ("pass", a1), 2: ("fail", a2)})))
    rows.append(("  control: a pass of attempt 2: PASS, exit 0", "PASS (1 passed in 1 of 1 repeats) run=1 ignored=0 [exit 0;",
                 replay("2026-01-01T11:00:09Z", {2: ("pass", a2)})))
    rows.append(("  control: a job that last ran in attempt 1 (not run again): its pass counts, exit 0",
                 "PASS (1 passed in 1 of 1 repeats) run=1 ignored=0 [exit 0;", replay("2026-01-01T10:00:09Z", {1: ("pass", a1)})))
    rows.append(("attempt 2's folder whose meta.env names attempt 1: not counted",
                 "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? (leg 1: stale: its "
                 "results name run 7 attempt 1, not attempt 2 (run 7)", replay("2026-01-01T11:00:09Z", {2: ("pass", a1)})))
    rows.append(("attempt 2's folder whose meta.env names another run: not counted",
                 "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? (leg 1: stale: its "
                 "results name run 6 attempt 2", replay("2026-01-01T11:00:09Z", {2: ("pass", "run_id=6\nattempt=2\n")})))
    rows.append(("attempt 2's folder whose meta.env names no run or attempt: not counted",
                 "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? (leg 1: stale: its "
                 "results name no run or attempt", replay("2026-01-01T11:00:09Z", {2: ("pass", "")})))
    rows.append(("a build that failed beside a leg not counted: exit 1, a fault outranks an UNKNOWN", "[exit 1;",
                 replay(None, {1: ("pass", a1)}, build_exit=101).rsplit(") ", 1)[-1]))
    bad = 0
    for name, want, got in rows:
        ok = got.startswith(want)
        print(f"{'OK      ' if ok else 'MISMATCH'} identity: {name}: {got[:220]}")
        bad |= not ok
    return int(bad)


def download_selftest():
    """The report job's downloads. A download whose step failed or hit its time bound may leave a
    file cut short that still reads as whole, so the report reads no file of it, and the run reads
    UNKNOWN (exit 2), never PASS or FAILED. One ubuntu head leg of one repeat. The same files after
    a completed download are the controls, as a review replayed them: they read PASS, a build.env
    cut before exit= reads FAILED (exit ?) and exit 1, and a meta.env that lost its last line,
    cancelled=deadline, reads PASS where the whole one reads UNKNOWN."""
    head = "1" * 40
    listing = json.dumps({"rust-suites": {"pi-shell": {"testcases": {
        "a::x": {"ignored": False, "filter-match": {"status": "matches"}}}}}})
    meta = ("platform=ubuntu\ntree=head\nwho=user\nleg=1\nrun_id=7\nattempt=1\noffset=0\ncount=1\nimage=ubuntu24/1\n"
            "list_exit=0\nrun_exit=0\n")
    cut = meta + "cancelled=deadline\n"
    record = f"sha={head}\nimage=ubuntu24/1\nexit=0\nseconds=60\n"
    short_record = record.split("exit=")[0]

    def replay(results, builds, meta_text=meta, record_text=record):
        """(the leg's verdict, the build's row, the conclusion, the exit) of one report. results,
        builds: the two downloads' step outcomes (None: not given)."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            d = root / "results" / "pc-results-ubuntu-head-user-1-a1"
            d.mkdir(parents=True)
            (d / "meta.env").write_text(meta_text, encoding="utf-8")
            (d / "list.json").write_text(listing, encoding="utf-8")
            (d / "junit.xml").write_bytes(_junit([[("pi-shell", "a::x", "pass")]]))
            b = root / "builds" / "pc-build-ubuntu-head-a1"
            b.mkdir(parents=True)
            (b / "build.env").write_text(record_text, encoding="utf-8")
            legs = [{"platform": "ubuntu", "runner": "ubuntu-24.04", "tree": "head", "build": "head", "who": "user",
                     "leg": 1, "offset": 0, "count": 1}]
            env = {"PC_REPEAT": "1", "PC_LEGS": "1", "PC_LEGS_JSON": json.dumps(legs),
                   "PC_BUILDS_JSON": json.dumps([{"platform": "ubuntu", "runner": "ubuntu-24.04", "tree": "head"}]),
                   "PC_HEAD": head, "PC_CRATES": "pi-shell", "PC_FILTER": "all()", "PC_RETRIES": "0",
                   "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false",
                   "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "1",
                   "PC_RESULTS_DOWNLOAD": results, "PC_BUILDS_DOWNLOAD": builds}
            saved = {k: os.environ.get(k) for k in env}
            for k, v in env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    rc = report(root / "results", root / "builds", root / "report")
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            md = (root / "report" / "summary.md").read_text(encoding="utf-8").splitlines()
            verdict = (root / "report" / "verdicts.tsv").read_text(encoding="utf-8").splitlines()[1].split("\t")[3]
            built = md[md.index("## Builds") + 4] if "## Builds" in md else "no Builds section"
            said = next((ln for ln in md if ln.startswith("Run conclusion: ")), "no conclusion")
            return verdict, built, said, rc

    def leg(*a, **kw):
        v, _, _, rc = replay(*a, **kw)
        return f"{v} [exit {rc}]"

    def build(*a, **kw):
        _, row, _, rc = replay(*a, **kw)
        return f"exit {rc}; {row}"

    def word(*a, **kw):
        v, _, _, rc = replay(*a, **kw)
        return f"{v.split(' ')[0]} [exit {rc}]"

    unread = ("UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? (leg 1: not "
              "read: the download of the leg results (pc-results-*) did not complete (its tries: failure)) [exit 2]")
    rows = [
        ("  control: both downloads completed: PASS, exit 0", "PASS (1 passed in 1 of 1 repeats) run=1 ignored=0 [exit 0]",
         lambda: leg("success", "success")),
        ("the leg results' download failed: the leg is not read, UNKNOWN, exit 2", unread, lambda: leg("failure", "success")),
        ("  the conclusion says a download did not complete", "Run conclusion: UNKNOWN: a download of this job did not complete",
         lambda: replay("failure", "success")[2]),
        ("the build records' download failed: the build is not read, exit 2",
         "exit 2; | ubuntu | head | UNKNOWN (not read: the download of the build records (pc-build-*) did not complete "
         "(its tries: failure)) |", lambda: build("success", "failure")),
        ("  control: a build.env cut before exit=, its download completed: FAILED (exit ?), exit 1",
         "exit 1; | ubuntu | head | FAILED (exit ?)", lambda: build("success", "success", record_text=short_record)),
        ("a build.env cut before exit=, its download failed: no FAILED, exit 2", "exit 2; | ubuntu | head | UNKNOWN (not read:",
         lambda: build("success", "failure", record_text=short_record)),
        ("  control: a leg its deadline cut, its download completed: UNKNOWN, exit 2", "UNKNOWN [exit 2]",
         lambda: word("success", "success", meta_text=cut)),
        ("  control: that meta.env without its last line, cancelled=deadline, its download completed: PASS, exit 0",
         "PASS (1 passed in 1 of 1 repeats) run=1 ignored=0 [exit 0]", lambda: leg("success", "success", meta_text=meta)),
        ("that meta.env without its last line, its download failed: UNKNOWN, exit 2", unread,
         lambda: leg("failure", "success", meta_text=meta)),
        ("a download whose step was cancelled: UNKNOWN, exit 2", unread.replace("tries: failure", "tries: cancelled"),
         lambda: leg("cancelled", "success")),
        ("no outcome given for either download: UNKNOWN, exit 2", unread.replace("tries: failure", "tries: no outcome given"),
         lambda: leg(None, None)),
    ]
    bad = 0
    for name, want, fn in rows:
        try:
            got = fn()
        except Exception as err:  # noqa: BLE001 - a reader that raises is a red row, never a stopped selftest
            got = f"raised {type(err).__name__}: {err}"[:300]
        ok = got.startswith(want)
        print(f"{'OK      ' if ok else 'MISMATCH'} download: {name}: {got[:260]}")
        bad |= not ok
    return int(bad)


def refusal_selftest():
    """A leg whose user namespace the host refused says nothing about the tests that need one, so
    the whole report must read them UNKNOWN: the Tests table, tests.tsv, the head-versus-base
    delta and the plant comparison. Each case runs twice, the second time with a probe that
    reached obash, which is the control that shows the reading can go the other way (run
    52524952572 is the live case: `ubuntu head user` UNKNOWN with three rows reading PASS 1/1)."""
    head, base, plant, planted = "1" * 40, "2" * 40, "3" * 40, "4" * 40
    binary, name = sorted(NAMESPACE_TESTS)[0]
    reached = (f"reaches /p/target/debug/obash: sha256 {'b' * 64} (run by descriptor by execveat; no sealed copy: [Errno 38] "
               "Function not implemented), 4 features: [\"trap\", \"kill\", \"job-control\", \"fifo\"]")
    refused = "UNKNOWN, the probe did not run: unshare: write failed /proc/self/uid_map: Operation not permitted"
    listing = json.dumps({"rust-suites": {binary: {"testcases": {
        name: {"ignored": False, "filter-match": {"status": "matches"}}}}}})
    rows = []

    def run(trees):
        """trees: {tree: (its REACH line, the status its report gives the test)} -> summary, tests.tsv."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for tree, (reach, status) in trees.items():
                d = root / "results" / f"pc-results-ubuntu-{tree}-user-1-a1"
                d.mkdir(parents=True)
                (d / "meta.env").write_text(f"platform=ubuntu\ntree={tree}\nwho=user\nleg=1\nrun_id=7\nattempt=1\noffset=0\ncount=1\n"
                                            f"list_exit=0\nrun_exit=0\nimage=ubuntu24/1\nobash_sha256={'b' * 64}\nreach={reach}\n", encoding="utf-8")
                (d / "list.json").write_text(listing, encoding="utf-8")
                (d / "junit.xml").write_bytes(_junit([[(binary, name, status)]]))
                if tree != "plant":
                    b = root / "builds" / f"pc-build-ubuntu-{tree}-a1"
                    b.mkdir(parents=True)
                    (b / "build.env").write_text(f"exit=0\nsha={head if tree == 'head' else base}\n"
                                                 f"plant_tree={planted}\nimage=ubuntu24/1\n", encoding="utf-8")
            legs = [{"platform": "ubuntu", "runner": "ubuntu-24", "tree": t, "build": "base" if t == "base" else "head",
                     "who": "user", "leg": 1, "offset": 0, "count": 1} for t in trees]
            env = {"PC_REPEAT": "1", "PC_LEGS": "1", "PC_LEGS_JSON": json.dumps(legs),
                   "PC_BUILDS_JSON": json.dumps([{"platform": "ubuntu", "runner": "ubuntu-24", "tree": t}
                                                 for t in trees if t != "plant"]),
                   "PC_HEAD": head, "PC_CRATES": "pi-shell", "PC_FILTER": "all()", "PC_RETRIES": "0",
                   "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false",
                   "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "1", **DOWNLOADED}
            if "base" in trees:
                env["PC_BASE"] = base
            if "plant" in trees:
                env.update(PC_PLANT=plant, PC_PLANT_TREE=planted)
            saved = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            out = root / "report"
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    report(root / "results", root / "builds", out)
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            return (out / "summary.md").read_text(encoding="utf-8"), (out / "tests.tsv").read_text(encoding="utf-8")

    def line(text, needle):
        return next((s.strip() for s in text.splitlines() if needle in s), f"no line holding {needle!r}")

    md, tsv = run({"head": (refused, "pass")})
    rows.append(("a refused leg's test reads UNKNOWN in tests.tsv, not the pass its report gave",
                 f"ubuntu\thead\tuser\t{binary}\t{name}\tUNKNOWN", line(tsv, name)))
    md, tsv = run({"head": (reached, "pass")})
    rows.append(("  the same leg whose probe reached obash reads PASS (the control)",
                 f"ubuntu\thead\tuser\t{binary}\t{name}\tPASS", line(tsv, name)))
    md, _ = run({"head": (reached, "fail"), "base": (refused, "pass")})
    rows.append(("a head failure is no head-only failure when the base leg was refused",
                 "- ubuntu user, head-only failures (fail at head, pass at base): 0", line(md, "head-only failures")))
    md, _ = run({"head": (reached, "fail"), "base": (reached, "pass")})
    rows.append(("  the same against a base leg that reached obash counts it (the control)",
                 "- ubuntu user, head-only failures (fail at head, pass at base): 1", line(md, "head-only failures")))
    md, _ = run({"head": (refused, "pass"), "plant": (reached, "fail")})
    rows.append(("a plant is not caught by a test whose head pass came from a refused leg",
                 "- ubuntu user: PLANT NOT CAUGHT", line(md, "PLANT ")))
    md, _ = run({"head": (reached, "pass"), "plant": (reached, "fail")})
    rows.append(("  the same where head really passed catches it (the control)",
                 "- ubuntu user: PLANT CAUGHT by 1 test(s)", line(md, "PLANT ")))

    def run_legs(legs_spec):
        """One tree, one leg per (reach, status): each leg runs its own repeat of the same test."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            legs = []
            for i, (reach, status) in enumerate(legs_spec, 1):
                d = root / "results" / f"pc-results-ubuntu-head-user-{i}-a1"
                d.mkdir(parents=True)
                (d / "meta.env").write_text(f"platform=ubuntu\ntree=head\nwho=user\nleg={i}\nrun_id=7\nattempt=1\noffset={i - 1}\ncount=1\n"
                                            f"list_exit=0\nrun_exit=0\nimage=ubuntu24/1\nobash_sha256={'b' * 64}\nreach={reach}\n", encoding="utf-8")
                (d / "list.json").write_text(listing, encoding="utf-8")
                (d / "junit.xml").write_bytes(_junit([[(binary, name, status)]]))
                legs.append({"platform": "ubuntu", "runner": "ubuntu-24", "tree": "head", "build": "head",
                             "who": "user", "leg": i, "offset": i - 1, "count": 1})
            b = root / "builds" / "pc-build-ubuntu-head-a1"
            b.mkdir(parents=True)
            (b / "build.env").write_text(f"exit=0\nsha={head}\nplant_tree={planted}\nimage=ubuntu24/1\n", encoding="utf-8")
            env = {"PC_REPEAT": str(len(legs_spec)), "PC_LEGS": str(len(legs_spec)), "PC_LEGS_JSON": json.dumps(legs),
                   "PC_BUILDS_JSON": json.dumps([{"platform": "ubuntu", "runner": "ubuntu-24", "tree": "head"}]),
                   "PC_HEAD": head, "PC_CRATES": "pi-shell", "PC_FILTER": "all()", "PC_RETRIES": "0",
                   "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false",
                   "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "1", **DOWNLOADED}
            saved = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            out = root / "report"
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    report(root / "results", root / "builds", out)
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            return (out / "summary.md").read_text(encoding="utf-8"), (out / "tests.tsv").read_text(encoding="utf-8")

    # Verdicts combine per leg: a failure a leg that reached obash read is still a failure when
    # another leg of the same group was refused. UNKNOWN is for a leg with nothing to read.
    md, tsv = run_legs([(reached, "fail"), (refused, "pass")])
    rows.append(("a failure read by a leg that reached obash stands, though the other leg was refused",
                 f"ubuntu\thead\tuser\t{binary}\t{name}\tFAIL", line(tsv, name)))
    rows.append(("  and the group line reads FAIL, not the refusal",
                 "| ubuntu | head | user | FAIL (1 failed:", line(md, "| ubuntu | head | user |")))
    md, tsv = run_legs([(refused, "fail"), (refused, "pass")])
    rows.append(("  with both legs refused, the failure one of them reported still stands",
                 f"ubuntu\thead\tuser\t{binary}\t{name}\tFAIL", line(tsv, name)))
    md, tsv = run_legs([(refused, "pass"), (refused, "pass")])
    rows.append(("  with both legs refused and both passing there is nothing to read (the control)",
                 f"ubuntu\thead\tuser\t{binary}\t{name}\tUNKNOWN", line(tsv, name)))
    md, tsv = run_legs([(reached, "fail"), (reached, "pass")])
    rows.append(("  with neither refused the same reports read FAIL (the control)",
                 f"ubuntu\thead\tuser\t{binary}\t{name}\tFAIL", line(tsv, name)))
    bad = 0
    for name_, want, got in rows:
        if got.startswith(want):
            print(f"OK       {name_}: {got[:160]}")
        else:
            print(f"MISMATCH {name_}: want {want!r}, got {got!r}")
            bad = 1
    return bad


def record_selftest():
    """The REACH records a review replayed through the whole report (one ubuntu head leg as the
    user: the three tests that need a user namespace and one that does not, JUnit and meta.env as
    leg.sh writes them). The complete sealed and descriptor records and a refusal with every test
    passing are the controls. A descriptor record with no reason or with a reason the probe never
    gives, and a meta.env with two reach= lines, read UNKNOWN by name; a failure or a timeout under
    a refusal reads FAIL (TIMEOUT) beside the refusal, and the run exits 1, not 2."""
    head, digest = "a" * 40, "b" * 64
    ns = sorted(NAMESPACE_TESTS)
    plain = ("pi-shell::ordinary", "plain_control")
    listing = {}
    for suite, test in ns + [plain]:
        listing.setdefault(suite, {"testcases": {}})["testcases"][test] = {"ignored": False, "filter-match": {"status": "matches"}}

    def record(route):
        return (f"reaches /p/target/debug/obash: sha256 {digest} (run by {route}), 4 features: "
                '["trap", "kill", "job-control", "jobs"]')

    refusal = "does not reach /p/target/debug/obash: permission denied"
    rows = []

    def replay(reach_lines, status=("pass", "pass", "pass")):
        """The leg's verdict's first word, each namespace test's and the plain test's verdict, the
        report's exit, and the verdict line."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            leg = root / "results" / "pc-results-ubuntu-head-user-1-a1"
            leg.mkdir(parents=True)
            build = root / "builds" / "pc-build-ubuntu-head-a1"
            build.mkdir(parents=True)
            (build / "build.env").write_text(f"exit=0\nsha={head}\nobash_sha256={digest}\n", encoding="utf-8")
            (leg / "list.json").write_text(json.dumps({"rust-suites": listing}), encoding="utf-8")
            (leg / "meta.env").write_text("platform=ubuntu\ntree=head\nwho=user\nleg=1\nrun_id=7\nattempt=1\n"
                                          f"obash_sha256={digest}\nlist_exit=0\n"
                                          + "".join(f"reach={r}\n" for r in reach_lines), encoding="utf-8")
            (leg / "junit.xml").write_bytes(_junit([[(*t, s) for t, s in zip(ns + [plain], (*status, "pass"))]]))
            env = {"PC_REPEAT": "1", "PC_LEGS": "1",
                   "PC_LEGS_JSON": json.dumps([{"platform": "ubuntu", "runner": "ubuntu-latest", "tree": "head", "build": "head",
                                                "who": "user", "leg": 1, "offset": 0, "count": 1}]),
                   "PC_BUILDS_JSON": json.dumps([{"platform": "ubuntu", "runner": "ubuntu-latest", "tree": "head"}]),
                   "PC_HEAD": head, "PC_CRATES": "pi-shell", "PC_FILTER": "all()", "PC_RETRIES": "0",
                   "PC_TIMEOUT_MINUTES": "5", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false",
                   "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "1", **DOWNLOADED}
            saved = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    rc = report(root / "results", root / "builds", root / "report")
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            v_line = (root / "report" / "verdicts.tsv").read_text(encoding="utf-8").splitlines()[1].split("\t")[3]
            by = {(r[3], r[4]): r[5] for r in (ln.split("\t") for ln in
                                               (root / "report" / "tests.tsv").read_text(encoding="utf-8").splitlines()[1:])}
            return " ".join([v_line.split()[0], *(by.get(t, "none") for t in ns + [plain]), f"[exit {rc}]"]), v_line

    for label, reach_lines, status, want, says in (
            ("a whole sealed-copy record passes (the control)", [record("sealed copy by execveat")], None,
             "PASS PASS PASS PASS PASS [exit 0]", ""),
            ("a whole descriptor record with the probe's reason passes (the control)",
             [record("descriptor by /proc; no sealed copy: [Errno 38] fixture")], None, "PASS PASS PASS PASS PASS [exit 0]", ""),
            ("a refusal with every test passing is UNKNOWN (the control)", [refusal], None,
             "UNKNOWN UNKNOWN UNKNOWN UNKNOWN PASS [exit 2]", "REACH does not reach"),
            ("a descriptor record that gives no reason the sealed copy did not run is UNKNOWN",
             [record("descriptor by execveat")], None, "UNKNOWN UNKNOWN UNKNOWN UNKNOWN PASS [exit 2]",
             "gives no reason the sealed copy did not run"),
            ("a descriptor record whose reason is none the probe gives is UNKNOWN",
             [record("descriptor by /proc; because the file is absent")], None, "UNKNOWN UNKNOWN UNKNOWN UNKNOWN PASS [exit 2]",
             "is none the probe gives"),
            ("a meta.env with two reach= lines, a refusal and then a success, is UNKNOWN",
             [refusal, record("sealed copy by execveat")], None, "UNKNOWN UNKNOWN UNKNOWN UNKNOWN PASS [exit 2]",
             "gives reach= more than once"),
            ("a failure under a refusal reads FAIL beside the refusal, and the run exits 1", [refusal],
             ("fail", "pass", "pass"), "FAIL FAIL UNKNOWN UNKNOWN PASS [exit 1]", "REACH does not reach"),
            ("a timeout under a refusal reads TIMEOUT beside the refusal, and the run exits 1", [refusal],
             ("timeout", "pass", "pass"), "TIMEOUT TIMEOUT UNKNOWN UNKNOWN PASS [exit 1]", "REACH does not reach")):
        try:
            got, v_line = replay(reach_lines, status or ("pass", "pass", "pass"))
            got = f"{got} {'names it' if says in v_line else 'does not name ' + repr(says) + ': ' + v_line[:300]}"
        except Exception as e:  # noqa: BLE001 - a reader that raises is a red row, never a stopped selftest
            got = f"raised {type(e).__name__}: {e}"[:300]
        rows.append((label, f"{want} names it", got))
    bad = 0
    for name_, want, got in rows:
        ok = got == want
        print(f"{'OK      ' if ok else 'MISMATCH'} record: {name_}: {got if ok else f'want {want!r}, got {got!r}'}")
        bad |= not ok
    return int(bad)


def leg_selftest():
    """leg.sh's digest, end to end. The leg runs four times: with no build.env beside its archive,
    with an empty obash_sha256, with the digest of another file, and with obash's own digest. The
    first three must say why on the REACH line, and verdict() must read the leg and the test that
    needs the namespace UNKNOWN and name what the build recorded. obash's own digest is the
    control: it reaches and reads PASS, so these rows can pass and can fail. A leg that hashed the
    binary itself, or took a missing digest for a pass, turns the first rows red (the mutants of
    round 6). Stand-ins: cargo-nextest (a test list and a JUnit report holding that one test,
    passed), sudo and unshare (each runs its command). obash is a script that answers
    --supported. The rows read leg.sh, the probe it calls and pc.py's verdict, not nextest or the
    namespace."""
    here = Path(__file__).resolve().parent
    binary, name = ("pi-shell::zsh_mod_watch", "zsh_mod_watch_log_matches_zsh")
    obash = b'#!/bin/sh\n[ "$1" = --supported ] && echo \'["trap","kill","job-control","fifo"]\'\n'
    other = b"#!/bin/sh\necho another program\n"
    own, others = hashlib.sha256(obash).hexdigest(), hashlib.sha256(other).hexdigest()
    rows = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        stubs = root / "stubs"
        stubs.mkdir()
        listing, report = root / "list.json", root / "junit.xml"
        listing.write_text(json.dumps({"rust-suites": {binary: {"testcases": {
            name: {"ignored": False, "filter-match": {"status": "matches"}}}}}}), encoding="utf-8")
        report.write_bytes(_junit([[(binary, name, "pass")]]))
        for tool, body in (
                ("cargo-nextest", 'case "$2" in\n'
                                  '--version) echo "cargo-nextest 0.9.0 (the selftest stand-in)" ;;\n'
                                  f"list) cat {shlex.quote(str(listing))} ;;\n"
                                  'run) mkdir -p "$PC/tree/target/nextest/platform-checks" &&\n'
                                  f'\tcp {shlex.quote(str(report))} "$PC/tree/target/nextest/platform-checks/junit.xml" ;;\n'
                                  "esac\n"),
                ("sudo", 'exec "$@"\n'),
                ("unshare", 'while [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n')):
            (stubs / tool).write_text("#!/bin/sh\n" + body, encoding="utf-8")
            (stubs / tool).chmod(0o755)

        def leg(recorded):
            """(the REACH line, meta.env, the verdict lines) of one leg; recorded None: no build.env."""
            pc = Path(tempfile.mkdtemp(dir=root))
            target = pc / "out" / "target"
            (target / "debug").mkdir(parents=True)
            (target / "debug" / "obash").write_bytes(obash)
            (target / "debug" / "obash").chmod(0o755)
            (pc / "archive").mkdir()
            (pc / "archive" / "head.tar.zst").write_bytes(b"the selftest's stand-in archive\n")
            if recorded is not None:
                (pc / "archive" / "build.env").write_text(f"exit=0\nobash_sha256={recorded}\n", encoding="utf-8")
            env = dict(os.environ, PATH=f"{stubs}{os.pathsep}{os.environ.get('PATH', '')}", HOME=str(root),
                       PC=str(pc), PC_PLATFORM="ubuntu", PC_TREE="head", PC_WHO="user", PC_LEG="1",
                       PC_OFFSET="0", PC_COUNT="1", PC_RETRIES="0", PC_FILTER="all()", PC_TIMEOUT_MINUTES="2",
                       PC_LEG_DEADLINE="600", PC_SKIP_PATH_OPEN="true", RUNNER_OS="Linux", PY=sys.executable,
                       GITHUB_WORKSPACE=str(here.parent.parent), CARGO_TARGET_DIR=str(target))
            p = subprocess.run(["bash", str(here / "leg.sh")], env=env, capture_output=True, text=True, timeout=120)
            reach = next((ln for ln in p.stdout.splitlines() if ln.startswith("REACH ")),
                         f"no REACH line, exit {p.returncode}: {(p.stdout + p.stderr)[-300:]}")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                verdict(pc / "results")
            return reach, read_kv(pc / "results" / "meta.env"), out.getvalue().splitlines() or [""]

        for label, recorded, says, names in (
                ("no build.env beside the archive", None, "no expected digest", "the build recorded no obash digest"),
                ("an empty obash_sha256 in build.env", "", "no expected digest", "the build recorded no obash digest"),
                ("another file's digest in build.env", others, "it is not the obash this job built",
                 f"the build recorded sha256 {others}"),
                ("obash's own digest in build.env (the control)", own, "", "")):
            reach, meta, lines = leg(recorded)
            test = next((ln.split() for ln in lines[1:] if ln.split()[:2] == [binary, name]), ["", "", "no line"])
            # What the REACH line says, what meta.env keeps, the leg's and the test's verdicts, and
            # what the group line says the build recorded.
            said = ("does not reach: " + says if " does not reach " in reach and says in reach
                    else "reaches" if " root of a user namespace reaches " in reach else reach[:200])
            got = (said, f"[{recorded or 'none'}]" in reach, meta.get("obash_sha256"), lines[0].split(" ")[0],
                   test[2], names in lines[0] if names else lines[0][:60])
            want = (("does not reach: " + says) if says else "reaches", True, recorded or "",
                    "UNKNOWN" if says else "PASS", "UNKNOWN" if says else "PASS",
                    True if names else "PASS (1 passed in 1 of 1 repeats) run=1 ignored=0"[:60])
            rows.append((f"leg.sh with {label}", want, got))
    bad = 0
    for name_, want, got in rows:
        if got == want:
            print(f"OK       {name_}: {got}")
        else:
            print(f"MISMATCH {name_}: want {want!r}, got {got!r}")
            bad = 1
    return bad


def archive_selftest():
    """The archive control: a leg runs the newest attempt whose build succeeded for its tree and
    whose archive `zstd -t` reads whole, never the highest artifact id (what download-artifact
    returns for one name), and a leg with no such attempt, or whose download did not complete,
    writes a note that names the build and the report reads it. An archive one byte short is the
    case a review showed running and passing through leg.sh; whole archives are the control."""
    def rec(attempt, id_, exit_="0", plant_exit="0", archives=("head.tar.zst", "plant.tar.zst")):
        return {"attempt": attempt, "id": id_, "exit": exit_, "plant_exit": plant_exit, "archives": set(archives)}

    def picked(candidates, tree):
        c = pick_archive(candidates, tree)
        return "none" if c is None else f"attempt {c['attempt']}"

    failed = {"exit_": "101", "plant_exit": "not built: the head did not build", "archives": ()}
    no_plant = {"plant_exit": "101", "archives": ("head.tar.zst",)}
    rows = [
        # Run 52275580885: attempt 2's archive has id 18046686611, attempt 3's 18046559006.
        ("an older attempt's archive with the higher id beside a newer good one: the newer", "attempt 3",
         lambda: picked([rec(2, 18046686611), rec(3, 18046559006)], "head")),
        ("the newest attempt's build failed: the older good one", "attempt 1",
         lambda: picked([rec(1, 10), rec(2, 20, **failed)], "head")),
        ("no attempt's build succeeded: none", "none",
         lambda: picked([rec(1, 10, **failed), rec(2, 20, **failed)], "head")),
        ("a plant leg skips an attempt whose plant build failed", "attempt 1",
         lambda: picked([rec(1, 10), rec(2, 20, **no_plant)], "plant")),
        ("  the head leg of the same attempts takes it", "attempt 2",
         lambda: picked([rec(1, 10), rec(2, 20, **no_plant)], "head")),
    ]
    bad = 0
    with tempfile.TemporaryDirectory() as tmp:
        runs = iter(range(1000))

        def choose(tree, attempts, tries=("success", "skipped"), path=None, budget=None):
            """choose_archive over fresh folders. attempts: {n: (build.env text or None, archive
            files)}; a file is a name, whose content is a whole zstd frame holding "attempt <n>",
            or (name, content). tries: the download's step outcomes. path: PATH while it runs.
            budget: the seconds for zstd -t over all the archives (None: the tool's own)."""
            d = Path(tmp) / f"run{next(runs)}"
            (d / "archives").mkdir(parents=True)
            for n, (record, files) in attempts.items():
                a = d / "archives" / f"pc-archive-macos-head-a{n}"
                a.mkdir()
                if record is not None:
                    (a / "build.env").write_text(record, encoding="utf-8")
                for name in files:
                    name, content = name if isinstance(name, tuple) else (name, _zst(f"attempt {n}".encode()))
                    (a / name).write_bytes(content)
            fields = {"platform": "macos", "build": "head", "tree": tree, "who": "user", "leg": "1"}
            saved = os.environ.get("PATH")
            if path is not None:
                os.environ["PATH"] = path
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    rc = choose_archive(d / "archives", "pc-archive-macos-head", tree, d / "archive",
                                        d / "results" / "meta.env", fields, tries=list(tries),
                                        **({} if budget is None else {"budget": budget}))
            finally:
                if saved is not None:
                    os.environ["PATH"] = saved
            f = d / "archive" / f"{tree}.tar.zst"
            return rc, f.read_bytes()[9:].decode(errors="replace") if f.is_file() else "no archive", d

        three = {9: ("exit=0\nplant_exit=0\n", ["head.tar.zst", "plant.tar.zst"]),
                 10: ("exit=0\nplant_exit=does not apply\n", ["head.tar.zst"]),
                 11: ("exit=101\nplant_exit=not built: the head did not build\n", [])}
        late = {n: three[n] for n in (10, 11)}

        def refused(tree, attempts, **kw):
            rc, _, d = choose(tree, attempts, **kw)
            meta = read_kv(d / "results" / "meta.env")
            return f"rc {rc}, " + " ".join(f"{k}={meta.get(k)}" for k in ("platform", "tree", "who", "leg")) + f", {meta.get('note')}"

        def reported(tree, attempts, **kw):
            _, _, d = choose(tree, attempts, **kw)
            return leg_results(d / "results", 0, 1)[4]

        def took(tree, attempts, **kw):
            return "rc {}, {}".format(*choose(tree, attempts, **kw)[:2])

        built = "exit=0\nplant_exit=0\n"
        short = ("head.tar.zst", _zst(b"attempt 2")[:-1])
        nobody = "rc 1, platform=macos tree=head who=user leg=1, no archive of head from a build that succeeded: build head on macos, "
        undone = ("rc 1, platform=macos tree=head who=user leg=1, no archive of head is read: the download of the archives of "
                  "build head on macos did not complete (its tries: ")
        empty_path = Path(tmp) / "no-tools"
        empty_path.mkdir()
        # A zstd that takes 3 s on any archive and reads it as not whole: three attempts with 5 s
        # for all of them must end in about 5 s, the oldest never tested (with one timeout per
        # archive they took 9 s and more, and three of the tool's own could take 15 minutes).
        slow = Path(tmp) / "slow-zstd"
        slow.mkdir()
        (slow / "zstd").write_text(f"#!{sys.executable}\nimport sys, time\ntime.sleep(3)\nsys.exit(1)\n", encoding="utf-8")
        (slow / "zstd").chmod(0o755)

        def shared(budget):
            s = time.monotonic()
            rc, _, d = choose("head", {n: (built, ["head.tar.zst"]) for n in (1, 2, 3)},
                              path=f"{slow}{os.pathsep}{os.environ.get('PATH', '')}", budget=budget)
            note = read_kv(d / "results" / "meta.env").get("note", "")
            return f"rc {rc}; within the budget: {time.monotonic() - s < budget + 3}; {note[note.find('[a1:'):]}"

        rows += [
            ("folders: the head leg takes attempt 10, not 9 (attempts compare as numbers)", "rc 0, attempt 10",
             lambda: "rc {}, {}".format(*choose("head", three)[:2])),
            ("folders: the plant leg skips attempt 10's failed plant build", "rc 0, attempt 9",
             lambda: "rc {}, {}".format(*choose("plant", three)[:2])),
            ("folders: no attempt built the plant: meta.env names the leg, the build and each attempt",
             "rc 1, platform=macos tree=plant who=user leg=1, no archive of plant from a build that succeeded: build head "
             "on macos, attempts seen [a10: plant_exit=does not apply, a11: build exit=101]",
             lambda: refused("plant", late)),
            ("folders: nothing downloaded reads as such, not as a refusal",
             "rc 1, platform=macos tree=head who=user leg=1, no archive of head from a build that succeeded: build head on "
             "macos, attempts seen [none: no pc-archive-macos-head-a<attempt> folder was downloaded]",
             lambda: refused("head", {})),
            ("folders: a folder without a build record is refused", "rc 1, platform=macos tree=head who=user leg=1, "
             "no archive of head from a build that succeeded: build head on macos, attempts seen [a1: no build record]",
             lambda: refused("head", {1: (None, ["head.tar.zst"])})),
            ("the report reads that leg's note", "no archive of plant from a build that succeeded: build head on macos",
             lambda: reported("plant", late)),
            ("folders: a newer archive one byte short beside a whole older one: the older", "rc 0, attempt 1",
             lambda: took("head", {1: (built, ["head.tar.zst"]), 2: (built, [short])})),
            ("  control: both whole: the newer", "rc 0, attempt 2",
             lambda: took("head", {1: (built, ["head.tar.zst"]), 2: (built, ["head.tar.zst"])})),
            ("folders: the only archive one byte short: none, and the note gives zstd -t's reason",
             nobody + "attempts seen [a2: head.tar.zst is not whole: zstd -t exit 1: ",
             lambda: refused("head", {2: (built, [short])})),
            ("folders: an archive that is no zstd frame: none", nobody + "attempts seen [a1: head.tar.zst is not whole: zstd -t exit 1: ",
             lambda: refused("head", {1: (built, [("head.tar.zst", b"attempt 1")])})),
            ("folders: no zstd on PATH: none, and the note says so",
             nobody + "attempts seen [a1: head.tar.zst not tested: zstd is not on PATH]",
             lambda: refused("head", {1: (built, ["head.tar.zst"])}, path=str(empty_path))),
            ("folders: both download tries failed, a whole archive left: none, the note names the tries",
             undone + "failure, failure), and a try that fails can leave part of an archive",
             lambda: refused("head", {1: (built, ["head.tar.zst"])}, tries=("failure", "failure"))),
            ("folders: no download outcome given: none", undone + "no outcome given, no outcome given)",
             lambda: refused("head", {1: (built, ["head.tar.zst"])}, tries=("", ""))),
            ("  control: the first try failed and the second completed: the archive", "rc 0, attempt 1",
             lambda: took("head", {1: (built, ["head.tar.zst"])}, tries=("failure", "success"))),
            ("the report reads the download's note", "no archive of head is read: the download of the archives",
             lambda: reported("head", {1: (built, ["head.tar.zst"])}, tries=("failure", "failure"))),
            ("folders: zstd -t's seconds are shared: three slow archives, 5 s for all: the oldest not tested",
             "rc 1; within the budget: True; [a1: head.tar.zst not tested: the 5 s for testing this leg's archives ran out",
             lambda: shared(5)),
            ("  control: the same three, 60 s for all: each tested, none whole",
             "rc 1; within the budget: True; [a1: head.tar.zst is not whole: zstd -t exit 1: no message, a2: head.tar.zst is not "
             "whole: zstd -t exit 1: no message, a3: head.tar.zst is not whole: zstd -t exit 1: no message]", lambda: shared(60)),
        ]
        for name, want, fn in rows:
            try:
                got = fn()
            except Exception as err:  # a crash is a mismatch, and the other rows still run
                got = f"raised {type(err).__name__}: {err}"
            if got.startswith(want):
                print(f"OK       {name}: {got[:160]}")
            else:
                print(f"MISMATCH {name}: want {want!r}, got {got!r}")
                bad = 1
    return bad


def probe_selftest():
    """reach-probe.py's own rows (its --selftest): twenty-one rows, none red."""
    p = subprocess.run([sys.executable, str(Path(__file__).resolve().parent / "reach-probe.py"), "--selftest"],
                       capture_output=True, text=True, timeout=300)
    print(p.stdout + p.stderr, end="")
    rows = p.stdout.count(" reach-probe: ")
    if p.returncode != 0 or rows != 21:
        print(f"MISMATCH reach-probe.py --selftest: exit {p.returncode}, {rows} row(s) of 21")
        return 1
    return 0


def selftest():
    # The workflow's top-level env gives every step the dispatch's inputs (PC_CLIPPY, PC_PLANT, ...),
    # and GitHub gives it the run's id and attempt. The controls set what each of them needs, so
    # none of the dispatch's may reach them: with PC_CLIPPY set, a report expects clippy records
    # no control wrote, and a pass reads UNKNOWN.
    for k in [k for k in os.environ if k.startswith("PC_") and k != "PC_SCAN_TOKEN"] + ["GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"]:
        os.environ.pop(k, None)
    bad = classifier_selftest()
    bad = probe_selftest() or bad
    bad = attempts_selftest() or bad
    bad = identity_selftest() or bad
    bad = download_selftest() or bad
    bad = archive_selftest() or bad
    bad = refusal_selftest() or bad
    bad = record_selftest() or bad
    bad = leg_selftest() or bad
    problems = scan_selftest()
    for p in problems:
        print(f"MISMATCH scan control: {p}")
    if not problems:
        print(f"OK       scan control: {len(PATTERNS)} planted tokens and the run's token found; lookalikes pass")
    return 1 if bad or problems else 0


def test_features(crates):
    """`CRATE/test-support` for each of `crates` whose package declares that feature."""
    meta = json.load(sys.stdin)
    for p in meta["packages"]:
        if p["name"] in crates and "test-support" in p["features"]:
            print(f"{p['name']}/test-support")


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
    if cmd == "pick-archive" and len(argv) == 5:
        env = os.environ
        pc = Path(env["PC"])
        return choose_archive(argv[2], argv[3], argv[4], pc / "archive", pc / "results" / "meta.env",
                              {"platform": env["PC_PLATFORM"], "build": env["PC_BUILD"], "tree": argv[4],
                               "who": env["PC_WHO"], "leg": env["PC_LEG"]},
                              [env.get("PC_ARCHIVES_TRY1", ""), env.get("PC_ARCHIVES_TRY2", "")])
    if cmd == "test-features" and len(argv) > 2:
        test_features(argv[2:])
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
