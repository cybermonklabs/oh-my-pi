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
  pc.py image              the runner image record a build or leg writes: $ImageOS/$ImageVersion,
                           each part `?` when unset or not of the form IMAGE reads as an image
  pc.py verdict DIR        the verdict of one leg's results (DIR: meta.env, list.json,
                           junit.xml), then one line per test
  pc.py report RESULTS BUILDS OUT
                           the verdicts as markdown on stdout, plus OUT/summary.md,
                           OUT/verdicts.tsv, OUT/tests.tsv and OUT/passes.json (each test's
                           kept output of each passing attempt tests.tsv counts in `passed`);
                           exit 1 unless the run passed.
                           PC_JOBS (optional) names a file of the run's jobs as the REST API
                           lists them, one per line: a leg whose job never got a runner says so

Verdicts follow the PP109 classifier (scratch-pp109-run.sh), read from nextest's test list
and JUnit report instead of libtest's text. Per tree, platform and user, over every repeat:
  TIMEOUT  a test the filter selects ran past the per-test time bound and nextest ended it
           (nextest's own TIMEOUT status, with the test named)
  FAIL     a test the filter selects failed in some repeat
           A TIMEOUT or FAIL in what was read stands beside a repeat or a partition that left
           no result (a cut leg, a leg with no JUnit report, a partition with no test list),
           and its line names what is missing
  UNKNOWN  the leg was cut short by its deadline (leg.sh stops nextest in time for it to write
           its report before the job limit) with no failure in the repeats it finished; the
           repeat it stopped is never counted
  UNKNOWN  a partition left no test list (each of its legs failed early, its scan refused its
           logs, or its job never got a runner) with no failure in the other partitions; its
           tests are not known, so they are not counted
  UNKNOWN  the filter selected no test that runs here (none, or only #[ignore] ones), no test
           list from any partition, a repeat with no JUnit report (build failed, crash, job
           ended), a selected test missing from a report or unable to start, a reported test
           the list did not select
  FLAKY    every selected test passed in every repeat, some only on a nextest retry
  PASS     every selected test passed on its first try in every repeat, at least one ran;
           #[ignore] tests are counted apart, never as a pass or a failure
"""

import contextlib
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
# A runner image named in full: ImageOS/ImageVersion as GitHub's hosted runners set them, such as
# win25-vs2026/20261213.340.1, macos15/20261207.0585.1 and ubuntu24/20261129.29.1. The one grammar
# for the record the jobs write (image_record) and for the report's reading of it (full_image), on
# the value exactly as written: anything else, blanks around an image included, names no image.
IMAGE_OS = re.compile(r"[A-Za-z][A-Za-z0-9._-]*")
IMAGE_VERSION = re.compile(r"[0-9]+(?:\.[0-9]+)*")
IMAGE = re.compile(f"{IMAGE_OS.pattern}/{IMAGE_VERSION.pattern}")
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


def junit_runs(path, outputs=None):
    """{sub-run index: {(binary id, test name): status}} for one JUnit report.

    A stress run names each suite `<binary id>@stress-<N>` (N from 0); a plain run is sub-run 0.
    Status: PASS, FLAKY, FAIL, TIMEOUT, ERROR (could not start) or SKIPPED. Only nextest's
    `type` attribute decides TIMEOUT; the message (a panic line naming the test) never does.
    With outputs (a dict), each PASS or FLAKY case's own output goes in outputs[index][key]: its
    <system-out>, then its <system-err>, each ending in a newline ("" when the report kept none). A
    flaky case's own output is its last attempt, the one that passed; each failed attempt's is
    inside its <flakyFailure>, and is not read.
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
            if outputs is not None and status in ("PASS", "FLAKY"):
                own = ((e.text or "") for e in case if e.tag in ("system-out", "system-err"))
                outputs.setdefault(index, {})[key] = "".join(s if not s or s.endswith("\n") else s + "\n" for s in own)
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


def classify(runnable, ignored, reports, repeat, listed=True, cut_short=False, unlisted="", gaps=(), outputs=None):
    """One group's verdict: one tree, platform and user over every repeat.

    reports: {repeat index from 1: {key: status}, or None when that repeat left no report}.
    gaps: repeats one partition left no report for; reports holds the other partitions'
    statuses there, and that partition's tests read MISSING.
    unlisted: what names the partitions that left no test list, whose tests are not in runnable
    ("" when every partition left one). The group then never reads PASS.
    A failure or timeout in what was read stands beside a cut, a gap or an unlisted partition,
    and its line names them. Returns (verdict line, {key: per-test row}). With outputs ({repeat:
    {key: output}}, from the same parse as reports: junit_runs), each row's `outputs` is the
    output of each attempt it counts in `passed`, in repeat order, so there are exactly `passed`
    of them.
    """
    if not listed:
        return "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=?", {}
    n_ign = len(ignored)
    if not runnable:
        why = unlisted or "ran nothing: the filter selects no test that runs here"
        return f"UNKNOWN ({why}) run=0 ignored={n_ign}", {}
    rows = {key: {"PASS": 0, "FLAKY": 0, "FAIL": 0, "TIMEOUT": 0, "ERROR": 0, "MISSING": 0} for key in runnable}
    said = {key: [] for key in runnable}
    no_report, extra = [], set()
    for i in range(1, repeat + 1):
        got = reports.get(i)
        if got is None or i in gaps:
            no_report.append(i)
        if got is None:
            for key in runnable:
                rows[key]["MISSING"] += 1
            continue
        ran = {k: v for k, v in got.items() if v != "SKIPPED"}
        extra |= set(ran) - runnable
        for key in runnable:
            status = ran.get(key)
            rows[key]["MISSING" if status is None else status] += 1
            if status in ("PASS", "FLAKY"):
                said[key].append(((outputs or {}).get(i) or {}).get(key, ""))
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
        if outputs is not None:
            tests[key]["outputs"] = said[key]
    counts = defaultdict(int)
    for t in tests.values():
        counts[t["verdict"]] += 1

    def named(v):
        return ", ".join(sorted(f"{b} {n}" for (b, n), t in tests.items() if t["verdict"] == v)[:5])

    tail = f"run={len(runnable)} ignored={n_ign}"
    done = repeat - len(no_report)
    cut = f"cut short by the leg's deadline after {done} of {repeat} repeats; the repeat it stopped is not counted"
    shown = ",".join(map(str, no_report[:10])) + ("..." if len(no_report) > 10 else "")
    # What the group could not read, in the order an UNKNOWN names it. A failure in a finished
    # repeat, or in a partition that reported, stands beside it, and its line names it.
    unread = [unlisted] if unlisted else []
    if cut_short:
        unread.append(cut)
    elif no_report:
        unread.append(f"no JUnit report for repeat {shown}")
    more = "".join(f" ({u})" for u in unread)
    if counts["TIMEOUT"]:
        return f"TIMEOUT ({counts['TIMEOUT']} past the time bound: {named('TIMEOUT')}) {tail}{more}", tests
    if counts["FAIL"]:
        return f"FAIL ({counts['FAIL']} failed: {named('FAIL')}) {tail}{more}", tests
    if unread:
        return f"UNKNOWN ({unread[0]}) {tail}" + "".join(f" ({u})" for u in unread[1:]), tests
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


class Record(dict):
    """A KEY=VALUE record as read_kv reads it. bad: why the record is malformed, or "" when it
    is not; a malformed record decides nothing, and its leg or build reads UNKNOWN."""
    bad = ""


# A record line: KEY=VALUE, the key letters, digits and _, the value empty or printable ASCII
# (0x20-0x7E) with no blank at either end. Both patterns are ASCII only, so a record is too.
RECORD_LINE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)=(.*)", re.S)
RECORD_VALUE = re.compile(r"(?:[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?)?")


def read_kv(path):
    """The KEY=VALUE record at path, read byte for byte as a whitelist: each line ends in LF, one
    CR is allowed just before it (CRLF), and each line is RECORD_LINE with a RECORD_VALUE; no key
    comes twice, and `cancelled` is only `deadline`. Anything else (a blank line, a last line with
    no LF, a byte that is not printable ASCII, blanks around a value) makes the record malformed
    (Record.bad, naming the line), so a value it cannot read is never read as an absent one. The
    writers emit none of these. A missing or empty file is an empty record."""
    rec = Record()
    if not path.is_file():
        return rec
    lines = path.read_bytes().split(b"\n")
    tail = lines.pop()  # empty when the record ends in LF
    for n, raw in enumerate(lines, 1):
        line = (raw[:-1] if raw.endswith(b"\r") else raw).decode("utf-8", "surrogateescape")
        m = RECORD_LINE.fullmatch(line)
        if not line:
            problem = f"line {n} is blank"
        elif not m:
            problem = f"line {n} is not KEY=VALUE with a key of letters, digits and _: {line!r}"
        elif not RECORD_VALUE.fullmatch(m[2]):
            problem = f"line {n}: the value of {m[1]} is not printable ASCII without blanks around it: {m[2]!r}"
        elif m[1] in rec:
            problem = f"line {n}: {m[1]} is given twice"
        elif m[1] == "cancelled" and m[2] != "deadline":
            problem = f"line {n}: cancelled is {m[2]!r}, not deadline"
        else:
            rec[m[1]] = m[2]
            continue
        rec.bad = rec.bad or problem
    if tail:
        rec.bad = rec.bad or f"line {len(lines) + 1} does not end in LF"
    return rec


def leg_results(d, offset, count, meta=None, no_runner=False):
    """(runnable, ignored, {repeat: statuses or None}, cut_short, note, {repeat: outputs}) for one
    leg's folder, outputs as junit_runs keeps them; runnable is None when the leg left no usable
    test list. meta: its meta.env, when read. no_runner: the leg's job never got a runner, so it
    left nothing."""
    meta = read_kv(d / "meta.env") if meta is None else meta
    reports = {offset + s + 1: None for s in range(count)}
    if meta.bad:
        return None, None, reports, False, f"its meta.env is malformed: {meta.bad}", {}
    if meta.get("list_exit") != "0" or not (d / "list.json").is_file():
        if no_runner:
            return None, None, reports, False, "the job never got a runner", {}
        return None, None, reports, False, meta.get("note") or "no results (the leg failed early, or the scan refused its logs)", {}
    try:
        runnable, ignored = list_sets(d / "list.json")
    except (OSError, ValueError) as err:
        return None, None, reports, False, f"test list unreadable ({type(err).__name__})", {}
    note, outs = "", {}
    try:
        runs = junit_runs(d / "junit.xml", outs) if (d / "junit.xml").is_file() else {}
    except ET.ParseError:
        runs, outs, note = {}, {}, "JUnit report unreadable"
    cut = meta.get("cancelled") == "deadline"
    if cut and runs:
        # The repeat the deadline stopped is no repeat: the tests it stopped are not failures, and
        # its passes are no passes (classify reads an output only for a status it counts).
        runs.pop(max(runs))
    for s in range(count):
        reports[offset + s + 1] = runs.get(s)
    return runnable, ignored, reports, cut, note or meta.get("note", ""), {offset + s + 1: outs.get(s, {}) for s in range(count)}


def verdict(d):
    d = Path(d)
    meta = read_kv(d / "meta.env")
    offset_s, count_s = meta.get("offset"), meta.get("count")
    if offset_s is None or count_s is None or not WHOLE.match(offset_s) or not WHOLE.match(count_s) or count_s == "0":
        offset, count = 0, 1
        meta.bad = meta.bad or (f"its offset ({offset_s!r}) or count ({count_s!r}) is not a whole number "
                                "(and a count of 1 or more)")
    else:
        offset, count = int(offset_s), int(count_s)
    runnable, ignored, reports, cut, note, _ = leg_results(d, offset, count, meta)
    line, tests = classify(runnable or set(), ignored or set(), {i - offset: r for i, r in reports.items()},
                           count, runnable is not None, cut)
    print(line + (f" ({note})" if note else ""))
    for (binary, name), t in sorted(tests.items()):
        print(f"  {binary} {name} {t['verdict']} {t['passed']}/{t['of']}")


# ---------------------------------------------------------------- report


def jobs_without_runner(path):
    """The leg jobs of this run that never got a runner, each named `<platform> / test <tree>
    <who> <leg>`, from PATH: the run's jobs as the REST API lists them, one JSON object per line
    (the report job's step "The run's jobs"). Empty when PATH is unset or missing.

    A job GitHub gave no runner completes with runner_id 0 and no steps, and uploads nothing
    (run 47828185046, job 146670646562: "The job was not acquired by Runner of type hosted even
    after multiple attempts"). A job's name is its callers' job names and its own, joined by
    " / ": the last two name the leg (platform-checks.yml's job `name: macos`, and
    platform-checks-platform.yml's `name: test <tree> <who> <leg>`), dispatched or called.
    """
    out = set()
    if not path or not Path(path).is_file():
        return out
    for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            job = json.loads(line)
        except ValueError:
            continue
        if isinstance(job, dict) and job.get("runner_id") == 0:
            out.add(" / ".join(str(job.get("name", "")).split(" / ")[-2:]))
    return out


def group_results(results_dir, platform, tree, who, members, repeat, images, no_runner=frozenset()):
    """(runnable, ignored, reports, listed, cut, notes, unlisted, gaps, ran_on, outputs) of one tree,
    platform and user over its legs: all but ran_on for classify.

    The legs of one partition run the same tests (their lists must agree); the partitions'
    lists must not share a test, and the group's tests are their union. A repeat's statuses are
    the partitions' together, as are its outputs ({repeat: {key: output}}, leg_results'); a
    repeat one partition did not report (a leg with no results, or no JUnit report) is a gap,
    where that partition's tests read MISSING and the others' stand.
    A partition none of whose legs left a test list is unlisted: its tests are unknown, and the
    others' results stand. When no partition left one, the group has no test list.
    no_runner: the leg jobs that never got a runner (jobs_without_runner).
    ran_on: {test: the runner images of the legs that listed it}, `?` for a leg with no image
    line. Each leg's image record (`?` for a meta.env with no image line) also goes into
    images[platform], the run's images for the report.
    """
    parts = defaultdict(list)
    for leg in members:
        parts[leg.get("partition", 1)].append(leg)
    runnable, ignored, notes, unlisted, gaps, ran_on = set(), set(), [], [], set(), defaultdict(set)
    reports = {i: {} for i in range(1, repeat + 1)}
    outputs = {i: {} for i in range(1, repeat + 1)}
    listed, cut = True, False
    for part, legs in sorted(parts.items()):
        pr = pi = None
        preps = {}
        for leg in legs:
            d = Path(results_dir) / f"pc-results-{platform}-{tree}-{who}-{leg['leg']}"
            meta = read_kv(d / "meta.env")
            if meta.bad:
                images[platform].add("?")
                listed = False
                notes.append(f"leg {leg['leg']}: its meta.env is malformed: {meta.bad}")
                continue
            # Each field the plan also gives must be the plan's, exactly: a record of another leg,
            # partition, offset or count (or none) is not this leg's, and names no image of it.
            plan = {"platform": platform, "tree": tree, "who": who, "leg": str(leg["leg"]),
                    "offset": str(leg["offset"]), "count": str(leg["count"]),
                    "partition": f"{leg.get('partition', 1)}/{leg.get('partitions', 1)}"}
            wrong = next((k for k, v in plan.items() if meta.get(k) != v), None)
            if d.is_dir() and wrong:
                images[platform].add("?")
                listed = False
                got = meta.get(wrong)
                notes.append(f"leg {leg['leg']}: its meta.env's {wrong} is {'missing' if got is None else repr(got)}, "
                             f"not the plan's {plan[wrong]!r}")
                continue
            if meta:
                images[platform].add(meta.get("image") or "?")
            r, ig, reps, leg_cut, note, outs = leg_results(d, leg["offset"], leg["count"], meta,
                                                           f"{platform} / test {tree} {who} {leg['leg']}" in no_runner)
            preps.update(reps)
            for i, o in outs.items():
                outputs.setdefault(i, {}).update(o)
            cut = cut or leg_cut
            if note:
                notes.append(f"leg {leg['leg']}: {note}")
            if r is None:
                continue  # its repeats have no report; the partition's list is its other legs'
            for key in r:
                ran_on[key].add(meta.get("image") or "?")
            if pr is None:
                pr, pi = r, ig
            elif (r, ig) != (pr, pi):
                listed = False
                notes.append(f"leg {leg['leg']}: its test list differs from another leg's")
        if pr is None:
            unlisted.append(part)
            continue
        if runnable & pr or ignored & pi:
            listed = False
            notes.append(f"partition {part}: its test list shares tests with another partition's")
        runnable |= pr
        ignored |= pi
        for i in range(1, repeat + 1):
            got = preps.get(i)
            if got is None:
                gaps.add(i)
            else:
                reports[i].update(got)
    if len(unlisted) == len(parts):
        listed = False
    named = ""
    if unlisted:
        of = members[0].get("partitions", len(parts))
        named = (f"no test list for partition {unlisted[0]} of {of}: its tests are UNKNOWN" if len(unlisted) == 1 else
                 f"no test list for partitions {', '.join(map(str, unlisted))} of {of}: their tests are UNKNOWN")
    return runnable, ignored, reports, listed, cut, notes, named, gaps, ran_on, outputs


def image_record(env):
    """The image record a build or a leg writes: ImageOS/ImageVersion, each part `?` when the
    runner left it unset or set it to anything its part of IMAGE does not match, so no job writes
    a malformed image."""
    name, version = env.get("ImageOS", ""), env.get("ImageVersion", "")
    return (f"{name if IMAGE_OS.fullmatch(name) else '?'}/"
            f"{version if IMAGE_VERSION.fullmatch(version) else '?'}")


def full_image(value):
    """True when a runner image record names an image in full (IMAGE). A record with a `?` part
    (image_record's mark), the `?` pc.py reads for a record with no image line, or any other shape
    names none."""
    return IMAGE.fullmatch(value) is not None


def one_image(images):
    """True when the images hold exactly one, named in full (full_image)."""
    return len(images) == 1 and full_image(next(iter(images)))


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
    # A tree whose build record is missing, malformed or wrong: its legs' verdict reads UNKNOWN in
    # verdicts.tsv as well, so a reader of that file alone (sc.py) never takes it for a pass.
    unusable = {}
    md.append("## Builds")
    md.append("")
    md.append("| platform | tree | result | cargo cache | build s | plant build s | image | rustc |")
    md.append("|---|---|---|---|---|---|---|---|")
    for b in builds:
        p, tree = b["platform"], b["tree"]
        trees = (tree, "plant") if tree == "head" and env.get("PC_PLANT") else (tree,)
        kv = read_kv(Path(builds_dir) / f"pc-build-{p}-{tree}" / "build.env")
        if kv.bad or not kv:
            ok = False
            why = f"its build record is malformed: {kv.bad}" if kv.bad else "no build record"
            for t in trees:
                unusable.setdefault((p, t), why)
            if kv.bad:
                images[p].add("?")
                md.append(f"| {p} | {tree} | UNKNOWN ({why}) | | | | ? | |")
            else:
                md.append(f"| {p} | {tree} | UNKNOWN (no build record: the job failed early, "
                          "or the scan refused its logs) | | | | | |")
            continue
        image = kv.get("image") or "?"
        images[p].add(image)
        result = "built" if kv.get("exit") == "0" else f"FAILED (exit {kv.get('exit', '?')})"
        if kv.get("exit") != "0":
            ok = False
            unusable.setdefault((p, tree), f"the build failed (exit {kv.get('exit', '?')})")
        # A requested plant counts only with its build recorded as done: build.sh writes plant_tree
        # before it archives the plant and plant_exit after, so a missing one is no plant build.
        if (env.get("PC_PLANT") and tree == "head") or kv.get("plant_exit", "") not in ("", "0"):
            if kv.get("plant_exit") != "0":
                ok = False
                said = kv.get("plant_exit") or "no plant build recorded"
                result += f"; plant: {said}"
                unusable.setdefault((p, "plant"), f"the plant build: {said}")
        want = env.get("PC_BASE") if tree == "base" else env["PC_HEAD"]
        if kv.get("sha") != want:
            ok = False
            result += f"; built {kv.get('sha', '?')}, not {want}"
            for t in trees:
                unusable.setdefault((p, t), f"it built {kv.get('sha', '?')}, not {want}")
        if env.get("PC_PLANT") and tree == "head" and kv.get("plant_tree") != env.get("PC_PLANT_TREE"):
            ok = False
            result += f"; planted tree {kv.get('plant_tree', '?')}, not {env.get('PC_PLANT_TREE')}"
            unusable.setdefault((p, "plant"), f"it planted tree {kv.get('plant_tree', '?')}, not {env.get('PC_PLANT_TREE')}")
        if kv.get("cache_hit") == "true":
            cache = "hit (exact key)"
        elif kv.get("restored_deps", "0") != "0":
            cache = f"hit (key prefix; {kv['restored_deps']} dependency files restored)"
        else:
            cache = "miss (nothing restored)"
        md.append(f"| {p} | {tree} | {result} | {cache} | {kv.get('seconds', '?')} | "
                  f"{kv.get('plant_seconds', '-')} | {image} | {kv.get('rustc', '?')} |")
    md.append("")

    groups = defaultdict(list)
    for leg in legs:
        groups[(leg["platform"], leg["tree"], leg["who"])].append(leg)
    no_runner = jobs_without_runner(env.get("PC_JOBS", ""))
    verdict_rows, test_rows, group_tests, group_lines, passes = [], [], {}, {}, []
    md.append("## Verdicts")
    md.append("")
    md.append("| platform | tree | user | verdict |")
    md.append("|---|---|---|---|")
    group_ran_on = {}
    for (platform, tree, who), members in groups.items():
        runnable, ignored, reports, listed, cut, notes, unlisted, gaps, ran_on, outputs = group_results(
            results_dir, platform, tree, who, members, repeat, images, no_runner)
        line, tests = classify(runnable, ignored, reports, repeat, listed, cut, unlisted, gaps, outputs)
        if notes:
            line += " (" + "; ".join(notes) + ")"
        if (platform, tree) in unusable:
            line = f"UNKNOWN (the {tree} build is unusable: {unusable[(platform, tree)]}); its legs read: {line}"
        group_tests[(platform, tree, who)] = tests
        group_lines[(platform, tree, who)] = line
        group_ran_on[(platform, tree, who)] = ran_on
        verdict_rows.append((platform, tree, who, line))
        md.append(f"| {platform} | {tree} | {who} | {line} |")
        for (binary, test), t in sorted(tests.items()):
            test_rows.append((platform, tree, who, binary, test, t["verdict"], f"{t['passed']}/{t['of']}",
                              t["FLAKY"], t["FAIL"], t["TIMEOUT"], t["ERROR"] + t["MISSING"]))
            passes.append({"platform": platform, "tree": tree, "user": who, "binary": binary, "test": test,
                           "outputs": t["outputs"]})
    md.append("")

    # The run passes when head and base pass everywhere and, with a plant, the plant is caught
    # everywhere: some test fails or times out at the plant and passes at head. GitHub serves a
    # platform's runner on more than one image at a time (run 49786447340's three windows legs,
    # started within 9 s of each other, landed on two images), so the build and each leg may land
    # on any of them. A verdict that reads one tree's own tests does not depend on that. A catch
    # compares two trees (both built in the head job, so on one build image), and the image, not
    # the plant, may fail a test that head and the plant ran on different images. So a test
    # credits a catch only when every leg that ran it, at head and at the plant, recorded one and
    # the same image named in full (full_image); a leg with no image line, a `?` part or any other
    # record that is not an image shows nothing. A catch that no test credits is UNKNOWN.
    caught, split, uncredited, blind = {}, {}, {}, {}
    for (platform, tree, who), line in group_lines.items():
        if tree != "plant":
            if not line.startswith(passing):
                ok = False
            continue
        th, tp = group_tests.get((platform, "head", who), {}), group_tests[(platform, tree, who)]
        head_line = group_lines.get((platform, "head", who), "")
        if line.startswith("UNKNOWN") or not tp:
            caught[(platform, who)], blind[(platform, who)] = None, line  # nothing usable ran at the plant
            continue
        if not head_line or head_line.startswith("UNKNOWN"):
            caught[(platform, who)], blind[(platform, who)] = None, "at head, " + (head_line or "no verdict")
            continue
        keys = sorted(k for k, t in tp.items()
                      if t["verdict"] in ("FAIL", "TIMEOUT") and th.get(k, {}).get("verdict") in passing)
        on_head, on_plant = group_ran_on.get((platform, "head", who), {}), group_ran_on[(platform, tree, who)]
        credited = [k for k in keys if one_image(on_head.get(k, set()) | on_plant.get(k, set()))]
        if keys and not credited:
            caught[(platform, who)] = None
            split[(platform, who)] = (sorted(set().union(*(on_head.get(k, set()) for k in keys))),
                                      sorted(set().union(*(on_plant.get(k, set()) for k in keys))))
        else:
            caught[(platform, who)] = credited
            uncredited[(platform, who)] = len(keys) - len(credited)
    if any(not keys for keys in caught.values()):
        ok = False

    # A split is claimed only between two images named in full; a record that names none (a `?`,
    # no image line, a missing name or version) is listed on its own, and no comparison counts on it.
    mixed = {p: v for p, v in ((p, sorted(filter(full_image, v))) for p, v in images.items()) if len(v) > 1}
    unnamed = {p: v for p, v in ((p, sorted(x for x in v if not full_image(x))) for p, v in images.items()) if v}
    if mixed:
        md.append("## The runner image changed inside one platform")
        md.append("")
        for p, v in mixed.items():
            md.append(f"- {p}: {', '.join(v)}. The trees did not all run on one image; compare them with care.")
        md.append("")
        md.append("Each verdict above reads one tree's own tests, so the change decides none of them."
                  + (" A plant's catch counts only on a test that ran on one recorded image at head and at "
                     "the plant (see the comparisons)." if caught else ""))
        md.append("")
    if unnamed:
        md.append("## Runner image records that name no full image")
        md.append("")
        for p, v in unnamed.items():
            md.append(f"- {p}: {', '.join(f'`{x}`' for x in v)}.")
        md.append("")
        md.append("A build or leg here recorded no image in full (a `?` part is a value the runner did not set "
                  "or set malformed; a lone `?` is an empty or malformed record, or one with no image line), so no "
                  "test it ran credits a plant catch. (A head-only failure reads each tree's own verdicts.)")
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
            unseen = [(t, group_lines[(platform, t, who)]) for t in ("head", "base")
                      if group_lines[(platform, t, who)].startswith("UNKNOWN")]
            if unseen:
                head_only.append(f"- {platform} {who}, head-only failures (fail at head, pass at base): UNKNOWN: "
                                 f"at {unseen[0][0]}, {unseen[0][1]}")
                continue
            th, tb = group_tests[(platform, "head", who)], group_tests[(platform, "base", who)]
            keys = sorted(k for k, t in th.items() if t["verdict"] in ("FAIL", "TIMEOUT") and tb.get(k, {}).get("verdict") in passing)
            head_only.append(f"- {platform} {who}, head-only failures (fail at head, pass at base): {len(keys)}"
                             + ("" if not keys else ": " + ", ".join(f"`{k[0]} {k[1]}`" for k in keys[:20])))
    def plant_line(platform, who, keys):
        if (platform, who) in split:
            h, p = split[(platform, who)]
            return (f"- {platform} {who}: PLANT UNKNOWN: head ran on {', '.join(h) or '?'} and the plant on "
                    f"{', '.join(p) or '?'}; no test that fails at the plant and passes at head ran on one "
                    "recorded image at both, so the image, not the plant, may fail it")
        if keys is None:
            return f"- {platform} {who}: PLANT UNKNOWN: {blind[(platform, who)]}"
        if not keys:
            return f"- {platform} {who}: PLANT NOT CAUGHT: no test fails at the plant and passes at head"
        n = uncredited.get((platform, who), 0)
        return (f"- {platform} {who}: PLANT CAUGHT by {len(keys)} test(s) that fail at the plant and pass at head, "
                "each on one recorded image at both: " + ", ".join(f"`{k[0]} {k[1]}`" for k in keys[:20])
                + (f"; {n} more fail at the plant and pass at head, but not on one recorded image at both, so "
                   "they do not count" if n else ""))

    plant_lines = [plant_line(platform, who, keys) for (platform, who), keys in caught.items()]
    comparisons = head_only + plant_lines
    if comparisons:
        md.append("## Comparisons")
        md.append("")
        md.extend(comparisons)
        md.append("")

    md.append("Run conclusion: " + ("PASS: head" + (" and base" if env.get("PC_BASE") else "") + " passed everywhere"
                                    + (", and every plant was caught." if caught else ".")
                                    if ok else "not PASS (see the verdicts" + (" and comparisons" if comparisons else "")
                                    + " above)."))
    with open(out_dir / "verdicts.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tverdict\n")
        for r in verdict_rows:
            f.write("\t".join(r) + "\n")
    with open(out_dir / "tests.tsv", "w", encoding="utf-8") as f:
        f.write("platform\ttree\tuser\tbinary\ttest\tverdict\tpassed\tflaky\tfailed\ttimed_out\tnot_run\n")
        for r in test_rows:
            f.write("\t".join(str(x) for x in r) + "\n")
    # Each test's kept output of each passing attempt classify counted (as many as tests.tsv's
    # `passed`; "" where the leg kept none), for a reader that looks for what a pass printed.
    with open(out_dir / "passes.json", "w", encoding="utf-8") as f:
        json.dump(passes, f)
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

        eleven = [("omp-shell", f"a::t{i}") for i in range(11)]
        r, ig = lst(eleven, [("omp-shell", "a::slow")], [("omp-shell", "b::other")])
        rows.append(("11 passed + 1 ignored (TxtBusy2's case)", "PASS (11 passed in 1 of 1 repeats) run=11 ignored=1",
                     classify(r, ig, reports([(b, n, "pass") for b, n in eleven] + [("omp-shell", "a::slow", "skip")]), 1)))
        r, ig = lst([], [("omp-shell", "a::x"), ("omp-shell", "a::y")])
        rows.append(("only ignored tests", "UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored=2",
                     classify(r, ig, reports([]), 1)))
        r, ig = lst([], [], [("omp-shell", "b::other")])
        rows.append(("matches nothing (a blind spot)", "UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored=0",
                     classify(r, ig, reports([]), 1)))
        two = [("omp-shell", "a::x"), ("omp-shell", "a::y")]
        r, ig = lst(two)
        rows.append(("a selected test failed", "FAIL (1 failed: omp-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")]), 1)))
        rows.append(("a selected test ran past the time bound", "TIMEOUT (1 past the time bound: omp-shell a::y) run=2 ignored=0",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "timeout")]), 1)))
        rt, igt = lst([("omp-shell", "a::waits_for_a_timeout")])
        rows.append(("a failed test whose name holds 'timeout' is FAIL, not TIMEOUT",
                     "FAIL (1 failed: omp-shell a::waits_for_a_timeout)",
                     classify(rt, igt, reports([("omp-shell", "a::waits_for_a_timeout", "fail")]), 1)))
        rows.append(("failed once, passed on the nextest retry", "FLAKY (1 passed only on a retry: omp-shell a::x)",
                     classify(r, ig, reports([("omp-shell", "a::x", "flaky"), ("omp-shell", "a::y", "pass")]), 1)))
        rows.append(("no report for a repeat (a crash, a failed build)", "UNKNOWN (no JUnit report for repeat 2)",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")], None), 2)))
        rows.append(("a selected test missing from the report (counts do not add up)", "UNKNOWN (1 tests missing",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass")]), 1)))
        rows.append(("a test that could not start", "UNKNOWN (1 tests missing from a report or not started: omp-shell a::y)",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "error")]), 1)))
        rows.append(("a test nextest failed for leaked handles", "FAIL (1 failed: omp-shell a::y)",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "leak")]), 1)))
        rows.append(("a test the list did not select in the report", "UNKNOWN (the reports hold 1 tests",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass"), ("omp-shell", "c::z", "pass")]), 1)))
        rows.append(("ignored tests outside the filter in the report are not counted", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass"), ("omp-shell", "z::ign", "skip")]), 1)))
        rows.append(("no test list (no archive, the leg did not run)", "UNKNOWN (no test list",
                     classify(set(), set(), {}, 1, listed=False)))
        # A leg the deadline stopped inside its second repeat: the stopped test (an abort, which
        # nextest writes as a failure) must not read FAIL, here or in the head-only list.
        leg = Path(d) / "cut"
        leg.mkdir()
        (leg / "meta.env").write_text("list_exit=0\ncancelled=deadline\n", encoding="utf-8")
        (leg / "list.json").write_text(json.dumps({"rust-suites": {"omp-shell": {"testcases": {
            n: {"ignored": False, "filter-match": {"status": "matches"}} for _, n in two}}}}), encoding="utf-8")
        (leg / "junit.xml").write_bytes(_junit([[("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")],
                                                [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")]]))
        rc, igc, repc, cutc, _, _ = leg_results(leg, 0, 2)
        line, tests = classify(rc, igc, repc, 2, True, cutc)
        rows.append(("a leg its deadline stopped in repeat 2", "UNKNOWN (cut short by the leg's deadline after 1 of 2", (line, tests)))
        rows.append(("  the test it stopped is not a FAIL", "UNKNOWN 1/2",
                     (f"{tests[('omp-shell', 'a::y')]['verdict']} {tests[('omp-shell', 'a::y')]['passed']}/2", None)))
        (leg / "junit.xml").write_bytes(_junit([[("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")],
                                                [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")]]))
        rows.append(("a failure in a finished repeat of a cut leg stands", "FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (cut short",
                     classify(*leg_results(leg, 0, 2)[:3], 2, True, True)))
        # A stress run of 3: one JUnit report, suites named @stress-0..2, repeat 2 fails.
        f = Path(d) / "stress.xml"
        f.write_bytes(_junit([
            [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")],
            [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")],
            [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")],
        ]))
        runs = junit_runs(f)
        line, tests = classify(r, ig, {s + 1: runs.get(s) for s in range(3)}, 3)
        rows.append(("stress run of 3, one failed: FAIL", "FAIL (1 failed: omp-shell a::y) run=2 ignored=0", (line, tests)))
        per = tests[("omp-shell", "a::y")]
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
    """Partitions of one group: disjoint lists read as one; a shared test is UNKNOWN; a partition
    with no report or no test list leaves its tests UNKNOWN and the group never PASS, and a
    failure beside it stands; a missing leg whose job never got a runner says so."""
    rows = []
    with tempfile.TemporaryDirectory() as d:
        def leg(n, part, tests, kinds=None):
            f = Path(d) / f"pc-results-macos-head-user-{n}"
            f.mkdir(exist_ok=True)
            (f / "meta.env").write_text(f"platform=macos\ntree=head\nwho=user\nleg={n}\noffset=0\ncount=1\n"
                                        f"partition={part}/2\nlist_exit=0\n", encoding="utf-8")
            (f / "list.json").write_text(json.dumps({"rust-suites": {"omp-shell": {"testcases": {
                t: {"ignored": False, "filter-match": {"status": "matches"}} for t in tests}}}}), encoding="utf-8")
            if kinds is not None:
                (f / "junit.xml").write_bytes(_junit([[("omp-shell", t, k) for t, k in zip(tests, kinds)]]))
            return gone(n, part)

        def gone(n, part, offset=0):
            """A leg that left no folder."""
            return {"platform": "macos", "tree": "head", "who": "user", "leg": n, "offset": offset, "count": 1,
                    "partition": part, "partitions": 2}

        tests = {}

        def verdict(members, no_runner=frozenset(), repeat=1):
            r, ig, reps, listed, cut, notes, unlisted, gaps, _, _ = group_results(
                d, "macos", "head", "user", members, repeat, defaultdict(set), no_runner)
            line, got = classify(r, ig, reps, repeat, listed, cut, unlisted, gaps)
            tests.clear()
            tests.update(got)
            return line + (" (" + "; ".join(notes) + ")" if notes else "")

        a, b = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"]), leg(2, 2, ["b::z"], ["fail"])
        rows.append(("two partitions, one failure", "FAIL (1 failed: omp-shell b::z) run=3", verdict([a, b])))
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("two partitions, all passed", "PASS (3 passed in 1 of 1 repeats) run=3", verdict([a, b])))
        b = leg(2, 2, ["a::y", "b::z"], ["pass", "pass"])
        rows.append(("partitions that share a test", "UNKNOWN (no test list", verdict([a, b])))
        b = leg(2, 2, ["b::z"])
        (Path(d) / "pc-results-macos-head-user-2" / "junit.xml").unlink()
        rows.append(("a partition with no report", "UNKNOWN (no JUnit report for repeat 1)", verdict([a, b])))
        failing = leg(3, 1, ["a::x", "a::y"], ["pass", "fail"])
        rows.append(("a partition with no report beside a failing one: the failure stands",
                     "FAIL (1 failed: omp-shell a::y) run=3 ignored=0 (no JUnit report for repeat 1)", verdict([failing, b])))
        # The jobs API's answer for the run, one job per line (the report job's "The run's jobs").
        jobs = Path(d) / "jobs.jsonl"
        jobs.write_text("\n".join(json.dumps(j) for j in [
            {"name": "platforms / macos / test head user 4", "runner_id": 0},
            {"name": "macos / test head user 6", "runner_id": 1002219984},
            {"name": "platforms / ubuntu", "runner_id": None},
        ]) + "\nnot json\n", encoding="utf-8")
        no_runner = jobs_without_runner(jobs)
        rows.append(("the run's jobs: only runner_id 0 is a job that never got a runner", "macos / test head user 4",
                     ", ".join(sorted(no_runner))))
        rows.append(("a missing partition beside a failing one: the failure stands, the partition is UNKNOWN",
                     "FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (no test list for partition 2 of 2: its tests are UNKNOWN) "
                     "(leg 6: no results (the leg failed early, or the scan refused its logs))",
                     verdict([failing, gone(6, 2)], no_runner)))
        rows.append(("  the failure is a test row", "FAIL 0/1",
                     f"{tests[('omp-shell', 'a::y')]['verdict']} {tests[('omp-shell', 'a::y')]['passed']}/1"))
        rows.append(("a missing partition beside a timeout: the timeout stands",
                     "TIMEOUT (1 past the time bound: omp-shell a::y) run=2 ignored=0 (no test list for partition 2 of 2",
                     verdict([leg(5, 1, ["a::x", "a::y"], ["pass", "timeout"]), gone(6, 2)])))
        passing = leg(5, 1, ["a::x", "a::y"], ["pass", "pass"])
        rows.append(("a missing partition beside a passing one: UNKNOWN, never PASS",
                     "UNKNOWN (no test list for partition 2 of 2: its tests are UNKNOWN) run=2 ignored=0 "
                     "(leg 6: no results (the leg failed early, or the scan refused its logs))",
                     verdict([passing, gone(6, 2)], no_runner)))
        rows.append(("a missing partition whose job never got a runner",
                     "UNKNOWN (no test list for partition 2 of 2: its tests are UNKNOWN) run=2 ignored=0 "
                     "(leg 4: the job never got a runner)", verdict([passing, gone(4, 2)], no_runner)))
        rows.append(("every partition missing: no test list",
                     "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=? "
                     "(leg 4: the job never got a runner; leg 6: no results", verdict([gone(4, 1), gone(6, 2)], no_runner)))
        rows.append(("a missing leg of a partition split over two legs: the other leg's failure stands",
                     "FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (no JUnit report for repeat 2) (leg 7: no results",
                     verdict([failing, gone(7, 1, offset=1)], repeat=2)))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got.startswith(want) else 'MISMATCH'} partitions: {name}: {got}")
        bad |= not got.startswith(want)
    return int(bad)


def passes_selftest():
    """passes.json: each test's kept output (stdout, then stderr) of exactly the passing attempts
    classify counted, so its count is the test's `passed`."""
    rows = []

    def case(name, kind, out="", err="", tried=""):
        """One nextest <testcase> of omp-shell. kind pass|fail|flaky; a flaky case's failed attempt
        keeps its own output in its <flakyFailure> (tried), the passing attempt's is the case's own."""
        own = (f"<system-out>{out}</system-out>" if out else "") + (f"<system-err>{err}</system-err>" if err else "")
        inner = {"fail": '<failure type="test failure with exit code 101"/>',
                 "flaky": f'<flakyFailure type="test failure with exit code 101"><system-out>{tried}</system-out></flakyFailure>'}
        return f'<testcase classname="omp-shell" name="{name}">{inner.get(kind, "")}{own}</testcase>'

    def junit(*runs):
        return "<testsuites>" + "".join(
            f'<testsuite name="omp-shell{f"@stress-{i}" if len(runs) > 1 else ""}">{"".join(r)}</testsuite>'
            for i, r in enumerate(runs)) + "</testsuites>"

    with tempfile.TemporaryDirectory() as d:
        def leg(n, part, tests, xml, count=1, parts=1, meta=""):
            """Leg n of the plan, partition part of parts, its repeats 1 to count; its meta.env as leg.sh
            writes it, with meta's lines."""
            f = Path(d) / f"pc-results-macos-head-user-{n}"
            f.mkdir(exist_ok=True)
            (f / "meta.env").write_text(f"platform=macos\ntree=head\nwho=user\nleg={n}\noffset=0\ncount={count}\n"
                                        f"partition={part}/{parts}\nlist_exit=0\n{meta}", encoding="utf-8")
            (f / "list.json").write_text(json.dumps({"rust-suites": {"omp-shell": {"testcases": {
                t: {"ignored": False, "filter-match": {"status": "matches"}} for t in tests}}}}), encoding="utf-8")
            (f / "junit.xml").write_text(xml, encoding="utf-8")
            return {"platform": "macos", "tree": "head", "who": "user", "leg": n, "offset": 0, "count": count,
                    "partition": part, "partitions": parts}

        def outputs(members, repeat):
            r, ig, reps, listed, cut, _, unlisted, gaps, _, outs = group_results(d, "macos", "head", "user", members, repeat,
                                                                                  defaultdict(set))
            return {k[1]: (t["passed"], t["outputs"])
                    for k, t in classify(r, ig, reps, repeat, listed, cut, unlisted, gaps, outs)[1].items()}

        # A flaky test: the case's own output is its last attempt, the one that passed; the failed
        # attempt's output (inside <flakyFailure>) is no passing attempt. stdout, then stderr, each
        # on its own lines, so a line that starts stderr stays a line's start.
        a = leg(1, 1, ["a::x"], junit([case("a::x", "flaky", "running 1 test\nprogress", "skipped: no tty\n", "FAILED TRY\n")]))
        rows.append(("a flaky test: its last attempt, stdout then stderr; not its failed attempt",
                     (1, ["running 1 test\nprogress\nskipped: no tty\n"]), outputs([a], 1)["a::x"]))
        # A leg the deadline cut in its second repeat: the repeat it stopped is no repeat, so its
        # output is not a passing attempt either.
        a = leg(1, 1, ["a::x"], junit([case("a::x", "pass", "rep 1\n")], [case("a::x", "pass", "rep 2\n")]), 2,
                meta="cancelled=deadline\n")
        rows.append(("a cut repeat left out", (1, ["rep 1\n"]), outputs([a], 2)["a::x"]))
        # Two partitions of one group: each test's output comes from the partition that ran it.
        a = leg(1, 1, ["a::x"], junit([case("a::x", "pass", "from 1\n")]), parts=2)
        b = leg(2, 2, ["b::z"], junit([case("b::z", "pass", "from 2\n")]), parts=2)
        got = outputs([a, b], 1)
        rows.append(("two partitions merged", {"a::x": (1, ["from 1\n"]), "b::z": (1, ["from 2\n"])}, got))
        for f in Path(d).iterdir():
            for g in f.iterdir():
                g.unlink()
            f.rmdir()
        # The report end to end: a stress run of 3 whose a::y fails in repeat 2 and passes on a retry
        # in repeat 3. passes.json holds as many outputs per test as tests.tsv's `passed`, each from
        # the repeat it counted; a pass with no kept output is "", never left out.
        stress = leg(1, 1, ["a::x", "a::y"], junit([case("a::x", "pass", "x1\n"), case("a::y", "pass", "y1\n")],
                                                   [case("a::x", "pass"), case("a::y", "fail", "y2\n")],
                                                   [case("a::x", "pass", "x3\n"), case("a::y", "flaky", "y3\n", tried="y3 failed\n")]), 3)
        env = {"PC_REPEAT": "3", "PC_LEGS": "1", "PC_BUILDS_JSON": "[]", "PC_HEAD": "h", "PC_CRATES": "omp-shell", "PC_FILTER": "all()",
               "PC_RETRIES": "1", "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_LEGS_JSON": json.dumps([stress])}
        kept = {k: os.environ.get(k) for k in env}
        os.environ.update(env)
        try:
            with open(os.devnull, "w") as null, contextlib.redirect_stdout(null):
                report(d, d, Path(d) / "out")
        finally:
            for k, v in kept.items():
                os.environ.pop(k) if v is None else os.environ.__setitem__(k, v)
        tsv = [l.split("\t") for l in (Path(d) / "out" / "tests.tsv").read_text(encoding="utf-8").splitlines()[1:]]
        passes = json.loads((Path(d) / "out" / "passes.json").read_text(encoding="utf-8"))
        rows.append(("a 3-repeat stress run: as many outputs as `passed`, each its repeat's",
                     [("a::x", "3/3", ["x1\n", "", "x3\n"]), ("a::y", "2/3", ["y1\n", "y3\n"])],
                     [(r[4], r[6], next((p["outputs"] for p in passes if (p["platform"], p["tree"], p["user"], p["binary"], p["test"])
                                         == tuple(r[:5])), None)) for r in tsv]))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got == want else 'MISMATCH'} passes: {name}: {got!r}")
        bad |= got != want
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


def image_selftest():
    """The run's conclusion when GitHub serves a platform's runner on more than one image during
    it: the change is always shown; it decides no verdict that reads one tree's own tests, and a
    plant's catch counts only on a test that ran on one recorded image at head and at the plant."""
    import contextlib
    import io
    import subprocess

    head, base, plant_tree = "h" * 40, "b" * 40, "p" * 40
    old, new = "win25-vs2026/20261207.335.1", "win25-vs2026/20261213.340.1"

    def run(build_image, legs, plant=False, crlf=False, build_extra="", plant_exit="0", base_extra=None):
        """legs: (tree, image or None for no image line, the kind of its one test or {test: kind},
        and optionally its partition, more meta.env text and {field: value} for the fields leg.sh
        writes, None dropping one, or the whole meta.env text instead) each; build_extra: more build.env
        text; plant_exit: the head build's plant_exit (None: no such line); base_extra: with a
        base build, more text for its record. Records are written byte for byte (a lone surrogate
        is the byte it escapes), with CRLF line ends when crlf. (exit, summary.md followed by
        verdicts.tsv) of report()."""
        def record(path, text):
            path.write_bytes((text.replace("\n", "\r\n") if crlf else text).encode("utf-8", "surrogateescape"))

        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            build = root / "builds" / "pc-build-windows-head"
            build.mkdir(parents=True)
            kv = {"exit": "0", "sha": head, "image": build_image, "seconds": "1", "rustc": "x"}
            if plant:
                kv |= {"plant_tree": plant_tree} | ({} if plant_exit is None else {"plant_exit": plant_exit})
            record(build / "build.env", "".join(f"{k}={v}\n" for k, v in kv.items()) + build_extra)
            builds = [{"platform": "windows", "tree": "head"}]
            if base_extra is not None:
                (root / "builds" / "pc-build-windows-base").mkdir()
                record(root / "builds" / "pc-build-windows-base" / "build.env",
                       f"exit=0\nsha={base}\nimage={build_image}\nseconds=1\nrustc=x\n" + base_extra)
                builds.append({"platform": "windows", "tree": "base"})
            parts = max(leg[3] if len(leg) > 3 else 1 for leg in legs)
            members = []
            for n, (tree, image, kinds, *rest) in enumerate(legs, 1):
                kinds = kinds if isinstance(kinds, dict) else {"t::one": kinds}
                f = root / "results" / f"pc-results-windows-{tree}-user-{n}"
                f.mkdir(parents=True)
                # The fields leg.sh writes, then any the row changes (None: not written), then more text.
                fields = {"platform": "windows", "tree": tree, "who": "user", "leg": str(n), "offset": "0",
                          "count": "1", "partition": f"{rest[0] if rest else 1}/{parts}", "list_exit": "0",
                          "image": image}
                if len(rest) > 2 and isinstance(rest[2], str):
                    record(f / "meta.env", rest[2])  # a whole record, as another writer gave it
                else:
                    fields |= rest[2] if len(rest) > 2 else {}
                    record(f / "meta.env", "".join(f"{k}={v}\n" for k, v in fields.items() if v is not None)
                           + (rest[1] if len(rest) > 1 else ""))
                (f / "list.json").write_text(json.dumps({"rust-suites": {"omp-shell": {"testcases": {
                    t: {"ignored": False, "filter-match": {"status": "matches"}} for t in kinds}}}}), encoding="utf-8")
                (f / "junit.xml").write_bytes(_junit([[("omp-shell", t, k) for t, k in kinds.items()]]))
                members.append({"platform": "windows", "tree": tree, "who": "user", "leg": n, "offset": 0, "count": 1,
                                "partition": rest[0] if rest else 1, "partitions": parts})
            env = {"PC_REPEAT": "1", "PC_LEGS_JSON": json.dumps(members), "PC_HEAD": head,
                   "PC_BUILDS_JSON": json.dumps(builds),
                   "PC_CRATES": "omp-shell", "PC_FILTER": "all()", "PC_LEGS": "1", "PC_RETRIES": "0",
                   "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false", "PC_FLAKY_PASSES": "false",
                   "PC_BASE": base if base_extra is not None else "",
                   "PC_PLANT": "x" * 40 if plant else "", "PC_PLANT_TREE": plant_tree if plant else ""}
            saved = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    code = report(root / "results", root / "builds", root / "out")
            finally:
                for k, v in saved.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
            return code, ((root / "out" / "summary.md").read_text(encoding="utf-8") + "\n--- verdicts.tsv\n"
                          + (root / "out" / "verdicts.tsv").read_text(encoding="utf-8"))

    shown = "## The runner image changed inside one platform"
    unknown = "## Runner image records that name no full image"
    unset_version, unset_both = "win25-vs2026/?", "?/?"
    no_version, no_name = "win25-vs2026/", "/20261213.340.1"
    rows = [
        # name, (exit, every text the summary must hold, none it may hold)
        ("one image, every verdict PASS", run(new, [("head", new, "pass")]),
         0, ["Run conclusion: PASS"], [shown]),
        ("built on one image, tested on another, every verdict PASS", run(old, [("head", new, "pass")]),
         0, ["Run conclusion: PASS", shown, old, new], ["see the comparisons"]),
        ("built on one image, tested on another, a test failed", run(old, [("head", new, "fail")]),
         1, ["Run conclusion: not PASS (see the verdicts above).", shown], ["comparisons"]),
        ("built on one image, tested on another, a test timed out", run(old, [("head", new, "timeout")]),
         1, ["Run conclusion: not PASS", shown], []),
        ("built on one image, tested on another, a test passed only on a retry", run(old, [("head", new, "flaky")]),
         1, ["Run conclusion: not PASS", shown], []),
        ("a plant caught with head and plant on one image (the build on another)",
         run(old, [("head", new, "pass"), ("plant", new, "fail")], plant=True),
         0, ["PLANT CAUGHT", "every plant was caught", shown, "see the comparisons"], []),
        ("a plant 'caught' with head and plant on different images",
         run(old, [("head", old, "pass"), ("plant", new, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {old} and the plant on {new};",
             "Run conclusion: not PASS (see the verdicts and comparisons above).", shown],
         ["PLANT CAUGHT"]),
        ("a plant 'caught' whose plant leg recorded no image",
         run(old, [("head", new, "pass"), ("plant", None, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {new} and the plant on ?;", "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a plant 'caught' whose head leg recorded no image",
         run(old, [("head", None, "pass"), ("plant", new, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on ? and the plant on {new};", "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a plant 'caught' where both legs recorded no image version (leg.sh's `?`)",
         run(unset_version, [("head", unset_version, "pass"), ("plant", unset_version, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {unset_version} and the plant on {unset_version};",
             "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a plant 'caught' where both legs recorded no image at all (`?/?`)",
         run(unset_both, [("head", unset_both, "pass"), ("plant", unset_both, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {unset_both} and the plant on {unset_both};",
             "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a plant 'caught' where both legs recorded an image with no version",
         run(new, [("head", no_version, "pass"), ("plant", no_version, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {no_version} and the plant on {no_version};",
             "Run conclusion: not PASS", unknown], ["PLANT CAUGHT"]),
        ("a plant 'caught' where both legs recorded an image with no name",
         run(new, [("head", no_name, "pass"), ("plant", no_name, "fail")], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {no_name} and the plant on {no_name};",
             "Run conclusion: not PASS", unknown], ["PLANT CAUGHT"]),
        ("one full image and a record with no version, every verdict PASS",
         run(new, [("head", unset_version, "pass")]),
         0, ["Run conclusion: PASS", unknown, f"- windows: `{unset_version}`."], [shown]),
        ("two full images and a record with no version, every verdict PASS",
         run(new, [("head", old, {"t::x": "pass"}, 1), ("head", unset_version, {"t::y": "pass"}, 2)]),
         0, ["Run conclusion: PASS", f"- windows: {old}, {new}. The trees", unknown,
             f"- windows: `{unset_version}`."], []),
        ("a plant caught on one image while another partition passed on another",
         run(new, [("head", old, {"t::x": "pass"}, 1), ("head", new, {"t::y": "pass"}, 2),
                   ("plant", old, {"t::x": "fail"}, 1), ("plant", new, {"t::y": "pass"}, 2)], plant=True),
         0, ["PLANT CAUGHT by 1 test(s)", "`omp-shell t::x`", "every plant was caught", shown], ["PLANT UNKNOWN"]),
        ("a plant caught by one test on one image, another failing test split across images",
         run(new, [("head", old, {"t::x": "pass"}, 1), ("head", old, {"t::z": "pass"}, 2),
                   ("plant", old, {"t::x": "fail"}, 1), ("plant", new, {"t::z": "fail"}, 2)], plant=True),
         0, ["PLANT CAUGHT by 1 test(s)", "`omp-shell t::x`", "1 more", "every plant was caught"],
         ["PLANT UNKNOWN", "`omp-shell t::z`"]),
        ("a plant 'caught' only across images while another partition passed on one",
         run(new, [("head", old, {"t::x": "pass"}, 1), ("head", old, {"t::y": "pass"}, 2),
                   ("plant", new, {"t::x": "fail"}, 1), ("plant", old, {"t::y": "pass"}, 2)], plant=True),
         1, [f"PLANT UNKNOWN: head ran on {old} and the plant on {new};", "Run conclusion: not PASS"],
         ["PLANT CAUGHT"]),
    ]
    # Records that are no image in the grammar (IMAGE), whatever their shape: no comparison counts on
    # one, and it is listed apart from the images, never as a second image.
    rows += [(f"a plant 'caught' where both legs recorded the malformed image {record!r}",
              run(new, [("head", record, "pass"), ("plant", record, "fail")], plant=True),
              1, [f"PLANT UNKNOWN: head ran on {record} and the plant on {record};", "Run conclusion: not PASS",
                  unknown, f"- windows: `{record}`."], ["PLANT CAUGHT", shown])
             for record in ("win25-vs2026//", "a/b/c", "win25-vs2026/2026121a.340.1", "../1")]
    rows.append(("an empty build image record (a failed pc.py image), every verdict PASS",
                 run("", [("head", new, "pass")]),
                 0, ["Run conclusion: PASS", unknown, "- windows: `?`.", "| 1 | - | ? | x |"], [shown]))
    # A record is ASCII KEY=VALUE lines, read byte for byte: each line ends in LF, one CR is allowed
    # just before it (CRLF), the key is letters, digits and _, the value empty or printable ASCII
    # with no blank at either end, no key twice, `cancelled` only `deadline`. Anything else makes
    # the record malformed, never an absent value: its leg or build reads UNKNOWN.
    caught_pair = [("head", new, "pass"), ("plant", new, "fail")]
    for name, legs, says in (
            ("where both legs' images have blanks around them",
             [("head", f" {new} ", "pass"), ("plant", f" {new} ", "fail")], "the value of image"),
            ("whose plant image has a trailing blank", [("head", new, "pass"), ("plant", new + " ", "fail")],
             "the value of image"),
            ("whose plant image ends in a vertical tab", [("head", new, "pass"), ("plant", new + "\v", "fail")],
             "the value of image"),
            ("whose plant image has an extra CR before its CRLF", [("head", new, "pass"), ("plant", new + "\r\r", "fail")],
             "the value of image"),
            ("whose plant meta.env has a line with no `=`", [("head", new, "pass"), ("plant", new, "fail", 1, "junk\n")],
             "is not KEY=VALUE"),
            ("whose plant meta.env gives its image twice", [("head", new, "pass"), ("plant", old, "fail", 1, f"image={new}\n")],
             "image is given twice"),
            ("whose plant meta.env holds a byte that is no UTF-8", [("head", new, "pass"), ("plant", new, "fail", 1, "note=\udcff\n")],
             "the value of note"),
            ("whose plant image line ends in a CR with no LF after it",
             [("head", new, "pass"), ("plant", None, "fail", 1, f"image={new}\r")], "does not end in LF"),
            ("whose plant meta.env ends with no LF", [("head", new, "pass"), ("plant", None, "fail", 1, f"image={new}")],
             "does not end in LF"),
            ("whose plant meta.env has a blank line", [("head", new, "pass"), ("plant", new, "fail", 1, "\n")],
             "is blank"),
            ("whose plant note hides a second image behind a line separator",
             [("head", new, "pass"), ("plant", new, "fail", 1, f"note=x\u2028image={old}\n")], "the value of note"),
            ("whose plant meta.env has a key with a dash", [("head", new, "pass"), ("plant", new, "fail", 1, "a-b=1\n")],
             "is not KEY=VALUE")):
        rows.append((f"a plant 'caught' {name}", run(old, legs, plant=True),
                     1, ["PLANT UNKNOWN", "meta.env is malformed", says, "Run conclusion: not PASS"], ["PLANT CAUGHT"]))
    rows += [
        ("a cut leg whose deadline marker has a trailing blank, its one repeat passed",
         run(new, [("head", new, "pass", 1, "cancelled=deadline \n")]),
         1, ["| windows | head | user | UNKNOWN", "meta.env is malformed", "the value of cancelled",
             "Run conclusion: not PASS"], ["Run conclusion: PASS"]),
    ]
    for name, extra in (("a line separator and another key after the deadline marker", "cancelled=deadline\u2028x=1\n"),
                        ("a deadline marker behind a line separator in a note", "note=a\u2028cancelled=deadline\n"),
                        ("a zero-width space after the deadline marker", "cancelled=deadline\u200b\n"),
                        ("a deadline marker of another word", "cancelled=yes\n")):
        rows.append((f"a leg with {name}, its one repeat passed", run(new, [("head", new, "pass", 1, extra)]),
                     1, ["| windows | head | user | UNKNOWN", "meta.env is malformed", "Run conclusion: not PASS"],
                     ["Run conclusion: PASS"]))
    rows += [
        ("a build record whose image ends in a vertical tab, every verdict PASS",
         run(new + "\v", [("head", new, "pass")]),
         1, ["build record is malformed", "the value of image", "Run conclusion: not PASS"], ["Run conclusion: PASS"]),
        ("a build record with a tab in another value, every leg passed: the verdict file reads UNKNOWN",
         run(new, [("head", new, "pass")], build_extra="nextest=left\tright\n"),
         1, ["build record is malformed", "the value of nextest", "windows\thead\tuser\tUNKNOWN"],
         ["windows\thead\tuser\tPASS", "Run conclusion: PASS"]),
        ("a plant 'caught' where the head leg's record is malformed",
         run(old, [("head", new, "pass", 1, "junk\n"), ("plant", new, "fail")], plant=True),
         1, ["PLANT UNKNOWN", "meta.env is malformed", "Run conclusion: not PASS"], ["PLANT CAUGHT", "PLANT NOT CAUGHT"]),
        ("a plant 'caught' whose head build records the planted tree and no plant_exit",
         run(old, caught_pair, plant=True, plant_exit=None),
         1, ["PLANT UNKNOWN", "windows\tplant\tuser\tUNKNOWN", "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a plant 'caught' whose head build records an empty plant_exit",
         run(old, caught_pair, plant=True, plant_exit=""),
         1, ["PLANT UNKNOWN", "windows\tplant\tuser\tUNKNOWN", "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a head failure against a base whose build record is malformed",
         run(new, [("head", new, "fail"), ("base", new, "pass")], base_extra="nextest=a\tb\n"),
         1, ["base build is unusable", "head-only failures (fail at head, pass at base): UNKNOWN"],
         ["pass at base): 1"]),
        ("a head failure against a base that passed (the comparison's control)",
         run(new, [("head", new, "fail"), ("base", new, "pass")], base_extra=""),
         1, ["head-only failures (fail at head, pass at base): 1"], ["UNKNOWN"]),
        ("a plant caught where every record ends its lines in CRLF",
         run(old, caught_pair, plant=True, crlf=True),
         0, ["PLANT CAUGHT", "every plant was caught"], ["malformed"]),
    ]
    # Each field of a leg's record that the plan also gives must be the plan's, exactly: a leg whose
    # record names another offset, count, partition or leg reads UNKNOWN naming the field.
    for field, value in (("offset", "bogus"), ("offset", None), ("count", "0"), ("count", "-1"), ("count", "+1"),
                         ("count", "01"), ("count", "1_0"), ("count", None), ("partition", "2/1"), ("leg", "2")):
        rows.append((f"every verdict PASS on two images, a leg recording {field}={value!r}",
                     run(old, [("head", new, "pass", 1, "", {field: value})]),
                     1, ["| windows | head | user | UNKNOWN", f"meta.env's {field} is", "windows\thead\tuser\tUNKNOWN"],
                     ["Run conclusion: PASS"]))
    # The other writer of a leg record: the workflow's macOS bash 5 check, which stops a leg that has
    # no bash 5. The record its own lines write (taken from the workflow as they stand) must carry
    # the plan's fields, so the leg reads UNKNOWN with that check's reason, not as a stranger's record.
    flow = Path(__file__).resolve().parents[1] / "workflows" / "platform-checks-platform.yml"
    try:
        m = re.search(r"\{\n((?:[ \t]*echo [^\n]*\n)+)[ \t]*\} > \"\$PC/results/meta\.env\"", flow.read_text(encoding="utf-8"))
    except OSError:
        m = None
    with tempfile.TemporaryDirectory() as d:
        (Path(d) / "results").mkdir()
        why = "bash on PATH is /bin/bash, not /opt/homebrew/bin/bash (the Homebrew install failed or was skipped)"
        subprocess.run(["bash", "-c", f"set -u\nwhy='{why}'\n{{\n{m.group(1) if m else ''}}} > \"$PC/results/meta.env\"\n"],
                       env={"PATH": os.environ.get("PATH", ""), "PC": d, "PC_PLATFORM": "windows", "PC_TREE": "head",
                            "PC_WHO": "user", "PC_LEG": "1", "PC_OFFSET": "0", "PC_COUNT": "1", "PC_PARTITION": "1",
                            "PC_PARTITIONS": "1"}, capture_output=True, text=True)
        stopped = (Path(d) / "results" / "meta.env").read_text(encoding="utf-8") if m else ""
    rows.append(("a leg the bash 5 check stopped, with the record that check's lines write",
                 run(new, [("head", new, "pass", 1, "", stopped)]),
                 1, ["| windows | head | user | UNKNOWN", "no bash 5 on this macOS leg: bash on PATH is /bin/bash",
                     "Run conclusion: not PASS"], ["meta.env's", "Run conclusion: PASS"]))
    bad = 0
    for name, (code, text), want, has, lacks in rows:
        missing = [s for s in has if s not in text] + [f"no {s!r}" for s in lacks if s in text]
        good = code == want and not missing
        print(f"{'OK      ' if good else 'MISMATCH'} image roll: {name}: exit {code} (want {want})"
              + (f"; missing {missing}" if missing else ""))
        bad |= not good
    # The writer: `pc.py image`, which leg.sh and build.sh run, records an image in full (IMAGE) or
    # marks each part it cannot vouch for `?`; it never writes a record of another shape.

    writer = [
        # (ImageOS, ImageVersion) as the runner sets them (None: unset), the record written
        (("win25-vs2026", "20261213.340.1"), "win25-vs2026/20261213.340.1"),
        (("macos15", "20261207.0585.1"), "macos15/20261207.0585.1"),
        (("ubuntu24", "20261129.29.1"), "ubuntu24/20261129.29.1"),
        ((None, None), "?/?"),
        (("", ""), "?/?"),
        (("win25-vs2026", "/"), "win25-vs2026/?"),
        (("a/b", "1"), "?/1"),
        (("macos15", "20261207.0585.1x"), "macos15/?"),
        (("win25 vs2026", "20261213..340"), "?/?"),
        (("..", "1"), "?/1"),
    ]
    for (name, version), want in writer:
        env = {k: v for k, v in os.environ.items() if k not in ("ImageOS", "ImageVersion")}
        env |= {k: v for k, v in (("ImageOS", name), ("ImageVersion", version)) if v is not None}
        r = subprocess.run([sys.executable, str(Path(__file__).resolve()), "image"], env=env,
                           capture_output=True, text=True)
        got = r.stdout.removesuffix("\n")
        good = r.returncode == 0 and got == want and full_image(got) == ("?" not in want)
        print(f"{'OK      ' if good else 'MISMATCH'} image record: ImageOS={name!r} ImageVersion={version!r}: "
              f"{got!r}, exit {r.returncode} (want {want!r}, exit 0)")
        bad |= not good
    # The shell writers: the image lines of leg.sh and build.sh, run as written with a stand-in for
    # pc.py, write the image only when pc.py exits 0; a failed or missing pc.py leaves the record empty.
    here = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as d:
        fake = Path(d) / "py"
        fake.write_text(f"#!/bin/sh\necho {new}\nexit \"$FAKE_EXIT\"\n", encoding="utf-8")
        fake.chmod(0o755)
        for script in ("leg.sh", "build.sh"):
            try:
                lines = [s.strip() for s in (here / script).read_text(encoding="utf-8").splitlines()
                         if s.strip().startswith(("image=$(", 'echo "image='))]
            except OSError as err:
                lines = [f"# cannot read {script}: {err}"]
            for case, extra, want in (("pc.py exits 0", {"PY": str(fake), "FAKE_EXIT": "0"}, f"image={new}"),
                                      ("pc.py exits 7", {"PY": str(fake), "FAKE_EXIT": "7"}, "image="),
                                      ("no PY", {}, "image=")):
                env = {"PATH": os.environ.get("PATH", ""), "GITHUB_WORKSPACE": d, **extra}
                r = subprocess.run(["bash", "-c", "set -uo pipefail\n" + "\n".join(lines)], env=env,
                                   capture_output=True, text=True)
                got = r.stdout.rstrip("\n")
                good = bool(lines) and got == want
                print(f"{'OK      ' if good else 'MISMATCH'} image writer: {script}, {case}: {got!r} (want {want!r})"
                      + ("" if lines else "; no image line found"))
                bad |= not good
    # `pc.py verdict DIR` on a leg whose meta.env is malformed, or whose offset or count is no whole
    # number, reads UNKNOWN and says why, and never stops on the number.
    for what, meta, says in (("a padded deadline marker", b"platform=windows\nlist_exit=0\ncancelled=deadline \n",
                              "meta.env is malformed"),
                             ("an empty count and a blank line", b"platform=windows\nlist_exit=0\ncount=\n\n",
                              "meta.env is malformed"),
                             ("an empty count", b"platform=windows\nlist_exit=0\noffset=0\ncount=\n", "not a whole number"),
                             ("a count of 0", b"platform=windows\nlist_exit=0\noffset=0\ncount=0\n", "not a whole number"),
                             ("a count of -1", b"platform=windows\nlist_exit=0\noffset=0\ncount=-1\n", "not a whole number"),
                             ("a count of +1", b"platform=windows\nlist_exit=0\noffset=0\ncount=+1\n", "not a whole number"),
                             ("a count of 01", b"platform=windows\nlist_exit=0\noffset=0\ncount=01\n", "not a whole number"),
                             ("a count of 1_0", b"platform=windows\nlist_exit=0\noffset=0\ncount=1_0\n", "not a whole number"),
                             ("no count", b"platform=windows\nlist_exit=0\noffset=0\n", "not a whole number"),
                             ("no offset", b"platform=windows\nlist_exit=0\ncount=1\n", "not a whole number")):
        with tempfile.TemporaryDirectory() as d:
            leg = Path(d)
            (leg / "meta.env").write_bytes(meta)
            (leg / "list.json").write_text(json.dumps({"rust-suites": {"omp-shell": {"testcases": {
                "t::one": {"ignored": False, "filter-match": {"status": "matches"}}}}}}), encoding="utf-8")
            (leg / "junit.xml").write_bytes(_junit([[("omp-shell", "t::one", "pass")]]))
            out = io.StringIO()
            try:
                with contextlib.redirect_stdout(out):
                    verdict(leg)
            except ValueError as err:
                out.write(f"stopped: {err!r}\n")
            got = (out.getvalue().splitlines() or [""])[0]
            good = got.startswith("UNKNOWN") and says in got
            print(f"{'OK      ' if good else 'MISMATCH'} image record: pc.py verdict on {what}: {got[:160]!r}")
            bad |= not good
    return int(bad)


def selftest():
    bad = classifier_selftest() | scope_selftest() | partition_selftest() | image_selftest() | passes_selftest()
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
    if cmd == "image" and len(argv) == 2:
        print(image_record(os.environ))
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
