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
                           junit.xml) by evaluate's own reading, then one line per test
  pc.py report RESULTS BUILDS OUT
                           the verdicts as markdown on stdout, plus OUT/summary.md,
                           OUT/verdicts.tsv, OUT/tests.tsv and OUT/passes.json (each test's
                           kept output of each passing attempt tests.tsv counts in `passed`);
                           exit 1 unless the run passed. Each is a view of evaluate, the one
                           reading of the raw artifacts by the plan; sc.py calls the same
                           evaluate on the same artifacts by its own plan, so nothing pc.py
                           derives is a decision input to it.
                           PC_JOBS (optional) names a file of the run's jobs as the REST API
                           lists them, one per line: a leg whose job never got a runner says so

Verdicts follow the PP109 classifier (scratch-pp109-run.sh), read from nextest's test list
and JUnit report instead of libtest's text. Per tree, platform and user, over every repeat:
  TIMEOUT  a test the filter selects ran past the per-test time bound and nextest ended it
           (nextest's own TIMEOUT status, with the test named)
  FAIL     a test the filter selects failed in some repeat
           A TIMEOUT or FAIL in what was read stands beside a repeat or a partition that left
           no result (a cut leg, a leg with no JUnit report, a partition with no test list),
           and its line names what is missing, and each reported test the list did not select
  UNKNOWN  the leg was cut short by its deadline (leg.sh stops nextest in time for it to write
           its report before the job limit) with no failure in the repeats it finished; the
           repeat it stopped is never counted
  UNKNOWN  a partition left no test list (each of its legs failed early, its scan refused its
           logs, or its job never got a runner) with no failure in the other partitions; its
           tests are not known, so they are not counted
  UNKNOWN  the filter selected no test that runs here (none, or only #[ignore] ones), no test
           list from any partition, a repeat with no JUnit report (build failed, crash, job
           ended), a selected test missing from a report, unable to start, or held twice in
           one repeat, a test list or JUnit report not of the shape the pinned nextest writes
           (a count, an element or case it never writes, a suite that is no repeat of its
           leg), a nextest exit its report does not explain, a reported test the list did
           not select
  FLAKY    every selected test passed in every repeat, some only on a nextest retry
  PASS     every selected test passed on its first try in every repeat, at least one ran;
           #[ignore] tests are counted apart, never as a pass or a failure
"""

import contextlib
import io
import json
import math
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
RUNNERS = {"macos": "macos-15", "ubuntu": "ubuntu-24.04"}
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


def matrix(platforms, repeat, legs, partitions, base, plant, as_root):
    """(builds, legs): the run's build and leg matrices, in RUNNERS' order. Each tree (head, base when BASE) is built
    once per platform; each tree (head, plant when PLANT, base) runs as each user (the runner's, and root on ubuntu
    when AS_ROOT) in PARTITIONS partitions of the selected tests (nextest --partition count:k/N), each partition every
    repeat, split over LEGS legs: leg k of L runs its share of the REPEAT repeats as one nextest stress run. The plan
    job's outputs and sc.py platforms' reading of a call are both this."""
    shares, offset = [], 0
    for k in range(1, legs + 1):
        count = repeat // legs + (1 if k <= repeat % legs else 0)
        shares.append((k, offset, count))
        offset += count
    builds, leg_rows = [], []
    for p in RUNNERS:
        if p not in platforms:
            continue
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
    return builds, leg_rows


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

    builds, leg_rows = matrix(platforms, repeat, legs, partitions, bool(base), bool(plant), as_root)
    if len(leg_rows) > MAX_LEGS:
        die(f"{len(leg_rows)} test legs; at most {MAX_LEGS}: lower legs or platforms")
    compact = {"separators": (",", ":")}
    for p in RUNNERS:
        print(f"builds_{p}={json.dumps([b for b in builds if b['platform'] == p], **compact)}")
        print(f"legs_{p}={json.dumps([l for l in leg_rows if l['platform'] == p], **compact)}")
    print(f"builds={json.dumps(builds, **compact)}")
    print(f"legs={json.dumps(leg_rows, **compact)}")
    print(f"called={str(called).lower()}")
    print(f"PLAN {len(builds)} build jobs, {len(leg_rows)} test legs; "
          + (f"called by {env.get('GITHUB_WORKFLOW_REF')}" if called else "a dispatch"), file=sys.stderr)


# ---------------------------------------------------------------- nextest results

# A count quick-junit writes on a JUnit report's root and suites: ASCII digits, at most 9.
COUNT = re.compile(r"[0-9]{1,9}")
JUNIT_COUNTS = ("tests", "failures", "errors", "skipped")
# A stress run's suite: `<binary id>@stress-<N>` (nextest-runner reporter/aggregator/junit.rs, SuiteKey).
STRESS_NAME = re.compile(r"(.+)@stress-(0|[1-9][0-9]{0,8})")
# The elements nextest writes in a <testcase>, and in a <testsuite> besides its cases.
CASE_TAGS = ("failure", "error", "skipped", "flakyFailure", "flakyError", "rerunFailure", "rerunError", "system-out",
             "system-err")
SUITE_TAGS = ("testcase", "properties", "system-out", "system-err")
# What quick-junit (0.8, nextest 0.9.151's; serialize.rs) writes inside an element of a <testsuite> or a <testcase>: a
# <properties> holds <property> elements, a retry element its <stackTrace>, <system-out> and <system-err>, at most one
# each; each of those, and every other element of a suite or case, holds text alone.
INNER_TAGS = {"properties": ("property",), **{t: ("stackTrace", "system-out", "system-err")
                                               for t in ("flakyFailure", "flakyError", "rerunFailure", "rerunError")}}
# The elements quick-junit (0.8, serialize.rs) writes text in: a status element's description (serialize_status), a
# retry element's description before its own elements (serialize_rerun), <stackTrace>, <system-out> and <system-err>
# (serialize_output). Every other text, and each text after an element (its tail), is indentation: whitespace.
TEXT_TAGS = ("failure", "error", "skipped", "flakyFailure", "flakyError", "rerunFailure", "rerunError", "stackTrace",
             "system-out", "system-err")
# The type nextest gives the <failure> of its flaky failure (a test that failed, then passed on a retry, with
# junit.flaky-fail-status = "failure"; nextest-runner reporter/aggregator/junit.rs), and no other <failure>.
FLAKY_FAIL_TYPE = "flaky failure"
# A status nextest's exit 100 answers (nextest-metadata exit_codes.rs: 100 when a test failed, 0 when every test
# passed, a pass on a retry too): a test that failed, timed out or could not start.
TERMINAL = ("FAIL", "TIMEOUT", "ERROR")
# nextest-metadata's test list (test_list.rs): a suite's status, and why a test does not match the filter.
SUITE_STATUSES = ("listed", "skipped", "skipped-default-filter")
MISMATCH_REASONS = ("not-benchmark", "ignored", "string", "expression", "partition", "rerun-already-passed",
                    "default-filter")


def case_message(element):
    """A failure element's message: its `message`, else its first two lines of text; at most 200 characters."""
    lines = [l.strip() for l in (element.text or "").split("\n") if l.strip()]
    return (element.get("message") or " ".join(lines[:2]))[:200]


def case_seconds(text):
    """A JUnit `time` as seconds, or 0.0 when it gives none: absent, not a number, not finite or below 0."""
    try:
        t = float(text or 0)
    except ValueError:
        return 0.0
    return t if math.isfinite(t) and t >= 0 else 0.0


def unique_keys(pairs):
    """json's object_pairs_hook: the object, or ValueError when it gives a key twice."""
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"the key {key!r} is given twice")
        out[key] = value
    return out


def list_sets(path):
    """(runnable, ignored, elsewhere, every, whole, flags): the test sets the filter selects (runnable; ignored, those it
    selects that are marked ignored, apart from runnable), those it leaves to another partition (filter-match mismatch, reason partition), every test the list names
    whatever its filter-match (the inventory: nextest lists each test of each binary it lists, the partition's and the
    others'), whether every suite is listed (a skipped suite names no test, so its binary's tests are not in
    every), and flags, {test: its ignored} for every test the list names whatever its filter-match (a test's own
    #[ignore], which every list of one build gives alike: group_read compares them), from
    `nextest list --run-ignored all --message-format json`,
    read as the pinned nextest writes it (nextest-metadata test_list.rs, TestListSummary): an object holding
    rust-build-meta (an object), test-count (a whole number) and rust-suites, an object whose each key is a binary id
    naming an object whose binary-id is that key, whose status is listed, skipped or skipped-default-filter (a skipped
    suite lists no test) and whose testcases is an object; each test case an object whose ignored is true or false and
    whose filter-match is {"status": "matches"} or {"status": "mismatch", "reason": <one of MISMATCH_REASONS>}; no
    object giving a key twice; and test-count the number of test cases of every suite, selected or not. Anything else
    is no list: ValueError naming what, as for text that is no JSON."""
    data = json.loads(Path(path).read_text(encoding="utf-8"), object_pairs_hook=unique_keys)

    def need(ok, what):
        if not ok:
            raise ValueError(f"the test list's {what}")

    need(isinstance(data, dict), "top level is no object")
    need(isinstance(data.get("rust-build-meta"), dict), "rust-build-meta is no object")
    count = data.get("test-count")
    need(type(count) is int and count >= 0, f"test-count is {count!r}, no whole number")
    suites = data.get("rust-suites")
    need(isinstance(suites, dict), "rust-suites is no object")
    runnable, ignored, elsewhere, named, flags, every = set(), set(), set(), set(), {}, 0
    for binary_id, suite in suites.items():
        need(isinstance(suite, dict) and suite.get("binary-id") == binary_id,
             f"suite {binary_id!r} is no object naming its binary id")
        need(suite.get("status") in SUITE_STATUSES, f"suite {binary_id!r} has the status {suite.get('status')!r}")
        cases = suite.get("testcases")
        need(isinstance(cases, dict), f"testcases of {binary_id!r} is no object")
        need(suite["status"] == "listed" or not cases, f"suite {binary_id!r} is {suite['status']} and lists tests")
        for name, case in cases.items():
            every += 1
            named.add((binary_id, name))
            need(isinstance(case, dict) and type(case.get("ignored")) is bool,
                 f"test case {name!r} of {binary_id!r} has no ignored of true or false")
            flags[(binary_id, name)] = case["ignored"]
            match = case.get("filter-match")
            need(match == {"status": "matches"} or (isinstance(match, dict) and set(match) == {"status", "reason"}
                                                     and match["status"] == "mismatch" and match["reason"] in MISMATCH_REASONS),
                 f"filter-match of {name!r} of {binary_id!r} is {match!r}")
            if match == {"status": "matches"}:
                (ignored if case["ignored"] else runnable).add((binary_id, name))
            elif match["reason"] == "partition":
                elsewhere.add((binary_id, name))
    need(count == every, f"test-count is {count}, and its suites list {every} tests")
    return runnable, ignored, elsewhere, named, all(s["status"] == "listed" for s in suites.values()), flags


def case_form(case):
    """(status, odd, history) of one <testcase>: its terminal result, odd "" for a terminal form nextest writes, and
    history "" for retry elements that match that result.

    PASS: no failure, error, skip or retry element. FLAKY: <flakyFailure>/<flakyError> elements alone (the failed
    attempts of a test that passed in the end). FAIL: one <failure>, beside the <rerunFailure>/<rerunError> of its failed
    retries or beside the <flakyFailure>/<flakyError> of nextest's flaky failure; or one <error> of a test nextest failed for
    leaked handles. TIMEOUT: a FAIL whose <failure>, or a retry of it, is of type `test timeout` (only nextest's `type`
    decides; the message, a panic line naming the test, never does). ERROR: one <error>, the test could not start, with
    its retries. SKIPPED: one <skipped>, which shows no pass. Any other set of status and retry elements (a retry
    element with no <failure> or <error> beside it, two failures, a failure beside a skip or an error, flaky attempts
    beside failed retries, an element nextest does not write in a case) makes no one terminal claim: ERROR, never a
    pass, and odd names its elements.

    Only those elements decide the result. A case's <system-out> and <system-err> hold its output, which junit_read
    checks apart, so a damaged wrapper never hides a failure. Its retries are checked apart too: nextest gives the
    <failure> of its flaky failure the type `flaky failure` (FLAKY_FAIL_TYPE; nextest-runner junit.rs) and writes that
    test's failed attempts as <flakyFailure>/<flakyError>, never <rerunFailure>/<rerunError>; each other <failure> it
    writes has the type of its first attempt's result, and no <flakyFailure> beside it. A <failure> whose type and
    retry elements do not match that (the type with no flaky attempt, or flaky attempts beside another type) keeps its
    result, and history names the mismatch: its retries are not read."""
    tags = [child.tag for child in case]
    n = {t: tags.count(t) for t in CASE_TAGS}
    flaky, rerun = n["flakyFailure"] + n["flakyError"], n["rerunFailure"] + n["rerunError"]
    types = [child.get("type") or "" for child in case if child.tag in ("failure", "rerunFailure", "error")]
    shape = "(" + ", ".join(f"<{t}>" for t in dict.fromkeys(tags) if t not in ("system-out", "system-err")) + ")"
    if any(t not in CASE_TAGS for t in tags):
        return "ERROR", shape, ""
    history = ""
    if n["skipped"]:
        ok, status = n["skipped"] == 1 and not (n["failure"] or n["error"] or flaky or rerun), "SKIPPED"
    elif n["failure"]:
        ok = n["failure"] == 1 and not n["error"] and not (flaky and rerun)
        status = "TIMEOUT" if TIMEOUT_TYPE in types else "FAIL"
        said = case.find("failure").get("type") or ""
        if ok and (said == FLAKY_FAIL_TYPE) != bool(flaky):
            history = (f"(a <failure> of type {said!r} with {flaky} <flakyFailure>/<flakyError>"
                       + (f" and {rerun} <rerunFailure>/<rerunError>" if rerun else "") + ")")
    elif n["error"]:
        ok, status = n["error"] == 1 and not flaky, "FAIL" if any(LEAK_FAIL in t for t in types) else "ERROR"
    else:
        ok, status = not rerun, "FLAKY" if flaky else "PASS"
    return (status, "", history) if ok else ("ERROR", shape, "")


def junit_read(path, count):
    """(cases, problems) of one leg's JUnit report, read whole as the pinned nextest writes it (nextest-runner
    reporter/aggregator/junit.rs through quick-junit): a <testsuites> root holding <testsuite> elements, each holding
    <testcase> elements (and the <properties>, <system-out> and <system-err> a suite may hold). A root of another
    element is no report: ValueError.

    Every suite is read before any repeat is chosen. A leg of one repeat (COUNT 1) is a plain run, whose suites are
    named by their binary id; a leg of more is a stress run, whose suites are `<binary id>@stress-<N>`, 0 <= N < COUNT;
    a case's classname is its suite's binary id. Each case is a dict: binary, test, sub (its sub-run, from 0; None for a
    case of a suite of another name, or of another binary than its suite, which is no repeat of the leg: problems names
    it and what failed in it), status, odd and retries_odd (case_form's status, odd and history), flaky (the number of
    <flakyFailure>/<flakyError>), flaky_fail (true for nextest's flaky failure: a FAIL whose <failure> is of
    FLAKY_FAIL_TYPE, beside its flaky attempts, retries_odd ""), rerun (the number of <rerunFailure>/<rerunError> beside a
    <failure> or <error>), first_failure (the message of the first failed attempt of a retried case), seconds, output
    (for a PASS or FLAKY case and a flaky_fail one, whose last attempt passed: its <system-out> then its <system-err>,
    each ending in a newline, the last attempt's output as nextest keeps a passing attempt's (nextest-runner junit.rs: a
    flaky test's last attempt succeeded, so its output is success output); None for any other case: a flaky case's
    failed attempts keep theirs inside their elements, which are not read), and duplicate (true for each case of a test
    the report holds more than once in one sub-run: which one stands is not known, so none does).

    A case's output is whole only as nextest writes it when it keeps output (junit.rs, set_execute_status_props): one
    <system-out> and one <system-err>, each of which may be empty. Any other count of them (one without the other, or
    either twice) is a junit-shape problem, and the output is None, not read: one channel that is left is not the whole
    output, as a skip marker on the other is not in it. Neither is None too (the leg kept no output). The case's status
    stands whatever its wrappers: they hold output, never its result. A case whose retries do not match its failure
    (case_form's history) is a junit-shape problem too: its status stands, and its retries are not read.

    problems also names each case of a shape nextest does not write, each count quick-junit writes (tests, failures,
    errors and skipped, on the root and on each suite) that is missing, no whole number in ASCII digits, or not what the
    element holds (quick-junit's TestSuite::add_test_case counts every case, those with a <failure>, with an <error>,
    with a <skipped>; Report::add_test_suite sums the suites into the root), each element nextest does not write
    where it stands (inside an element of a suite or a case too: INNER_TAGS; a suite's <properties>, <system-out> or
    <system-err> given more than once), each suite that is no repeat of the leg (one with no name, or with no case,
    too), a suite that holds no case, a suite name given twice, and each text quick-junit does not write (TEXT_TAGS:
    text in an element that holds only elements, or after an element, is read by no reader, so a skip line or a failure
    there is not read); it names every case of a suite of no repeat that did not pass or skip."""
    root = ET.parse(path).getroot()
    if root.tag != "testsuites":
        raise ValueError(f"its root is <{root.tag}>, not <testsuites>")
    cases, problems = [], []

    def label(el):
        return f"<{el.tag}{' ' + repr(el.get('name')) if el.get('name') else ''}>"

    # One pass over every element: text where quick-junit writes none (in an element that holds only elements, or after
    # an element) is read by no reader.
    for el in root.iter():
        if el.tag not in TEXT_TAGS and (el.text or "").strip():
            problems.append(("junit-shape", f"its JUnit report holds the text {el.text.strip()[:60]!r} in a {label(el)}, "
                                            "which quick-junit does not write"))
        for c in el:
            if (c.tail or "").strip():
                problems.append(("junit-shape", f"its JUnit report holds the text {c.tail.strip()[:60]!r} after a <{c.tag}> "
                                                f"in a {label(el)}, which quick-junit does not write"))

    def counted(el, held):
        for attr in JUNIT_COUNTS:
            said = el.get(attr)
            if said is None or not COUNT.fullmatch(said):
                problems.append(("junit-count", f"its JUnit report's {label(el)} gives {attr} as {said!r}, no whole number"))
            elif int(said) != held[attr]:
                problems.append(("junit-count", f"its JUnit report's {label(el)} declares {said} {attr} and holds "
                                                f"{held[attr]}"))

    def inner(el, where):
        """A junit-shape problem for each element inside EL (an element of a suite or of a case) that quick-junit does
        not write there (INNER_TAGS), that it writes there at most once and the report holds more often, or that holds
        elements itself: what it holds is not read."""
        allowed = INNER_TAGS.get(el.tag, ())
        tags = [c.tag for c in el]
        for c in el:
            if c.tag not in allowed or len(c) or (el.tag != "properties" and tags.count(c.tag) > 1):
                problems.append(("junit-shape", f"its JUnit report holds a <{c.tag}>{' holding elements' if len(c) else ''} "
                                                f"in a <{el.tag}> of {where}, which quick-junit does not write"))

    total = dict.fromkeys(JUNIT_COUNTS, 0)
    names = []
    for suite in root:
        if suite.tag != "testsuite":
            problems.append(("junit-shape", f"its JUnit report holds a <{suite.tag}> in its <testsuites>"))
            continue
        # nextest names each suite by its key (the binary id, @stress-N in a stress run), one suite per key.
        name = suite.get("name") or ""
        if name in names:
            problems.append(("junit-shape", f"its JUnit report holds <testsuite {name!r}> more than once, which nextest "
                                            "does not write"))
        names.append(name)
        m = STRESS_NAME.fullmatch(name)
        binary, sub = ((name, 0) if count == 1 and name and not m
                       else (m[1], int(m[2])) if count > 1 and m and int(m[2]) < count else (None, None))
        held = dict.fromkeys(JUNIT_COUNTS, 0)
        stray, wrappers = [], []
        for case in suite:
            if case.tag != "testcase":
                if case.tag not in SUITE_TAGS:
                    problems.append(("junit-shape", f"its JUnit report holds a <{case.tag}> in <testsuite {name!r}>"))
                else:
                    wrappers.append(case.tag)
                    inner(case, f"<testsuite {name!r}>")
                continue
            held["tests"] += 1
            for attr, tag in (("failures", "failure"), ("errors", "error"), ("skipped", "skipped")):
                held[attr] += case.find(tag) is not None
            status, odd, history = case_form(case)
            key = (case.get("classname") or "", case.get("name") or "")
            for e in case:
                if e.tag in CASE_TAGS:
                    inner(e, f"the case {key[0]} {key[1]}")
            here = sub if binary is not None and key[0] == binary and key[1] else None
            if here is None:
                stray.append((f"{key[0]} {key[1]} ({status})", status))
            if odd:
                problems.append(("junit-shape", f"a case of a shape nextest does not write: {key[0]} {key[1]} {odd}"))
            if history:
                problems.append(("junit-shape", f"a case whose retries do not match its failure, which nextest does not "
                                                f"write: {key[0]} {key[1]} {history}: its retries are not read"))
            wrapped = tuple(sum(e.tag == t for e in case) for t in ("system-out", "system-err"))
            if wrapped not in ((0, 0), (1, 1)):
                problems.append(("junit-shape", f"the case {key[0]} {key[1]} holds {wrapped[0]} <system-out> and {wrapped[1]} "
                                                "<system-err>, where quick-junit writes one of each or neither: its output "
                                                "is not read"))
            failed = [e for e in case if e.tag in ("failure", "error")]
            flaky = [e for e in case if e.tag in ("flakyFailure", "flakyError")]
            rerun = [e for e in case if e.tag in ("rerunFailure", "rerunError")] if failed else []
            first = flaky[0] if flaky else failed[0] if rerun else None
            flaky_fail = status == "FAIL" and bool(flaky) and not history
            own = ((e.text or "") for e in case if e.tag in ("system-out", "system-err"))
            cases.append({"binary": key[0], "test": key[1], "sub": here, "status": status, "odd": odd,
                          "retries_odd": history, "flaky": len(flaky), "flaky_fail": flaky_fail,
                          "rerun": len(rerun), "first_failure": case_message(first) if first is not None else "",
                          "seconds": case_seconds(case.get("time")), "duplicate": False,
                          "output": "".join(s if not s or s.endswith("\n") else s + "\n" for s in own)
                          if wrapped == (1, 1) and (status in ("PASS", "FLAKY") or flaky_fail) else None})
        for tag in dict.fromkeys(wrappers):
            if wrappers.count(tag) > 1:
                problems.append(("junit-shape", f"its JUnit report holds {wrappers.count(tag)} <{tag}> in <testsuite "
                                                f"{name!r}>, which quick-junit writes at most once"))
        if stray or binary is None:
            # Each case of no repeat that did not pass or skip is named, then at most 10 others.
            shown, calm = [], 0
            for text, status in stray:
                calm += status in ("PASS", "SKIPPED")
                if status not in ("PASS", "SKIPPED") or calm <= 10:
                    shown.append(text)
            more = f" ... {len(stray) - len(shown)} more" if len(shown) < len(stray) else ""
            problems.append(("junit-shape", f"its JUnit report's <testsuite {name!r}> " + (
                f"holds {len(stray)} case(s) that are no repeat of this leg of {count} (a suite or classname of another "
                "name): " + ", ".join(shown) + more if stray else
                f"is no repeat of this leg of {count} ({'a suite of another name' if name else 'a suite with no name'}), "
                "and holds no case")))
        elif not held["tests"]:
            # nextest makes a suite as it adds its first case (junit.rs, testsuite_for_test), so it writes none empty.
            problems.append(("junit-shape", f"its JUnit report's <testsuite {name!r}> holds no case, which nextest does not "
                                            "write"))
        counted(suite, held)
        for attr in JUNIT_COUNTS:
            total[attr] += held[attr]
    counted(root, total)
    seen = defaultdict(list)
    for c in cases:
        if c["sub"] is not None:
            seen[(c["sub"], c["binary"], c["test"])].append(c)
    for held in seen.values():
        if len(held) > 1:
            for c in held:
                c["duplicate"] = True
    return cases, problems


# Each count a test's row keeps: its status in each repeat, MISSING where a report does not hold it, and DUPLICATE
# where a report holds it twice in one repeat (which case stands is not known).
STATUS_COUNTS = ("PASS", "FLAKY", "FAIL", "TIMEOUT", "ERROR", "MISSING", "DUPLICATE")


def classify(runnable, ignored, reports, repeat, listed=True, cut_short=False, unlisted="", gaps=(), outputs=None,
             unselected=None, doubts=()):
    """One group's verdict: one tree, platform and user over every repeat.

    reports: {repeat index from 1: {key: status}, or None when that repeat left no report}; a status DUPLICATE
    (group_read's: a test its report holds twice in that repeat) is no status, and its test reads UNKNOWN there.
    gaps: repeats one partition left no report for; reports holds the other partitions'
    statuses there, and that partition's tests read MISSING.
    unlisted: what names the partitions that left no test list, whose tests are not in runnable
    ("" when every partition left one). The group then never reads PASS.
    doubts: (kind, what) for what else the reports do not show whole (group_read's); the group then
    never reads PASS.
    A failure or timeout in what was read stands beside a cut, a gap, an unlisted partition or a
    doubt, and its line names them. Returns (verdict line, {key: per-test row}). With outputs ({repeat:
    {key: output}}, from the same parse as reports: group_read's), each row's `outputs` is the
    output of each attempt it counts in `passed`, in repeat order, so there are exactly `passed`
    of them. unselected ({repeat: {key: {status}}}, group_read's): the runs of tests a
    partition's reports hold that its own list did not select; each is a test the list did not
    select, named with what each run of it read, as one that is in no list at all, on every line
    (a list that selects nothing that runs, or no list at all, too: a leg that left no list keeps its report).
    """
    extra = {}
    for i in range(1, repeat + 1):
        for key, statuses in ((unselected or {}).get(i) or {}).items():
            extra.setdefault(key, set()).update(statuses)
        for key, status in (reports.get(i) or {}).items():
            if status != "SKIPPED" and key not in runnable:
                extra.setdefault(key, set()).add(status)
    # Each test the reports hold that the list did not select is named, with what the reports read of it, on every line
    # that reads the list: a failure the leg counted, or anything it could not read, must not hide a test it did not
    # count (evaluate's group holds each such run too: its `unselected`).
    unselected = ", ".join(f"{b} {n} ({'/'.join(sorted(s))})" for (b, n), s in sorted(extra.items()))
    also = f" (and the reports hold {len(extra)} tests the list did not select: {unselected})" if extra else ""
    if not listed:
        return f"UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? ignored=?{also}", {}
    n_ign = len(ignored)
    if not runnable:
        why = unlisted or "ran nothing: the filter selects no test that runs here"
        return f"UNKNOWN ({why}) run=0 ignored={n_ign}{also}", {}
    rows = {key: dict.fromkeys(STATUS_COUNTS, 0) for key in runnable}
    said = {key: [] for key in runnable}
    no_report = []
    for i in range(1, repeat + 1):
        got = reports.get(i)
        if got is None or i in gaps:
            no_report.append(i)
        if got is None:
            for key in runnable:
                rows[key]["MISSING"] += 1
            continue
        ran = {k: v for k, v in got.items() if v != "SKIPPED"}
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
        elif c["ERROR"] or c["MISSING"] or c["DUPLICATE"]:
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
    unread += [what for _, what in doubts]
    more = "".join(f" ({u})" for u in unread)
    if counts["TIMEOUT"]:
        return f"TIMEOUT ({counts['TIMEOUT']} past the time bound: {named('TIMEOUT')}) {tail}{more}{also}", tests
    if counts["FAIL"]:
        return f"FAIL ({counts['FAIL']} failed: {named('FAIL')}) {tail}{more}{also}", tests
    if unread:
        return f"UNKNOWN ({unread[0]}) {tail}" + "".join(f" ({u})" for u in unread[1:]) + also, tests
    if extra:
        return f"UNKNOWN (the reports hold {len(extra)} tests the list did not select: {unselected}) {tail}", tests
    if counts["UNKNOWN"]:
        return f"UNKNOWN ({counts['UNKNOWN']} tests missing from a report or not started: {named('UNKNOWN')}) {tail}", tests
    if counts["FLAKY"]:
        return f"FLAKY ({counts['FLAKY']} passed only on a retry: {named('FLAKY')}) {tail}", tests
    return f"PASS ({len(runnable)} passed in {repeat} of {repeat} repeats) {tail}", tests


def brief(path):
    try:
        cases, _ = junit_read(path, 1)
        subs = {m[2] if (m := STRESS_NAME.fullmatch(s.get("name") or "")) else "" for s in ET.parse(path).getroot().iter("testsuite")}
    except Exception as err:
        print(f"no JUnit report ({type(err).__name__})")
        return
    c = defaultdict(int)
    for case in cases:
        c[case["status"]] += 1
    parts = [f"{k.lower()} {c[k]}" for k in ("PASS", "FLAKY", "FAIL", "TIMEOUT", "ERROR", "SKIPPED") if c[k]]
    print(f"{len(subs)} sub-run(s): " + (", ".join(parts) or "no tests"))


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


def leg_read(d, want, no_runner=False, identity=True):
    """One leg's folder D, read as the plan's leg WANT (its platform, tree, who, leg, partition, offset and count): a
    dict of the leg's record (leg, partition, offset, count, state, why, junit, cut, dropped, image, run_seconds,
    run_exit) and of what it left: runnable, ignored, elsewhere, inventory, inventory_whole and flags (its list,
    list_sets'; None, None, None, None, False and None unless state is read), cases (junit_read's, sub from 0; dropped true for each case
    of the repeat a deadline stopped, which counts for nothing), problems (junit_read's) and doubt (why its nextest exit
    leaves its report in doubt, or "").

    state: read; malformed-meta (read_kv); wrong-leg (with IDENTITY, a meta.env any of whose fields the plan also gives
    is not the plan's, exactly: a record of another leg, partition, offset or count, or none); no-runner (the leg's job
    never got a runner, NO_RUNNER); no-list (no list.json, or a list_exit other than 0: the leg failed early, or the scan
    refused its logs); list-unreadable (list_sets, or any fault reading the list). The first three leave nothing of the
    leg read: its record is not the plan's leg, or it never ran. The list and the report are read apart, so a leg with no
    list that can be read still has its report read, and each case in it counts as a run its list did not select.
    junit: read, missing (a leg whose list was read left no report), unreadable (any fault reading the report: a fault
    in one leg's report never stops another's), or none (the leg left neither a list it could read nor a report, or it
    is not read at all).

    doubt: a leg read whole and not cut is in doubt unless nextest exited 0 beside no case that failed, timed out or
    could not start (TERMINAL), or 100 beside one; a meta.env that names no exit, an exit of another value (137: killed),
    0 beside a failure and 100 beside none all leave the report less than the whole run."""
    meta = read_kv(d / "meta.env")
    n = want["leg"]
    leg = {"leg": n, "partition": want.get("partition", 1), "offset": want["offset"], "count": want["count"], "state": "read",
           "why": "", "junit": "none", "cut": False, "dropped": None, "image": "?" if meta.bad else meta.get("image", ""),
           "run_seconds": meta.get("run_seconds", ""), "run_exit": meta.get("run_exit", ""), "runnable": None,
           "ignored": None, "elsewhere": None, "inventory": None, "inventory_whole": False, "flags": None, "cases": [],
           "problems": [], "doubt": "", "recorded": bool(meta) or bool(meta.bad)}

    def stop(state, why):
        leg.update(state=state, why=f"leg {n}: {why}")
        return leg

    if meta.bad:
        return stop("malformed-meta", f"its meta.env is malformed: {meta.bad}")
    if identity and d.is_dir():
        plan = {"platform": want["platform"], "tree": want["tree"], "who": want["who"], "leg": str(n),
                "offset": str(want["offset"]), "count": str(want["count"]),
                "partition": f"{want.get('partition', 1)}/{want.get('partitions', 1)}"}
        wrong = next((k for k, v in plan.items() if meta.get(k) != v), None)
        if wrong:
            got = meta.get(wrong)
            leg["image"] = "?"
            return stop("wrong-leg", f"its meta.env's {wrong} is {'missing' if got is None else repr(got)}, "
                                     f"not the plan's {plan[wrong]!r}")
    if no_runner and (meta.get("list_exit") != "0" or not (d / "list.json").is_file()):
        return stop("no-runner", "the job never got a runner")
    leg["cut"] = meta.get("cancelled") == "deadline"
    if meta.get("note"):
        leg["why"] = f"leg {n}: {meta['note']}"
    if meta.get("list_exit") != "0" or not (d / "list.json").is_file():
        stop("no-list", meta.get("note") or "no results (the leg failed early, or the scan refused its logs)")
    else:
        try:
            (leg["runnable"], leg["ignored"], leg["elsewhere"], leg["inventory"],
             leg["inventory_whole"], leg["flags"]) = list_sets(d / "list.json")
        except Exception as err:
            stop("list-unreadable", f"test list unreadable ({type(err).__name__}: {str(err)[:200]})")
    if not (d / "junit.xml").is_file():
        leg["junit"] = "missing" if leg["state"] == "read" else "none"
        return leg
    try:
        cases, problems = junit_read(d / "junit.xml", want["count"])
    except Exception as err:
        said = f"JUnit report unreadable ({type(err).__name__})"
        leg.update(junit="unreadable", why=f"{leg['why']}; {said}" if leg["state"] != "read" else f"leg {n}: {said}")
        return leg
    leg.update(junit="read", cases=cases, problems=problems)
    subs = [c["sub"] for c in cases if c["sub"] is not None]
    if leg["cut"] and subs:
        # The repeat the deadline stopped is no repeat: the tests it stopped are not failures, and its passes are no
        # passes.
        stopped = max(subs)
        leg["dropped"] = want["offset"] + stopped + 1
        for c in cases:
            c["dropped"] = c["sub"] == stopped
    said, failed = meta.get("run_exit"), any(c["status"] in TERMINAL for c in cases)
    if leg["cut"] or (said == "0" and not failed) or (said == "100" and failed):
        return leg
    if said is None:
        leg["doubt"] = f"leg {n}: its meta.env names no nextest exit"
    elif failed and said != "0":
        leg["doubt"] = (f"leg {n}: nextest exited {said!r}, which no failure in its report explains (nextest exits 100 when "
                        "a test fails)")
    else:
        leg["doubt"] = f"leg {n}: nextest exited {said!r}, yet its report holds {'a' if failed else 'no'} failure, timeout or error"
    return leg


def leg_unreadable(want, err):
    """The record of the plan's leg WANT whose artifacts raised ERR as leg_read read them: read for nothing (state
    unreadable), so its repeats are a gap of its partition, as a leg that left no report, and another leg's failure
    stands."""
    n = want["leg"]
    return {"leg": n, "partition": want.get("partition", 1), "offset": want["offset"], "count": want["count"],
            "state": "unreadable", "why": f"leg {n}: its artifacts could not be read ({type(err).__name__}: {str(err)[:200]})",
            "junit": "none", "cut": False, "dropped": None, "image": "?", "run_seconds": "", "run_exit": "", "runnable": None,
            "ignored": None, "elsewhere": None, "inventory": None, "inventory_whole": False, "flags": None, "cases": [],
            "problems": [], "doubt": "", "recorded": True}


LEG_FIELDS = ("leg", "partition", "offset", "count", "state", "why", "junit", "cut", "dropped", "image", "run_seconds",
              "run_exit")


def group_read(results_dir, platform, tree, who, members, repeat, images, no_runner=frozenset(), dirs=None):
    """The evidence of one tree, platform and user over its legs (MEMBERS, the plan's): a dict of runnable and ignored
    (the partitions' lists together), listed, cut, notes, unlisted, gaps, ran_on, legs (each leg's record, LEG_FIELDS),
    observations, unselected, doubts, inventory and inventory_whole, each of the cases its legs' reports hold read once,
    from which classify's inputs (reports, outputs, unselected) come.

    Each leg's list and report are read apart (leg_read), and each case of a report is kept before any list is compared:
    a leg's own list decides which of its cases are its runs. A case its list selects (runnable, and no other
    partition's) is an observation of its partition; any other case is a run outside a list (unselected: a test the
    leg's list did not select, one it ignores, one two partitions' lists hold, or any case of a leg that left no list it
    could read). So a failure a report holds is never lost: it is a failure of its test, or a failed run outside a list,
    which the verdict counts. A partition's tests are what its legs' lists run or ignore, together. Where those lists
    select a test differently (one runs it, another does not, or ignores it), the test reads MISSING in the repeats of a
    leg that did not select it, and the partition names it (a doubt, list-differs): a test every list selects stands.
    The tests the legs' lists leave to another partition are joined: that reason decides no run. A leg not read at all
    (malformed-meta, wrong-leg, no-runner; unreadable, leg_unreadable, for a fault leg_read did not expect), and a leg
    that left no list it could read, are named in notes, and their repeats are a gap of the partition. A partition none
    of whose legs left a list is unlisted: its tests are unknown, and the others' results stand. When no partition left
    one, the group has no test list.

    The partitions' lists must not share a test, and the group's tests are their union. A test two partitions' lists
    hold (runnable or ignored in either) is no partition's: which run of it counts is not known, so it reads MISSING in
    each repeat (UNKNOWN), each run of it is outside a list, and each partition that holds one is named in notes. When
    the plan's legs are every partition of its matrix and each partition's list is read, a test a list leaves to another
    partition (list_sets' elsewhere) that no list holds is a test no partition ran: a doubt (partition-orphan).

    Each case of a report counts once, at (partition, leg, repeat, test), before anything is folded by test, each with
    its leg, partition, repeat, status, flaky, flaky_fail, retries_odd, rerun, first_failure, seconds, duplicate and
    output (junit_read's). A case
    of the repeat a deadline stopped, or of no repeat of its leg (junit_read's sub None), is none: the latter is a doubt.
    A case the report holds twice in one repeat counts as no status of its test there (DUPLICATE: its test is unread in
    that repeat, and a failure it read in another repeat stands), and is a doubt. A repeat of a partition that no leg
    with a list shows in its report (a leg with no report, one cut before it, one with no list, or one not read) is a
    gap, where that partition's tests read MISSING and the others' stand.

    doubts: (kind, what) of what else the reports do not show whole, so the group never reads PASS: run-exit (leg_read's
    doubt), junit-count and junit-shape (junit_read's problems: a count, or an element, text or case of a shape nextest
    does not write, a suite of no repeat), duplicate, from each leg whose report was read; list-differs; and
    partition-orphan. A test's ignored is its own #[ignore], which every list of one build gives alike whatever it
    selects: where two read lists of the group give it differently (one partition's list holds it ignored, another
    leaves it to that partition as a test that runs), which is right is not known, so the group is in doubt however
    the partitions hold it (a holder of it clears no doubt): list-differs, naming it and the legs on each side,
    whether or not they left a report.
    ran_on: {test: the runner images of the legs that listed it}, `?` for a leg with no image line;
    each leg's image record also goes into images[platform]. inventory: every test the read lists name, whatever they
    select; inventory_whole: every partition left a list, each list read lists every suite, and they name a test (so a
    test none of them names is in no suite of the run)."""
    parts = defaultdict(list)
    for leg in members:
        parts[leg.get("partition", 1)].append(leg)
    legs, notes, unlisted, doubts, ran_on, lists, listed_legs = [], [], [], [], defaultdict(set), {}, []
    for part, plan_legs in sorted(parts.items()):
        read = []
        for want in plan_legs:
            d = Path(dirs[want["leg"]]) if dirs else Path(results_dir) / f"pc-results-{platform}-{tree}-{who}-{want['leg']}"
            want = dict(want, platform=platform, tree=tree, who=who)
            try:
                leg = leg_read(d, want, f"{platform} / test {tree} {who} {want['leg']}" in no_runner, identity=dirs is None)
            except Exception as err:
                leg = leg_unreadable(want, err)
            legs.append(leg)
            read.append(leg)
            if leg["recorded"]:
                images[platform].add(leg["image"] or "?")
            if leg["why"]:
                notes.append(leg["why"])
        listed = [l for l in read if l["runnable"] is not None]
        listed_legs += listed
        if not listed:
            unlisted.append(part)
            continue
        # The partition's tests are what its legs' lists run or ignore, together; a test they select differently is
        # named, and reads MISSING in the repeats of a leg that did not select it.
        runs = set().union(*(l["runnable"] for l in listed))
        skips = set().union(*(l["ignored"] for l in listed))
        differ = sorted(f"{b} {n}" for b, n in runs | skips
                        if len({((b, n) in l["runnable"], (b, n) in l["ignored"]) for l in listed}) > 1)
        if differ:
            doubts.append(("list-differs", f"partition {part}: its legs' test lists select {len(differ)} test(s) "
                                           "differently, each unread in the repeats of a leg whose list did not select "
                                           "it: " + ", ".join(differ[:20]) + (" ..." if len(differ) > 20 else "")))
        lists[part] = (runs, skips, set().union(*(l["elsewhere"] for l in listed)))
        for leg in listed:
            for key in leg["runnable"]:
                ran_on[key].add(leg["image"] or "?")
    holders = defaultdict(set)
    for part, (r, ig, _) in lists.items():
        for key in r | ig:
            holders[key].add(part)
    shared = {key for key, held in holders.items() if len(held) > 1}
    # Every read list's ignored of each test it names, selected or not, compared across the group's legs: a leg with no
    # report still left its list.
    flags = defaultdict(lambda: defaultdict(list))
    for leg in listed_legs:
        for key, flag in leg["flags"].items():
            flags[key][flag].append(str(leg["leg"]))
    torn = [f"{b} {n} (ignored in leg {', '.join(flags[(b, n)][True])}; not in leg {', '.join(flags[(b, n)][False])})"
            for b, n in sorted(key for key, by in flags.items() if len(by) > 1)]
    if torn:
        doubts.append(("list-differs", f"the test lists give {len(torn)} test(s) as ignored in one list and not in another, "
                                       "where a test's #[ignore] is the same in every list of one build, so which list "
                                       "is right is not known: " + "; ".join(torn[:20]) + (" ..." if len(torn) > 20 else "")))
    for part, (r, ig, _) in sorted(lists.items()):
        mine = sorted(f"{b} {n}" for b, n in (r | ig) & shared)
        if mine:
            notes.append(f"partition {part}: its test list shares {len(mine)} test(s) with another partition's, each read "
                         "as no partition's: " + ", ".join(mine[:10]) + (" ..." if len(mine) > 10 else ""))
    runnable = set().union(*(r for r, _, _ in lists.values()))
    ignored = set().union(*(ig for _, ig, _ in lists.values()))
    reports = {i: {} for i in range(1, repeat + 1)}
    outputs = {i: {} for i in range(1, repeat + 1)}
    unselected = {i: {} for i in range(1, repeat + 1)}
    present = defaultdict(set)
    observations, outside, twice = [], [], set()
    for leg in legs:
        if leg["junit"] != "read":
            continue
        part, own = leg["partition"], leg["runnable"]
        mine = own is not None
        skips = leg["ignored"] if mine else lists.get(part, (set(), set(), set()))[1]
        for kind, what in leg["problems"]:
            doubts.append((kind, f"leg {leg['leg']}: {what}"))
        if leg["doubt"]:
            doubts.append(("run-exit", leg["doubt"]))
        for c in leg["cases"]:
            if c["sub"] is None or c.get("dropped"):
                continue
            i = leg["offset"] + c["sub"] + 1
            if mine:
                present[part].add(i)
            key = (c["binary"], c["test"])
            seen = {"binary": key[0], "test": key[1], "leg": leg["leg"], "partition": part, "repeat": i,
                    "status": c["status"], "flaky": c["flaky"], "flaky_fail": c["flaky_fail"], "retries_odd": c["retries_odd"],
                    "rerun": c["rerun"], "first_failure": c["first_failure"], "seconds": c["seconds"],
                    "duplicate": c["duplicate"], "output": c["output"]}
            if c["duplicate"]:
                twice.add(f"{key[0]} {key[1]}")
            if mine and key in own and key not in shared:
                reports[i][key] = "DUPLICATE" if c["duplicate"] else c["status"]
                if c["status"] in ("PASS", "FLAKY") and not c["duplicate"]:
                    outputs[i][key] = c["output"]
                elif c["duplicate"]:
                    outputs[i].pop(key, None)
                observations.append(seen)
            else:
                outside.append(dict(seen, ignored=key in skips, shared=key in shared, unlisted=not mine,
                                    listed_elsewhere=key not in skips and key in holders))
                if c["status"] != "SKIPPED" or c["duplicate"]:
                    unselected[i].setdefault(key, set()).add(c["status"])
    if twice:
        doubts.append(("duplicate", "a JUnit report holds a test more than once in one repeat: " + ", ".join(sorted(twice)[:20])))
    # A test no list holds is a test no partition ran only where the plan's legs are every partition of its matrix, each
    # partition's list read: pc.py verdict reads one leg alone, of its own partition, and the other partitions' lists
    # are not there to hold it. The partitions are counted, never enumerated: a plan may name any count.
    whole = members[0].get("partitions", 1) if members else 0
    matrix = bool(members) and len(parts) == whole and all(1 <= p <= whole for p in parts)
    orphans = sorted(f"{b} {n}" for b, n in set().union(*(el for _, _, el in lists.values())) - set(holders))
    if orphans and not unlisted and matrix:
        doubts.append(("partition-orphan", f"{len(orphans)} test(s) each partition's test list leaves to another partition, "
                                           "so no partition ran them: " + ", ".join(orphans[:20])))
    gaps = {i for part in lists for i in range(1, repeat + 1) if i not in present[part]}
    named = ""
    if unlisted:
        of = members[0].get("partitions", len(parts))
        named = (f"no test list for partition {unlisted[0]} of {of}: its tests are UNKNOWN" if len(unlisted) == 1 else
                 f"no test list for partitions {', '.join(map(str, unlisted))} of {of}: their tests are UNKNOWN")
    inventory = set().union(*(l["inventory"] for l in listed_legs))
    return {"runnable": runnable, "ignored": ignored, "reports": reports, "listed": bool(lists), "cut": any(l["cut"] for l in legs),
            "notes": notes, "unlisted": named, "gaps": gaps, "ran_on": ran_on, "outputs": outputs, "unselected": unselected,
            "doubts": doubts, "legs": [{k: l[k] for k in LEG_FIELDS} for l in legs], "observations": observations,
            "outside": outside, "inventory": inventory,
            "inventory_whole": bool(inventory) and not unlisted and all(l["inventory_whole"] for l in listed_legs)}


def group_evaluate(ev, platform, tree, who, repeat, unusable_why):
    """One group as it reads: classify over group_read's evidence EV, and each reason something the plan expects was not
    read (`unread`, each {kind, detail}; `complete` when there is none), in the order a reader weighs them: build (the
    tree's build is unusable, UNUSABLE_WHY), no-test-list or ran-nothing, unlisted-partition, cut, missing-repeat, note
    (a leg not read, or its note), group_read's doubts, unselected (a run outside a list that is no skip), and
    test-unknown (a test some repeat's report does not hold, holds as an error or holds twice, whatever its verdict: a
    failure in another repeat makes its verdict FAIL, and the repeat it is unread in may hold another). Its tests, each
    with its verdict, counts, passed and of, the outputs of the passing attempts it counts, and its observations in
    repeat order; the runs outside a list; the legs; and the inventory (every test the read lists name, whatever they
    select) with inventory_whole (group_read's: each partition left a list and each lists every suite, so a test the
    inventory lacks is in no suite of the run)."""
    line, tests = classify(ev["runnable"], ev["ignored"], ev["reports"], repeat, ev["listed"], ev["cut"], ev["unlisted"],
                           ev["gaps"], ev["outputs"], ev["unselected"], ev["doubts"])
    if ev["notes"]:
        line += " (" + "; ".join(ev["notes"]) + ")"
    if unusable_why:
        line = f"UNKNOWN (the {tree} build is unusable: {unusable_why}); its legs read: {line}"
    unread = []

    def add(kind, detail):
        unread.append({"kind": kind, "detail": detail})

    if unusable_why:
        add("build", f"the {tree} build is unusable: {unusable_why}")
    if not ev["listed"]:
        add("no-test-list", "no usable test list: no partition left one (each of its legs left none, left a record not "
                            "its own, or left a list that cannot be read)")
    elif not ev["runnable"]:
        add("ran-nothing", "the filter selects no test that runs here")
    if ev["unlisted"]:
        add("unlisted-partition", ev["unlisted"])
    if ev["cut"]:
        add("cut", "a leg was cut short by its deadline; the repeat it stopped is not counted")
    if ev["gaps"]:
        add("missing-repeat", "a partition left no JUnit report for repeat " + ",".join(map(str, sorted(ev["gaps"]))))
    for note in ev["notes"]:
        add("note", note)
    for kind, what in ev["doubts"]:
        add(kind, what)
    runs = [u for u in ev["outside"] if u["status"] != "SKIPPED" or u["duplicate"]]
    if runs:
        names = sorted({f"{u['binary']} {u['test']}" for u in runs})
        add("unselected", f"{len(runs)} run(s) of {len(names)} test(s) no partition's list counts as its own (a leg's own "
                          "list did not select it, it is ignored, two partitions' lists hold it, or its leg left no list "
                          "that could be read): " + ", ".join(names[:20]))
    unknown = sorted(f"{b} {n}" for (b, n), t in tests.items()
                     if t["verdict"] == "UNKNOWN" or t["MISSING"] or t["ERROR"] or t["DUPLICATE"])
    if unknown:
        add("test-unknown", f"{len(unknown)} test(s) missing from a repeat's report, not started, with an error there, or "
                            "held twice in one repeat: " + ", ".join(unknown[:20]))
    seen = defaultdict(list)
    for o in ev["observations"]:
        seen[(o["binary"], o["test"])].append(o)
    return {
        "platform": platform, "tree": tree, "user": who, "verdict": line.split(" ", 1)[0], "line": line,
        "complete": not unread, "unread": unread, "runnable": len(ev["runnable"]), "ignored": len(ev["ignored"]),
        "repeat": repeat, "ran_on": ev["ran_on"],
        "tests": [{"binary": b, "test": n, "verdict": t["verdict"], "passed": t["passed"], "of": t["of"],
                   "counts": {k: t[k] for k in STATUS_COUNTS}, "outputs": t["outputs"],
                   "observations": sorted(seen.get((b, n), []), key=lambda o: (o["repeat"], o["leg"]))}
                  for (b, n), t in sorted(tests.items())],
        "unselected": sorted(ev["outside"], key=lambda u: (u["binary"], u["test"], u["repeat"], str(u["leg"]))),
        "legs": ev["legs"],
        "inventory": [{"binary": b, "test": n} for b, n in sorted(ev["inventory"])],
        "inventory_whole": ev["inventory_whole"],
    }


def run_plan(env):
    """The plan of a run from the report job's environment (PC_*, the plan job's outputs): what evaluate reads by."""
    return {"head": env["PC_HEAD"], "base": env.get("PC_BASE") or "", "plant": env.get("PC_PLANT") or "",
            "plant_tree": env.get("PC_PLANT_TREE") or "", "repeat": int(env["PC_REPEAT"]),
            "builds": json.loads(env["PC_BUILDS_JSON"]), "legs": json.loads(env["PC_LEGS_JSON"])}


def evaluate(plan, results_dir, builds_dir, no_runner=frozenset()):
    """The one reading of a run's artifacts, which pc.py report renders and sc.py platforms (in its own process, by its
    own plan) judges: nothing derived crosses between them. PLAN: head, base, plant and plant_tree (commits, "" for
    none), repeat, builds ({platform, tree}, as plan's matrix gives them) and legs (each leg row of the matrix); the
    artifacts are the legs' folders under RESULTS_DIR (pc-results-<platform>-<tree>-<who>-<leg>) and the builds' under
    BUILDS_DIR (pc-build-<platform>-<tree>).

    Returns builds, each tree's (a plant has its own entry, read from the head build's record): platform, tree, usable,
    why, exit, sha, planted, first_error, and the record and table cell report shows; groups (group_evaluate's, one per
    platform, tree and user of the plan); and images ({platform: each image record a build or leg left}).

    A tree's build is usable when its record is there and well formed, it built the commit the plan asks for with exit
    0, and, for a plant, its plant built (plant_exit 0: build.sh writes plant_tree before it archives the plant and
    plant_exit after, so a missing one is no plant build) and planted the tree asked for. The legs of an unusable build
    are no result of the commit: their group reads UNKNOWN, naming why. A record that cannot be read at all is
    malformed, so a fault in one build's artifacts never stops another platform's reading."""
    images = defaultdict(set)
    unusable, rows = {}, []
    for b in plan["builds"]:
        p, tree = b["platform"], b["tree"]
        trees = (tree, "plant") if tree == "head" and plan["plant"] else (tree,)
        try:
            kv = read_kv(Path(builds_dir) / f"pc-build-{p}-{tree}" / "build.env")
        except Exception as err:
            kv = Record()
            kv.bad = f"it cannot be read ({type(err).__name__}: {str(err)[:200]})"
        row = {"platform": p, "tree": tree, "trees": trees, "record": kv, "cell": None}
        rows.append(row)
        if kv.bad or not kv:
            why = f"its build record is malformed: {kv.bad}" if kv.bad else "no build record"
            for t in trees:
                unusable.setdefault((p, t), why)
            if kv.bad:
                images[p].add("?")
                row["cell"] = f"UNKNOWN ({why})"
            else:
                row["cell"] = "UNKNOWN (no build record: the job failed early, or the scan refused its logs)"
            continue
        images[p].add(kv.get("image") or "?")
        result = "built" if kv.get("exit") == "0" else f"FAILED (exit {kv.get('exit', '?')})"
        if kv.get("exit") != "0":
            unusable.setdefault((p, tree), f"the build failed (exit {kv.get('exit', '?')})")
        if (plan["plant"] and tree == "head") or kv.get("plant_exit", "") not in ("", "0"):
            if kv.get("plant_exit") != "0":
                said = kv.get("plant_exit") or "no plant build recorded"
                result += f"; plant: {said}"
                unusable.setdefault((p, "plant"), f"the plant build: {said}")
        want = plan["base"] if tree == "base" else plan["head"]
        if kv.get("sha") != want:
            result += f"; built {kv.get('sha', '?')}, not {want}"
            for t in trees:
                unusable.setdefault((p, t), f"it built {kv.get('sha', '?')}, not {want}")
        if plan["plant"] and tree == "head" and kv.get("plant_tree") != plan["plant_tree"]:
            result += f"; planted tree {kv.get('plant_tree', '?')}, not {plan['plant_tree']}"
            unusable.setdefault((p, "plant"), f"it planted tree {kv.get('plant_tree', '?')}, not {plan['plant_tree']}")
        row["cell"] = result
    builds = []
    for row in rows:
        p, tree, kv = row["platform"], row["tree"], row["record"]
        for t in row["trees"]:
            got = {} if kv.bad else kv
            exit_ = got.get("plant_exit" if t == "plant" else "exit", "")
            builds.append({"platform": p, "tree": t, "usable": (p, t) not in unusable, "why": unusable.get((p, t), ""),
                           "exit": exit_, "sha": got.get("sha", ""), "planted": got.get("plant_tree", "") if t == "plant" else "",
                           "first_error": build_error(Path(builds_dir) / f"pc-build-{p}-{tree}" / f"build-{t}.log")
                           if exit_ not in ("", "0") else "",
                           "record": kv if t == tree else None, "cell": row["cell"] if t == tree else None})
    by = defaultdict(list)
    for leg in plan["legs"]:
        by[(leg["platform"], leg["tree"], leg["who"])].append(leg)
    groups = []
    for (platform, tree, who), members in by.items():
        ev = group_read(results_dir, platform, tree, who, members, plan["repeat"], images, no_runner)
        groups.append(group_evaluate(ev, platform, tree, who, plan["repeat"], unusable.get((platform, tree), "")))
    return {"builds": builds, "groups": groups, "images": images}


def verdict(d):
    """pc.py verdict DIR: the one leg in DIR read by the same evaluator, its plan the leg's own record (offset and count;
    a record that gives none, or no whole number, reads UNKNOWN; its partition p/N with p at most N, else the one
    partition of one), then one line per test. One leg of N partitions is no whole matrix, so no test reads as one no
    partition ran; group_read counts the partitions and never enumerates them, so any N up to nine digits reads at
    once."""
    d = Path(d)
    meta = read_kv(d / "meta.env")
    offset_s, count_s = meta.get("offset"), meta.get("count")
    want = {"platform": "-", "tree": "-", "who": "-", "leg": 1, "offset": 0, "count": 1, "partition": 1, "partitions": 1}
    if offset_s is None or count_s is None or not WHOLE.match(offset_s) or not WHOLE.match(count_s) or count_s == "0":
        bad = (f"leg 1: its offset ({offset_s!r}) or count ({count_s!r}) is not a whole number (and a count of 1 or more)")
        print(f"UNKNOWN (no test list: {meta.bad and 'its meta.env is malformed: ' + meta.bad or bad}) run=? ignored=?")
        return
    want["count"] = int(count_s)  # its repeats are 1 to count: the leg is read alone
    m = re.fullmatch(r"([1-9][0-9]{0,8})/([1-9][0-9]{0,8})", meta.get("partition") or "")
    if m and int(m[1]) <= int(m[2]):
        want["partition"], want["partitions"] = int(m[1]), int(m[2])
    ev = group_read(None, "-", "-", "-", [want], want["count"], defaultdict(set), dirs={1: d})
    g = group_evaluate(ev, "-", "-", "-", want["count"], "")
    print(g["line"])
    for t in g["tests"]:
        print(f"  {t['binary']} {t['test']} {t['verdict']} {t['passed']}/{t['of']}")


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


BUILD_ERROR = re.compile(r"error(\[E\d+\])?: ")


def build_error(log):
    """The first compiler error of a build log, with the place on the line after it, or ""."""
    try:
        lines = Path(log).read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception:
        return ""
    for i, line in enumerate(lines):
        if BUILD_ERROR.match(line):
            at = next((x.split("-->", 1)[1].strip() for x in lines[i + 1:i + 3] if "-->" in x), "")
            return line.strip() + (f" at {at}" if at else "")
    return ""


def report(results_dir, builds_dir, out_dir):
    env = os.environ
    plan = run_plan(env)
    repeat = plan["repeat"]
    flaky_passes = env.get("PC_FLAKY_PASSES") == "true"
    passing = ("PASS", "FLAKY") if flaky_passes else ("PASS",)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    ev = evaluate(plan, results_dir, builds_dir, jobs_without_runner(env.get("PC_JOBS", "")))
    images = ev["images"]
    # A tree whose build record is missing, malformed or wrong: its legs' verdict reads UNKNOWN in
    # verdicts.tsv as well, so a reader of that file alone never takes it for a pass.
    ok = all(b["usable"] for b in ev["builds"])
    md = []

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

    md.append("## Builds")
    md.append("")
    md.append("| platform | tree | result | cargo cache | build s | plant build s | image | rustc |")
    md.append("|---|---|---|---|---|---|---|---|")
    for b in ev["builds"]:
        kv = b["record"]
        if kv is None:
            continue  # a plant's entry: the head build's record holds it
        p, tree = b["platform"], b["tree"]
        if kv.bad or not kv:
            md.append(f"| {p} | {tree} | {b['cell']} | | | | {'?' if kv.bad else ''} | |")
            continue
        if kv.get("cache_hit") == "true":
            cache = "hit (exact key)"
        elif kv.get("restored_deps", "0") != "0":
            cache = f"hit (key prefix; {kv['restored_deps']} dependency files restored)"
        else:
            cache = "miss (nothing restored)"
        md.append(f"| {p} | {tree} | {b['cell']} | {cache} | {kv.get('seconds', '?')} | "
                  f"{kv.get('plant_seconds', '-')} | {kv.get('image') or '?'} | {kv.get('rustc', '?')} |")
    md.append("")

    verdict_rows, test_rows, group_tests, group_lines, passes = [], [], {}, {}, []
    md.append("## Verdicts")
    md.append("")
    md.append("| platform | tree | user | verdict |")
    md.append("|---|---|---|---|")
    group_ran_on = {}
    for g in ev["groups"]:
        platform, tree, who, line = g["platform"], g["tree"], g["user"], g["line"]
        tests = {(t["binary"], t["test"]): t for t in g["tests"]}
        group_tests[(platform, tree, who)] = tests
        group_lines[(platform, tree, who)] = line
        group_ran_on[(platform, tree, who)] = g["ran_on"]
        verdict_rows.append((platform, tree, who, line))
        md.append(f"| {platform} | {tree} | {who} | {line} |")
        for (binary, test), t in sorted(tests.items()):
            c = t["counts"]
            test_rows.append((platform, tree, who, binary, test, t["verdict"], f"{t['passed']}/{t['of']}",
                              c["FLAKY"], c["FAIL"], c["TIMEOUT"], c["ERROR"] + c["MISSING"] + c["DUPLICATE"]))
            passes.append({"platform": platform, "tree": tree, "user": who, "binary": binary, "test": test,
                           "outputs": t["outputs"]})
    md.append("")
    groups = group_lines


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
    # `passed`; null where the case's output is not whole: junit_read), for a reader that looks for what a pass printed.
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


def _list(runnable=(), ignored=(), unmatched=(), unmatched_ignored=()):
    """A test list as the pinned nextest writes it (list_sets' shape): each (binary, name) of RUNNABLE, of IGNORED (an
    ignored test), of UNMATCHED (one in another partition) and of UNMATCHED_IGNORED (an ignored one in another
    partition), each binary a listed suite."""
    suites = {}
    for tests, ign, match in ((runnable, False, {"status": "matches"}), (ignored, True, {"status": "matches"}),
                              (unmatched, False, {"status": "mismatch", "reason": "partition"}),
                              (unmatched_ignored, True, {"status": "mismatch", "reason": "partition"})):
        for binary, name in tests:
            suite = suites.setdefault(binary, {
                "package-name": binary.split("::")[0], "binary-id": binary, "binary-name": binary.split("::")[-1],
                "package-id": "path+file:///x#0.1.0", "kind": "lib", "binary-path": "/x/" + binary, "build-platform": "target",
                "cwd": "/x", "status": "listed", "testcases": {}})
            suite["testcases"][name] = {"kind": "test", "ignored": ign, "filter-match": match}
    return json.dumps({"rust-build-meta": {"target-directory": "/x/target"},
                       "test-count": sum(len(s["testcases"]) for s in suites.values()), "rust-suites": suites})


def _counts(xml, root=None, suite=None):
    """XML (a JUnit report's text) with the counts quick-junit writes on its root and each suite (tests, failures,
    errors, skipped: JUNIT_COUNTS), then ROOT's and SUITE's {attribute: value} over them (None: none written)."""
    top = ET.fromstring(xml)
    total = dict.fromkeys(JUNIT_COUNTS, 0)
    for s in top.iter("testsuite"):
        cases = list(s.iter("testcase"))
        held = {"tests": len(cases), "failures": sum(c.find("failure") is not None for c in cases),
                "errors": sum(c.find("error") is not None for c in cases), "skipped": sum(c.find("skipped") is not None for c in cases)}
        for k, v in held.items():
            s.set(k, str(v))
            total[k] += v
    for k, v in total.items():
        top.set(k, str(v))
    for el, over in ([top], root or {}), (list(top.iter("testsuite")), suite or {}):
        for e in el:
            for k, v in over.items():
                if v is None:
                    e.attrib.pop(k, None)
                else:
                    e.set(k, v)
    return ET.tostring(top, encoding="unicode")


def _junit(runs):
    """A JUnit report shaped like nextest's, its counts as quick-junit writes them. runs: one list of (binary, name,
    kind) per sub-run; kind pass|fail|timeout|flaky|error|leak|skip|lone (a <rerunFailure> with no <failure>, which
    nextest never writes)|refail (a <failure> with the <rerunFailure> of its failed retry beside it, as nextest writes a
    test that failed on every attempt). More than one sub-run names suites @stress-N."""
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
            elif kind in ("lone", "refail"):
                if kind == "refail":
                    ET.SubElement(case, "failure", type="test failure with exit code 101", message=panic)
                ET.SubElement(case, "rerunFailure", type="test failure with exit code 101", message=panic)
    return _counts(ET.tostring(root, encoding="unicode")).encode("utf-8")


def _exit(*kinds):
    """nextest's exit for a run whose cases are of KINDS (_junit's): 100 when one failed, timed out or could not start."""
    return "100" if set(kinds) & {"fail", "timeout", "error", "leak", "lone", "refail"} else "0"


def _runs(path, count):
    """{sub-run: {key: status}} of a JUnit report read by junit_read, a case held twice in a sub-run DUPLICATE."""
    runs = defaultdict(dict)
    for c in junit_read(path, count)[0]:
        if c["sub"] is not None:
            runs[c["sub"]][(c["binary"], c["test"])] = "DUPLICATE" if c["duplicate"] else c["status"]
    return dict(runs)


def _one(d, count):
    """(line, {key: test}) of the one leg in folder D, of COUNT repeats, as pc.py verdict reads it."""
    want = {"platform": "-", "tree": "-", "who": "-", "leg": 1, "offset": 0, "count": count, "partition": 1, "partitions": 1}
    g = group_evaluate(group_read(None, "-", "-", "-", [want], count, defaultdict(set), dirs={1: d}), "-", "-", "-", count, "")
    return g["line"], {(t["binary"], t["test"]): t for t in g["tests"]}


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
                out[i] = _runs(f, 1).get(0, {})
            return out

        def lst(runnable, ignored=(), unmatched=()):
            f = Path(d) / "list.json"
            f.write_text(_list(runnable, ignored, unmatched), encoding="utf-8")
            return list_sets(f)[:2]

        eleven = [("omp-shell", f"a::t{i}") for i in range(11)]
        r, ig = lst(eleven, [("omp-shell", "a::slow")], [("omp-shell", "b::other")])
        rows.append(("11 passed + 1 ignored (the text-file-busy case)", "PASS (11 passed in 1 of 1 repeats) run=11 ignored=1",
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
        # A test the list did not select is named, with what the reports read of it, on the line that says the leg
        # failed too: the failure the leg counted must not hide it. Red before: the line named the counted failure
        # alone. The control: the same failure with no such test names none.
        rows.append(("a failure beside a test the list did not select names that test",
                     "FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (and the reports hold 1 tests the list did not select: "
                     "omp-shell c::z (FAIL))",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail"), ("omp-shell", "c::z", "fail")]), 1)))
        line, _ = classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")]), 1)
        rows.append(("  the control: the failure alone names no such test", "FAIL (1 failed: omp-shell a::y) run=2 ignored=0",
                     (line if "did not select" not in line else f"named: {line}", None)))
        rows.append(("a time-out beside a test the list did not select names that test",
                     "TIMEOUT (1 past the time bound: omp-shell a::y) run=2 ignored=0 (and the reports hold 1 tests the list "
                     "did not select: omp-shell c::z (PASS))",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "timeout"), ("omp-shell", "c::z", "pass")]), 1)))
        # A <rerunFailure> alone on its case, with no <failure> or <error>: nextest writes a retry element only beside
        # the failure it retried, so no status reads one alone. The test is never a pass: it reads UNKNOWN, and its
        # leg's line names the case as one of a shape nextest does not write. nextest 0.9.151 cannot write it: a crafted
        # report. Red before: it read PASS, and so did its leg. The control: the same element beside its <failure> is a
        # failure, and its leg's line is that failure alone.
        rows.append(("a <rerunFailure> alone on its case is never a pass", "UNKNOWN (1 tests missing from a report or not started: omp-shell a::y)",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "lone")]), 1)))
        lone_leg = Path(d) / "lone"
        lone_leg.mkdir()
        (lone_leg / "meta.env").write_text("list_exit=0\nrun_exit=100\n", encoding="utf-8")
        (lone_leg / "list.json").write_text(_list(two), encoding="utf-8")
        (lone_leg / "junit.xml").write_bytes(_junit([[("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "lone")]]))
        shape = "a case of a shape nextest does not write: omp-shell a::y (<rerunFailure>)"
        line, _ = _one(lone_leg, 1)
        rows.append(("  and its leg's line names the case and its shape", shape, (shape if shape in line else line, None)))
        (lone_leg / "junit.xml").write_bytes(_junit([[("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "refail")]]))
        rows.append(("  the control: the same element beside its <failure> is a failure, and the leg's line is it alone",
                     "FAIL (1 failed: omp-shell a::y) run=2 ignored=0|", (_one(lone_leg, 1)[0] + "|", None)))
        rows.append(("ignored tests outside the filter in the report are not counted", "PASS (2 passed in 1 of 1 repeats) run=2 ignored=0",
                     classify(r, ig, reports([("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass"), ("omp-shell", "z::ign", "skip")]), 1)))
        rows.append(("no test list (no archive, the leg did not run)", "UNKNOWN (no test list",
                     classify(set(), set(), {}, 1, listed=False)))
        # A leg the deadline stopped inside its second repeat: the stopped test (an abort, which
        # nextest writes as a failure) must not read FAIL, here or in the head-only list.
        leg = Path(d) / "cut"
        leg.mkdir()
        (leg / "meta.env").write_text("list_exit=0\ncancelled=deadline\n", encoding="utf-8")
        (leg / "list.json").write_text(_list(two), encoding="utf-8")
        (leg / "junit.xml").write_bytes(_junit([[("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")],
                                                [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")]]))
        line, tests = _one(leg, 2)
        rows.append(("a leg its deadline stopped in repeat 2", "UNKNOWN (cut short by the leg's deadline after 1 of 2", (line, tests)))
        rows.append(("  the test it stopped is not a FAIL", "UNKNOWN 1/2",
                     (f"{tests[('omp-shell', 'a::y')]['verdict']} {tests[('omp-shell', 'a::y')]['passed']}/2", None)))
        (leg / "junit.xml").write_bytes(_junit([[("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")],
                                                [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")]]))
        rows.append(("a failure in a finished repeat of a cut leg stands", "FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (cut short",
                     _one(leg, 2)))
        # A stress run of 3: one JUnit report, suites named @stress-0..2, repeat 2 fails.
        f = Path(d) / "stress.xml"
        f.write_bytes(_junit([
            [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")],
            [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "fail")],
            [("omp-shell", "a::x", "pass"), ("omp-shell", "a::y", "pass")],
        ]))
        runs = _runs(f, 3)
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
        def leg(n, part, tests, kinds=None, extra=(), ignored=()):
            """Leg n, partition part of 2: its list holds TESTS, and IGNORED as ignored tests, its report each of TESTS
            as KINDS says and each (test, kind) of EXTRA, a test its list did not select to run."""
            f = Path(d) / f"pc-results-macos-head-user-{n}"
            f.mkdir(exist_ok=True)
            (f / "meta.env").write_text(f"platform=macos\ntree=head\nwho=user\nleg={n}\noffset=0\ncount=1\n"
                                        f"partition={part}/2\nlist_exit=0\nrun_exit={_exit(*(kinds or ()), *(k for _, k in extra))}\n",
                                        encoding="utf-8")
            (f / "list.json").write_text(_list([("omp-shell", t) for t in tests], [("omp-shell", t) for t in ignored]),
                                         encoding="utf-8")
            if kinds is not None:
                (f / "junit.xml").write_bytes(_junit([[("omp-shell", t, k) for t, k in [*zip(tests, kinds), *extra]]]))
            return gone(n, part)

        def gone(n, part, offset=0):
            """A leg that left no folder."""
            return {"platform": "macos", "tree": "head", "who": "user", "leg": n, "offset": offset, "count": 1,
                    "partition": part, "partitions": 2}

        tests = {}

        def verdict(members, no_runner=frozenset(), repeat=1):
            g = group_evaluate(group_read(d, "macos", "head", "user", members, repeat, defaultdict(set), no_runner),
                               "macos", "head", "user", repeat, "")
            tests.clear()
            tests.update({(t["binary"], t["test"]): t for t in g["tests"]})
            return g["line"]

        a, b = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"]), leg(2, 2, ["b::z"], ["fail"])
        rows.append(("two partitions, one failure", "FAIL (1 failed: omp-shell b::z) run=3", verdict([a, b])))
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("two partitions, all passed", "PASS (3 passed in 1 of 1 repeats) run=3", verdict([a, b])))
        # Two partitions whose lists share a test: the shared test is no partition's (UNKNOWN, no observation), each run
        # of it is named as a test the list did not select, the partitions are named, and every other test stands. Red
        # before: the group had no test list (UNKNOWN), so a failure of an unshared test was not read.
        b = leg(2, 2, ["a::y", "b::z"], ["pass", "pass"])
        rows.append(("partitions that share a test: the shared test's runs named, each partition named",
                     "UNKNOWN (the reports hold 1 tests the list did not select: omp-shell a::y (PASS)) run=3 ignored=0 "
                     "(partition 1: its test list shares 1 test(s) with another partition's, each read as no partition's: "
                     "omp-shell a::y; partition 2: its test list shares 1 test(s)", verdict([a, b])))
        rows.append(("  the shared test reads UNKNOWN, the others as their partition read them", "UNKNOWN 0/1 PASS PASS",
                     f"{tests[('omp-shell', 'a::y')]['verdict']} {tests[('omp-shell', 'a::y')]['passed']}/1 "
                     f"{tests[('omp-shell', 'a::x')]['verdict']} {tests[('omp-shell', 'b::z')]['verdict']}"))
        rows.append(("  a failure of a test neither shares stands beside it", "FAIL (1 failed: omp-shell a::x) run=3 ignored=0 (and the "
                     "reports hold 1 tests the list did not select: omp-shell a::y (PASS))",
                     verdict([leg(1, 1, ["a::x", "a::y"], ["fail", "pass"]), b])))
        a = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"])
        # A partition's report that holds a test another partition's list selects: that run is a test its own list did
        # not select, named with its status, and never the other partition's status of the test. Red before: the
        # partitions' statuses were one dict per repeat, so the later partition's pass of b::z replaced the lone retry
        # of it in partition 1's report: PASS. The control: the partitions alone (the row "two partitions, all passed").
        a = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"], [("b::z", "lone")])
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("a partition's run of a test another partition selects is named, never that partition's status",
                     "UNKNOWN (leg 1: a case of a shape nextest does not write: omp-shell b::z (<rerunFailure>)) run=3 ignored=0 "
                     "(and the reports hold 1 tests the list did not select: omp-shell b::z (ERROR))", verdict([a, b])))
        rows.append(("  and the test's own partition still reads it", "PASS 1/1",
                     f"{tests[('omp-shell', 'b::z')]['verdict']} {tests[('omp-shell', 'b::z')]['passed']}/1"))
        # A test no list selects, failed in one partition's report and passed in the other's: the line reads both. Red
        # before: the later pass replaced the failure, and the line read (PASS).
        a = leg(1, 1, ["a::x", "a::y"], ["pass", "fail"], [("c::w", "fail")])
        b = leg(2, 2, ["b::z"], ["pass"], [("c::w", "pass")])
        rows.append(("a test no list selects, failed in one partition and passed in the other, reads both",
                     "FAIL (1 failed: omp-shell a::y) run=3 ignored=0 (and the reports hold 1 tests the list did not select: "
                     "omp-shell c::w (FAIL/PASS))", verdict([a, b])))
        a = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"])
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("  the control: the same partitions with no such run", "PASS (3 passed in 1 of 1 repeats) run=3",
                     verdict([a, b])))
        # A test runnable in one partition's list and ignored in another's is shared too: the other partition's pass of
        # its ignored copy never stands for the failure, and both runs are named; and the two lists give its ignored
        # differently, which is named first (list-differs). Red before: the guard compared runnable tests with runnable
        # ones and ignored with ignored, and partition 2's pass replaced partition 1's failure: PASS. The control: the
        # same partitions with no ignored copy read the failure.
        a = leg(1, 1, ["a::x", "a::y"], ["pass", "fail"])
        b = leg(2, 2, ["b::z"], ["pass"], [("a::y", "pass")], ignored=["a::y"])
        rows.append(("a test runnable in one partition and ignored in another is shared: UNKNOWN, never its pass",
                     "UNKNOWN (the test lists give 1 test(s) as ignored in one list and not in another, where a test's "
                     "#[ignore] is the same in every list of one build, so which list is right is not known: omp-shell a::y "
                     "(ignored in leg 2; not in leg 1)) run=3 ignored=1 (and the reports hold 1 tests the list did not "
                     "select: omp-shell a::y (FAIL/PASS))", verdict([a, b])))
        b = leg(2, 2, ["b::z"], ["pass"])
        rows.append(("  the control: with no ignored copy the failure stands", "FAIL (1 failed: omp-shell a::y) run=3",
                     verdict([a, b])))
        a = leg(1, 1, ["a::x", "a::y"], ["pass", "pass"])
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
        # A run outside the list beside a missing partition: the UNKNOWN line names both. Red before: the line named
        # only the partition.
        rows.append(("a missing partition beside a run outside the list: the line names both",
                     "UNKNOWN (no test list for partition 2 of 2: its tests are UNKNOWN) run=2 ignored=0 (and the reports "
                     "hold 1 tests the list did not select: omp-shell c::w (PASS)) (leg 6: no results",
                     verdict([leg(8, 1, ["a::x", "a::y"], ["pass", "pass"], [("c::w", "pass")]), gone(6, 2)], no_runner)))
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
        keeps its own output in its <flakyFailure> (tried), the passing attempt's is the case's own, in one
        <system-out> and one <system-err> as nextest keeps output (either may be empty; neither when both are)."""
        own = f"<system-out>{out}</system-out><system-err>{err}</system-err>" if out or err else ""
        inner = {"fail": '<failure type="test failure with exit code 101"/>',
                 "flaky": f'<flakyFailure type="test failure with exit code 101"><system-out>{tried}</system-out></flakyFailure>'}
        return f'<testcase classname="omp-shell" name="{name}">{inner.get(kind, "")}{own}</testcase>'

    def junit(*runs):
        return _counts("<testsuites>" + "".join(
            f'<testsuite name="omp-shell{f"@stress-{i}" if len(runs) > 1 else ""}">{"".join(r)}</testsuite>'
            for i, r in enumerate(runs)) + "</testsuites>")

    with tempfile.TemporaryDirectory() as d:
        def leg(n, part, tests, xml, count=1, parts=1, meta=""):
            """Leg n of the plan, partition part of parts, its repeats 1 to count; its meta.env as leg.sh
            writes it, with meta's lines."""
            f = Path(d) / f"pc-results-macos-head-user-{n}"
            f.mkdir(exist_ok=True)
            (f / "meta.env").write_text(f"platform=macos\ntree=head\nwho=user\nleg={n}\noffset=0\ncount={count}\n"
                                        f"partition={part}/{parts}\nlist_exit=0\nrun_exit={100 if '<failure' in xml else 0}\n"
                                        f"{meta}", encoding="utf-8")
            (f / "list.json").write_text(_list([("omp-shell", t) for t in tests]), encoding="utf-8")
            (f / "junit.xml").write_text(xml, encoding="utf-8")
            return {"platform": "macos", "tree": "head", "who": "user", "leg": n, "offset": 0, "count": count,
                    "partition": part, "partitions": parts}

        def outputs(members, repeat):
            g = group_evaluate(group_read(d, "macos", "head", "user", members, repeat, defaultdict(set)), "macos", "head",
                               "user", repeat, "")
            return {t["test"]: (t["passed"], t["outputs"]) for t in g["tests"]}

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
        # A partition's report that holds a test another partition selects: its output is not that test's. Red before:
        # the later partition's output of a::x replaced the output of the partition whose list selects it.
        b = leg(2, 2, ["b::z"], junit([case("b::z", "pass", "from 2\n"), case("a::x", "pass", "not its partition\n")]), parts=2)
        rows.append(("another partition's run of a test leaves its output alone", (1, ["from 1\n"]), outputs([a, b], 1)["a::x"]))
        for f in Path(d).iterdir():
            for g in f.iterdir():
                g.unlink()
            f.rmdir()
        # The report end to end: a stress run of 3 whose a::y fails in repeat 2 and passes on a retry
        # in repeat 3. passes.json holds as many outputs per test as tests.tsv's `passed`, each from
        # the repeat it counted; a pass with no kept output is null (no whole output: junit_read), never left out.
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
                     [("a::x", "3/3", ["x1\n", None, "x3\n"]), ("a::y", "2/3", ["y1\n", "y3\n"])],
                     [(r[4], r[6], next((p["outputs"] for p in passes if (p["platform"], p["tree"], p["user"], p["binary"], p["test"])
                                         == tuple(r[:5])), None)) for r in tsv]))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got == want else 'MISMATCH'} passes: {name}: {got!r}")
        bad |= got != want
    return int(bad)


def evaluate_selftest():
    """evaluate, field by field, on legs and builds as the jobs leave them, beside report() over the same folder: each
    build (usable, why, its first compiler error), each group's line as verdicts.tsv has it, its tests as tests.tsv has
    them, each observation with its leg, partition, repeat, status, retry elements, time and (for a pass) the output
    passes.json holds, each run outside a leg's own list, each leg, and each kind of thing a group did not read; and
    pc.py verdict, the same evaluator on one leg."""
    rows = []

    def case(name, kind="pass", out="", seconds="1"):
        inner = {"fail": '<failure type="test failure with exit code 101" message="first try"/>',
                 "refail": '<failure type="test failure with exit code 101" message="first try"/>'
                           '<rerunFailure type="test failure with exit code 101" message="the retry"/>',
                 "flaky": '<flakyFailure type="test failure with exit code 101" message="first try"/>',
                 "timeout": f'<failure type="{TIMEOUT_TYPE}"/>',
                 "lone": '<rerunFailure type="test failure with exit code 101"/>', "skip": "<skipped/>"}.get(kind, "")
        own = f"<system-out>{out}</system-out><system-err></system-err>" if out else ""
        return f'<testcase classname="omp-shell" name="{name}" time="{seconds}">{inner}{own}</testcase>'

    def junit(*runs, root=None, suite=None, names=None):
        """The report of RUNS (one list of cases per sub-run; more than one names suites @stress-N, or NAMES gives each
        suite's name), its counts as quick-junit writes them, then ROOT's and SUITE's (_counts)."""
        return _counts("<testsuites>" + "".join(
            f'<testsuite name="{names[i] if names else "omp-shell" + (f"@stress-{i}" if len(runs) > 1 else "")}">'
            f'{"".join(r)}</testsuite>' for i, r in enumerate(runs)) + "</testsuites>", root, suite)

    with tempfile.TemporaryDirectory() as top:
        def leg(d, n, tests, xml, part=1, parts=1, offset=0, count=1, meta="", ignored=(), tree="head", list_exit="0", says=None,
                gone=False, run_exit="auto", list_text=None, no_list=False):
            """Leg n of the plan (partition part of parts, repeats offset+1 to offset+count): its meta.env as leg.sh
            writes it (naming leg SAYS when given; nextest's exit RUN_EXIT, 100 when its report holds a <failure> or an
            <error> and else 0 for auto, no line for None or where meta gives one) with meta's lines, its list (TESTS, and
            IGNORED as ignored tests, or LIST_TEXT as its whole text; none with NO_LIST) and, when xml is not None, its
            JUnit report; GONE: a leg that left no folder."""
            plan = {"platform": "macos", "tree": tree, "who": "user", "leg": n, "offset": offset, "count": count,
                    "partition": part, "partitions": parts}
            if gone:
                return plan
            f = Path(d) / f"pc-results-macos-{tree}-user-{n}"
            f.mkdir(parents=True, exist_ok=True)
            if run_exit == "auto":
                run_exit = "100" if xml and ("<failure" in xml or "<error" in xml) else "0"
            said = f"run_exit={run_exit}\n" if run_exit is not None and "run_exit=" not in meta else ""
            (f / "meta.env").write_text(f"platform=macos\ntree={tree}\nwho=user\nleg={says or n}\noffset={offset}\ncount={count}\n"
                                        f"partition={part}/{parts}\nlist_exit={list_exit}\n{said}{meta}", encoding="utf-8")
            if not no_list:
                (f / "list.json").write_text(list_text if list_text is not None else _list(
                    [("omp-shell", t) for t in tests], [("omp-shell", t) for t in ignored]), encoding="utf-8")
            if xml is not None:
                (f / "junit.xml").write_text(xml, encoding="utf-8")
            return plan

        def run(name, legs, repeat=1, builds=(), extra=None):
            """report() and evaluate over legs (each leg(d, ...)'s args after d) in a folder of its own: (report()'s
            exit, evaluate's result, the report's folder)."""
            d = Path(top) / name
            d.mkdir()
            plans = [leg(d, *a, **k) for a, k in legs]
            for p, tree, rec, log in builds:
                b = d / f"pc-build-{p}-{tree}"
                b.mkdir()
                (b / "build.env").write_text(rec, encoding="utf-8")
                for t, text in (log or {}).items():
                    (b / f"build-{t}.log").write_text(text, encoding="utf-8")
            env = {"PC_REPEAT": str(repeat), "PC_LEGS": str(len(plans)), "PC_BUILDS_JSON": json.dumps(
                [{"platform": p, "tree": t} for p, t, _, _ in builds]), "PC_HEAD": "h", "PC_CRATES": "omp-shell",
                "PC_FILTER": "all()", "PC_RETRIES": "1", "PC_TIMEOUT_MINUTES": "10", "PC_AS_ROOT": "false",
                "PC_LEGS_JSON": json.dumps(plans), "PC_BASE": "", "PC_PLANT": "", "PC_PLANT_TREE": "", **(extra or {})}
            kept = {k: os.environ.get(k) for k in env}
            os.environ.update(env)
            try:
                with open(os.devnull, "w") as null, contextlib.redirect_stdout(null):
                    rc = report(d, d, d / "out")
                ev = evaluate(run_plan(os.environ), d, d)
            finally:
                for k, v in kept.items():
                    os.environ.pop(k) if v is None else os.environ.__setitem__(k, v)
            return rc, ev, d / "out"

        def kinds(g):
            return [u["kind"] for u in g["unread"]]

        def tests_of(g):
            return {t["test"]: t for t in g["tests"]}

        # A clean group: its line is verdicts.tsv's, nothing unread; its tests are tests.tsv's; each pass's output is
        # the one passes.json holds; and its leg.
        rc, ev, out = run("clean", [((1, ["a::x", "a::y"], junit([case("a::x", out="x said\n"), case("a::y")])),
                                     {"meta": "image=macos15/20261207.0585.1\nrun_seconds=7\nrun_exit=0\n"})])
        g = ev["groups"][0]
        tsv = [l.split("\t") for l in (out / "tests.tsv").read_text(encoding="utf-8").splitlines()[1:]]
        passes = json.loads((out / "passes.json").read_text(encoding="utf-8"))
        rows.append(("the run passed, as report()'s exit says", 0, rc))
        rows.append(("a clean group: its line is verdicts.tsv's, its verdict the line's first word, nothing unread",
                     ((out / "verdicts.tsv").read_text(encoding="utf-8").splitlines()[1].split("\t")[3], "PASS", True, []),
                     (g["line"], g["verdict"], g["complete"], g["unread"])))
        rows.append(("each test as tests.tsv has it",
                     [(r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10]) for r in tsv],
                     [(t["binary"], t["test"], t["verdict"], f"{t['passed']}/{t['of']}", str(t["counts"]["FLAKY"]),
                       str(t["counts"]["FAIL"]), str(t["counts"]["TIMEOUT"]),
                       str(t["counts"]["ERROR"] + t["counts"]["MISSING"] + t["counts"]["DUPLICATE"])) for t in g["tests"]]))
        rows.append(("each pass's output is passes.json's", [p["outputs"] for p in passes],
                     [[o["output"] for o in t["observations"] if o["status"] in ("PASS", "FLAKY")] for t in g["tests"]]))
        rows.append(("the leg", {"leg": 1, "partition": 1, "offset": 0, "count": 1, "state": "read", "why": "", "junit": "read",
                                 "cut": False, "dropped": None, "image": "macos15/20261207.0585.1", "run_seconds": "7",
                                 "run_exit": "0"}, g["legs"][0]))

        # A stress run of 3: each observation in repeat order, with its retry elements, the message of its first failed
        # attempt, its time (0.0 for a time that is no number) and, for a pass, its output; a failure has none.
        rc, ev, out = run("stress", [((1, ["a::x", "a::y"], junit(
            [case("a::x", seconds="nan"), case("a::y", out="y1\n", seconds="2.5")],
            [case("a::x"), case("a::y", "refail", out="y2\n")],
            [case("a::x"), case("a::y", "flaky", out="y3\n")])), {"count": 3})], repeat=3)
        t = tests_of(ev["groups"][0])
        rows.append(("a test's observations: repeat, status, flaky, rerun, first failure, seconds, output",
                     [(1, "PASS", 0, 0, "", 2.5, "y1\n"), (2, "FAIL", 0, 1, "first try", 1.0, None),
                      (3, "FLAKY", 1, 0, "first try", 1.0, "y3\n")],
                     [(o["repeat"], o["status"], o["flaky"], o["rerun"], o["first_failure"], o["seconds"], o["output"])
                      for o in t["a::y"]["observations"]]))
        rows.append(("  each with its leg and partition, no duplicate", [(1, 1, False)] * 3,
                     [(o["leg"], o["partition"], o["duplicate"]) for o in t["a::y"]["observations"]]))
        rows.append(("  a time that is no number reads 0.0", 0.0, t["a::x"]["observations"][0]["seconds"]))
        rows.append(("  the counts are the observations'",
                     ({"PASS": 1, "FLAKY": 1, "FAIL": 1, "TIMEOUT": 0, "ERROR": 0, "MISSING": 0, "DUPLICATE": 0}, "FAIL"),
                     (t["a::y"]["counts"], t["a::y"]["verdict"])))

        # Two partitions: a run of a test another partition selects, of a test no list selects, and of an ignored test
        # each go in `unselected`, never in the test's observations, and the group is not complete.
        rc, ev, out = run("partitions", [
            ((1, ["a::x"], junit([case("a::x"), case("b::z", "fail"), case("c::w", "fail"), case("a::i")])),
             {"parts": 2, "ignored": ["a::i"]}),
            ((2, ["b::z"], junit([case("b::z")])), {"part": 2, "parts": 2})])
        g = ev["groups"][0]
        rows.append(("runs outside a leg's list: test, status, listed elsewhere, ignored, leg, partition",
                     [("a::i", "PASS", False, True, 1, 1), ("b::z", "FAIL", True, False, 1, 1), ("c::w", "FAIL", False, False, 1, 1)],
                     [(u["test"], u["status"], u["listed_elsewhere"], u["ignored"], u["leg"], u["partition"]) for u in g["unselected"]]))
        rows.append(("  another partition's run is none of the test's observations", [(2, 2, "PASS")],
                     [(o["leg"], o["partition"], o["status"]) for o in tests_of(g)["b::z"]["observations"]]))
        rows.append(("  the group is not complete: unselected", (False, ["unselected"]), (g["complete"], kinds(g))))

        # A leg the deadline cut in its second repeat: the repeat it stopped gives no observation, and the leg says so.
        rc, ev, out = run("cut", [((1, ["a::x"], junit([case("a::x", out="r1\n")], [case("a::x", "fail")])),
                                   {"count": 2, "meta": "cancelled=deadline\n"})], repeat=2)
        g = ev["groups"][0]
        rows.append(("a cut leg: the stopped repeat gives no observation, the leg names it, the group reads cut, its "
                     "test unknown", ([1], True, 2, ["cut", "missing-repeat", "test-unknown"]),
                     ([o["repeat"] for o in tests_of(g)["a::x"]["observations"]], g["legs"][0]["cut"], g["legs"][0]["dropped"],
                      kinds(g))))

        # Each kind of thing a group did not read, with the leg's state where a leg was not read.
        rc, ev, out = run("no-list", [((1, ["a::x"], None), {"list_exit": "1"})])
        g = ev["groups"][0]
        rows.append(("a leg with no list: no-test-list, the partition, its note; the leg's state",
                     (["no-test-list", "unlisted-partition", "note"], "no-list", "none"),
                     (kinds(g), g["legs"][0]["state"], g["legs"][0]["junit"])))
        rc, ev, out = run("unlisted", [((1, ["a::x"], junit([case("a::x")])), {"parts": 2}),
                                       ((2, [], None), {"part": 2, "parts": 2, "gone": True})])
        g = ev["groups"][0]
        rows.append(("a partition whose leg left nothing: unlisted-partition and the leg's note; its state",
                     (["unlisted-partition", "note"], "no-list"), (kinds(g), g["legs"][1]["state"])))
        rc, ev, out = run("no-junit", [((1, ["a::x"], None), {})])
        g = ev["groups"][0]
        rows.append(("a leg with no JUnit report: missing-repeat and test-unknown; the leg's junit", (["missing-repeat", "test-unknown"], "missing"),
                     (kinds(g), g["legs"][0]["junit"])))
        rc, ev, out = run("lone", [((1, ["a::x", "a::y"], junit([case("a::x", "lone"), case("a::y")])), {"run_exit": "100"})])
        g = ev["groups"][0]
        rows.append(("a retry element alone: junit-shape naming the case and test-unknown; the observation reads ERROR",
                     (["junit-shape", "test-unknown"], "ERROR", True),
                     (kinds(g), tests_of(g)["a::x"]["observations"][0]["status"],
                      "a case of a shape nextest does not write: omp-shell a::x (<rerunFailure>)" in g["line"])))
        # A test the report holds twice in one repeat, failed and then passed: which case stands is not known, so neither
        # does: the test reads UNKNOWN (DUPLICATE), the group names the duplicate, and the run does not pass. Red before
        # (a13cf09d): the last case stood, PASS, and report() exited 0.
        rc, ev, out = run("twice", [((1, ["a::x"], junit([case("a::x", "fail"), case("a::x")])), {})])
        g = ev["groups"][0]
        rows.append(("a test failed and passed in one repeat: UNKNOWN, duplicate and test-unknown, the run not passed",
                     ("UNKNOWN", "UNKNOWN", 1, [True, True], ["duplicate", "test-unknown"], 1),
                     (g["verdict"], tests_of(g)["a::x"]["verdict"], tests_of(g)["a::x"]["counts"]["DUPLICATE"],
                      [o["duplicate"] for o in tests_of(g)["a::x"]["observations"]], kinds(g), rc)))
        # A test failed in repeat 1 and held twice (two passes) in repeat 2: the failure of repeat 1 stands (FAIL, its
        # observation no duplicate), and repeat 2 is unread. Red before (a13cf09d): the test's every observation read
        # as held twice, so its failure was unread.
        rc, ev, out = run("fail-then-twice", [((1, ["a::k", "a::o"], junit([case("a::k", "fail"), case("a::o")],
                                                                          [case("a::k"), case("a::k"), case("a::o")])),
                                               {"count": 2})], repeat=2)
        g = ev["groups"][0]
        k = tests_of(g)["a::k"]
        rows.append(("a failure in one repeat beside the test held twice in another: FAIL stands, the other repeat unread",
                     ("FAIL", 1, 1, [(1, False), (2, True), (2, True)], ["duplicate", "test-unknown"]),
                     (k["verdict"], k["counts"]["FAIL"], k["counts"]["DUPLICATE"], [(o["repeat"], o["duplicate"]) for o in k["observations"]],
                      kinds(g))))
        # nextest makes a suite as it adds its first case, so a run of nothing leaves a root with no suite.
        rc, ev, out = run("nothing", [((1, [], _counts("<testsuites></testsuites>")), {})])
        rows.append(("a list that selects nothing that runs: ran-nothing (and the empty report holds no repeat)",
                     ["ran-nothing", "missing-repeat"], kinds(ev["groups"][0])))
        rc, ev, out = run("wrong", [((1, ["a::x"], junit([case("a::x")])), {"says": 9})])
        g = ev["groups"][0]
        rows.append(("a meta.env of another leg: the leg's state, no-test-list", ("wrong-leg", ["no-test-list", "unlisted-partition", "note"]),
                     (g["legs"][0]["state"], kinds(g))))
        rc, ev, out = run("malformed", [((1, ["a::x"], junit([case("a::x")])), {"meta": "x=1\nx=2\n"})])
        g = ev["groups"][0]
        rows.append(("a malformed meta.env: the leg's state, no-test-list", ("malformed-meta", ["no-test-list", "unlisted-partition", "note"]),
                     (g["legs"][0]["state"], kinds(g))))
        # Two legs of one partition whose lists differ are both read: the test both lists select stands, and the test
        # one list lacks is unread in that leg's repeat and named (list-differs). Red before (1880d03b): the later leg
        # was read for nothing (its state list-differs), its repeat a gap.
        rc, ev, out = run("differs", [((1, ["a::x"], junit([case("a::x")])), {"count": 1}),
                                      ((2, ["a::x", "a::y"], junit([case("a::x"), case("a::y")])), {"offset": 1, "count": 1})], repeat=2)
        g = ev["groups"][0]
        rows.append(("two legs of one partition whose lists differ: both read, the test both select stands, the test one "
                     "list lacks unread in that leg's repeat and named",
                     ("read", "UNKNOWN", "PASS", (1, 1), ["list-differs", "test-unknown"], True),
                     (g["legs"][1]["state"], g["verdict"], tests_of(g)["a::x"]["verdict"],
                      (tests_of(g)["a::y"]["counts"]["PASS"], tests_of(g)["a::y"]["counts"]["MISSING"]), kinds(g),
                      "omp-shell a::y" in next((u["detail"] for u in g["unread"] if u["kind"] == "list-differs"), ""))))
        # A leg read for nothing (its meta.env malformed or another leg's) is a gap of its partition: the failure its
        # other leg read stands and is named, and the rejected leg's results are none of the group's (no run of it is a
        # run outside the list). Red before: the group had no test list, so the failure was not named (UNKNOWN).
        split = [((1, ["a::x", "a::y"], junit([case("a::x"), case("a::y", "fail")])), {"count": 1})]
        for what, more in (("malformed", {"meta": "x=1\nx=2\n"}), ("wrong", {"says": 9})):
            rc, ev, out = run(f"split-{what}", split + [((2, ["a::x", "a::y"], junit([case("a::x"), case("a::y"), case("a::z", "fail")])),
                                                         {"offset": 1, "count": 1, **more})], repeat=2)
            g = ev["groups"][0]
            rows.append((f"a split partition's leg read for nothing ({what}): the other leg's failure stands, named; the "
                         "leg's repeat a gap, none of its runs read",
                         ("FAIL", True, [], {"malformed": "malformed-meta", "wrong": "wrong-leg"}[what],
                          ["missing-repeat", "note", "test-unknown"]),
                         (g["verdict"], g["line"].startswith("FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (no JUnit report for "
                                                             "repeat 2)"), g["unselected"], g["legs"][1]["state"], kinds(g))))
        # A split partition's later leg whose list selects a test more, and whose report fails it: the failure stands
        # (the test reads FAIL, and MISSING in the first leg's repeat, whose list did not select it) beside the first
        # leg's failure, and the test is named (list-differs). Red before (1880d03b): the later leg was read for
        # nothing (list-differs), so its failure was lost: the line named a::y alone.
        rc, ev, out = run("split-differs", split + [((2, ["a::x", "a::y", "a::z"],
                                                      junit([case("a::x"), case("a::y"), case("a::z", "fail")])),
                                                     {"offset": 1, "count": 1})], repeat=2)
        g = ev["groups"][0]
        rows.append(("a split partition's later leg whose list selects a test more and fails it: its failure stands, the "
                     "test named (list-differs)",
                     ("FAIL", True, [], "read", ["list-differs", "test-unknown"]),
                     (g["verdict"], g["line"].startswith("FAIL (2 failed: omp-shell a::y, omp-shell a::z) run=3 ignored=0 "
                                                         "(partition 1: its legs' test lists select 1 test(s) differently, "
                                                         "each unread in the repeats of a leg whose list did not select it: "
                                                         "omp-shell a::z)"),
                      g["unselected"], g["legs"][1]["state"], kinds(g))))
        # Each leg's own list selects its cases: a later leg whose report holds a test only the first leg's list selects
        # (a::z), failed, ran it outside its own list (unselected, FAIL), and a::z reads MISSING in that repeat (UNKNOWN),
        # never as a run of its partition. Red before (1880d03b): the later leg was read for nothing, so its run was
        # named nowhere. The control: the later leg's list selects a::z too, so the run is an observation: a::z FAIL.
        for what, later, want in (("a test only the first leg's list selects", ["a::x", "a::y"], ("UNKNOWN", [("a::z", "FAIL")])),
                                  ("the control: both lists select it", ["a::x", "a::y", "a::z"], ("FAIL", []))):
            rc, ev, out = run(f"own-list-{len(rows)}", [
                ((1, ["a::x", "a::y", "a::z"], junit([case("a::x"), case("a::y"), case("a::z")])), {"count": 1}),
                ((2, later, junit([case("a::x"), case("a::y"), case("a::z", "fail")])), {"offset": 1, "count": 1})], repeat=2)
            g = ev["groups"][0]
            rows.append((f"a split partition's later leg that fails {what}: a::z's verdict, the runs outside a list", want,
                         (tests_of(g)["a::z"]["verdict"], [(x["test"], x["status"]) for x in g["unselected"]])))
        # Two legs of one partition whose lists run and ignore the same tests, one leaving an unrelated test to another
        # partition where the other gives it another reason: the reason decides no run, so no test is named as one the
        # lists select differently, and the later leg's failure is read. Red before (a6e8a2c4): the later leg was read
        # for nothing (list-differs), UNKNOWN. The control: its list runs a test more, which is named (list-differs),
        # and the failure of a test both select stands.
        u = [("omp-shell", "a::u")]
        xy = [("omp-shell", "a::x"), ("omp-shell", "a::y")]
        for what, tests, want in (("a test left to another partition by one leg only", ["a::x", "a::y"],
                                   ("read", "FAIL", False, False)),
                                  ("the control: a list that runs a test more", ["a::x", "a::y", "a::z"],
                                   ("read", "FAIL", False, True))):
            rc, ev, out = run(f"reason-{len(rows)}", [
                ((1, [], junit([case("a::x"), case("a::y")])),
                 {"parts": 2, "count": 1, "list_text": _list(xy, (), u).replace('"reason": "partition"', '"reason": "string"')}),
                ((2, [], junit([case(t, "fail" if t == "a::y" else "pass") for t in tests])),
                 {"parts": 2, "offset": 1, "count": 1, "list_text": _list([("omp-shell", t) for t in tests], (), u)}),
                ((3, [], junit([case("a::u")], [case("a::u")])), {"part": 2, "parts": 2, "count": 2, "list_text": _list(u, (), xy)})],
                repeat=2)
            g = ev["groups"][0]
            rows.append((f"partition lists: {what}: the later leg", want,
                         (g["legs"][1]["state"], g["verdict"], "partition-orphan" in kinds(g), "list-differs" in kinds(g))))
        # A partition whose legs' lists differ keeps each leg's report: the failure of a test both lists select stands
        # whichever leg ran it, whether the first leg left a report, none, or one that cannot be read. Red before
        # (1880d03b): with its report, the first leg gave the partition's list and the later leg was read for nothing,
        # so its failure was lost (UNKNOWN); with no report (a6e8a2c4), the first leg's list rejected the later leg. The
        # control: the later leg's run of that test passes, so the test reads PASS and only the test one list lacks is
        # unread (UNKNOWN).
        for what, first, fails, want in (
                ("a first leg with a list and no report", None, True, ("read", "missing", "read", "FAIL", "FAIL")),
                ("a first leg whose report cannot be read", "<testsuites", True, ("read", "unreadable", "read", "FAIL", "FAIL")),
                ("a first leg with its report", junit([case("a::x"), case("a::y")]), True, ("read", "read", "read", "FAIL", "FAIL")),
                ("the control: a first leg with its report, the later run of a::y passing", junit([case("a::x"), case("a::y")]),
                 False, ("read", "read", "read", "UNKNOWN", "PASS"))):
            rc, ev, out = run(f"first-{len(rows)}", [((1, ["a::x", "a::y"], first), {"count": 1}),
                                                     ((2, ["a::x", "a::y", "a::z"],
                                                       junit([case("a::x"), case("a::y", "fail" if fails else "pass"),
                                                              case("a::z")])),
                                                      {"offset": 1, "count": 1})], repeat=2)
            g = ev["groups"][0]
            rows.append((f"partition lists: {what}, beside a later leg whose list selects a test more: both read, a::y as "
                         "its runs read", want,
                         (g["legs"][0]["state"], g["legs"][0]["junit"], g["legs"][1]["state"], g["verdict"],
                          tests_of(g)["a::y"]["verdict"])))
        # nextest's exit beside its report, both ways (exit 0: no test failed, timed out or could not start, a pass on a
        # retry too; 100: one did): a run that exited 0 beside a failure, 100 beside none, with any other code, or whose
        # meta.env names no exit, is not read whole (run-exit), and the group never reads PASS; a failure it read
        # stands. Red before: PASS for 137 beside a pass (the join); nothing unread for exit 0 beside a failure
        # (a13cf09d). The controls: exit 0 beside passes (and beside a flaky pass) is PASS or FLAKY, and exit 100 beside
        # a failure is the failure, with nothing more unread.
        for exit_, kind, want in (("137", "pass", ("UNKNOWN", "UNKNOWN (leg 1: nextest exited '137', yet its report holds no "
                                                               "failure, timeout or error) run=1", ["run-exit"])),
                                  ("137", "fail", ("FAIL", "FAIL (1 failed: omp-shell a::x) run=1 ignored=0 (leg 1: nextest "
                                                           "exited '137', which no failure in its report explains", ["run-exit"])),
                                  ("100", "pass", ("UNKNOWN", "UNKNOWN (leg 1: nextest exited '100', yet its report holds no "
                                                              "failure, timeout or error) run=1", ["run-exit"])),
                                  ("0", "fail", ("FAIL", "FAIL (1 failed: omp-shell a::x) run=1 ignored=0 (leg 1: nextest "
                                                         "exited '0', yet its report holds a failure, timeout or error)", ["run-exit"])),
                                  ("0", "timeout", ("TIMEOUT", "TIMEOUT (1 past the time bound: omp-shell a::x) run=1 ignored=0 "
                                                               "(leg 1: nextest exited '0', yet its report holds a failure",
                                                    ["run-exit"])),
                                  ("x1", "pass", ("UNKNOWN", "UNKNOWN (leg 1: nextest exited 'x1', yet its report holds no", ["run-exit"])),
                                  (None, "pass", ("UNKNOWN", "UNKNOWN (leg 1: its meta.env names no nextest exit) run=1",
                                                  ["run-exit"])),
                                  ("0", "pass", ("PASS", "PASS (1 passed", [])),
                                  ("0", "flaky", ("FLAKY", "FLAKY (1 passed only on a retry", [])),
                                  ("100", "fail", ("FAIL", "FAIL (1 failed", []))):
            rc, ev, out = run(f"exit-{exit_}-{kind}", [((1, ["a::x"], junit([case("a::x", kind)])), {"run_exit": exit_})])
            g = ev["groups"][0]
            rows.append((f"nextest's exit {exit_} beside a {kind}: the verdict, its line, run-exit where the exit says more",
                         want, (g["verdict"], g["line"][:len(want[1])], kinds(g))))
        # A test that failed in one repeat and is missing from another repeat's report: its verdict is FAIL, and it is
        # unread all the same (test-unknown). Red before: nothing unread.
        rc, ev, out = run("fail-missing", [((1, ["a::k", "a::p"], junit([case("a::k", "fail"), case("a::p")], [case("a::p")])),
                                            {"count": 2})], repeat=2)
        g = ev["groups"][0]
        rows.append(("a test failed in one repeat and missing from another's report: FAIL, and test-unknown",
                     ("FAIL", 1, 1, ["test-unknown"]),
                     (tests_of(g)["a::k"]["verdict"], tests_of(g)["a::k"]["counts"]["FAIL"], tests_of(g)["a::k"]["counts"]["MISSING"],
                      kinds(g))))
        # A split partition's leg whose test list is not of the pinned nextest's shape: its list cannot be read, a gap of
        # its partition, the other leg's failure stands, named, and the leg's report is kept: each run in it is a run
        # its list did not select (unselected). Red before: pc.py raised AttributeError and wrote no report at all (the
        # join, for `[]`); a list with no rust-suites, or with a filter-match of no known form, was read as one that
        # selects nothing or excludes the test (a13cf09d), so the other leg's list differed and its failure was not
        # read; the leg's report was not read (1880d03b). The control: the same leg with the list as nextest writes it
        # (the row "split-differs" above reads its list).
        whole_list = json.loads(_list([("omp-shell", "a::x"), ("omp-shell", "a::y")]))

        def changed(change):
            data = json.loads(json.dumps(whole_list))
            change(data)
            return json.dumps(data)

        cases_of = lambda data: data["rust-suites"]["omp-shell"]["testcases"]
        for what, text in (("[]", "[]"), ("{}", "{}"), ("rust-suites a list", '{"rust-suites": []}'),
                           ("no rust-build-meta", changed(lambda d: d.pop("rust-build-meta"))),
                           ("no test-count", changed(lambda d: d.pop("test-count"))),
                           ("a test-count of another number", changed(lambda d: d.update({"test-count": 3}))),
                           ("a test-count of true", changed(lambda d: d.update({"test-count": True}))),
                           ("testcases a list", changed(lambda d: d["rust-suites"]["omp-shell"].update(testcases=[1]))),
                           ("a case that is a list", changed(lambda d: cases_of(d).update({"a::x": []}))),
                           ("a filter-match of []", changed(lambda d: cases_of(d)["a::x"].update({"filter-match": []}))),
                           ("a filter-match status of []", changed(lambda d: cases_of(d)["a::x"].update({"filter-match": {"status": []}}))),
                           ("a mismatch of no known reason", changed(lambda d: cases_of(d)["a::x"].update(
                               {"filter-match": {"status": "mismatch", "reason": "whim"}}))),
                           ("an ignored of 0", changed(lambda d: cases_of(d)["a::x"].update({"ignored": 0}))),
                           ("a suite of another binary id", changed(lambda d: d["rust-suites"]["omp-shell"].update({"binary-id": "x"}))),
                           ("a suite of another status", changed(lambda d: d["rust-suites"]["omp-shell"].update({"status": "lost"}))),
                           ("a key given twice", _list([("omp-shell", "a::x"), ("omp-shell", "a::y")])[:-1] + ', "test-count": 2}')):
            rc, ev, out = run(f"list-shape-{len(rows)}", split + [((2, [], junit([case("a::x"), case("a::y")])),
                                                                   {"offset": 1, "count": 1, "list_text": text})], repeat=2)
            g = ev["groups"][0]
            rows.append((f"a split partition's leg whose list is {what}: list-unreadable, the other leg's failure named, "
                         "its runs unselected",
                         ("FAIL", True, "list-unreadable", ["missing-repeat", "note", "unselected", "test-unknown"]),
                         (g["verdict"], g["line"].startswith("FAIL (1 failed: omp-shell a::y) run=2 ignored=0 (no JUnit report for "
                                                             "repeat 2)"), g["legs"][1]["state"], kinds(g))))
        # A JUnit report whose counts are not quick-junit's for what it holds (tests, failures, errors and skipped of the
        # root and of each suite, each written as ASCII digits): junit-count, and the group never reads PASS; a failure it
        # holds stands; a count that is no number never stops the report. Red before: PASS (the join); PASS for a skipped
        # count and a count of letters, and no report at all for a count of `²` (a13cf09d). The control: the counts as
        # nextest writes them.
        for what, cases, root_over, suite_over, want in (
                ("a suite declaring 2 tests and 1 failure, holding 1 pass", [case("a::x")], None, {"tests": "2", "failures": "1"},
                 ("UNKNOWN", ["junit-count"])),
                ("a suite declaring 1 failure, holding 1 pass", [case("a::x")], None, {"failures": "1"}, ("UNKNOWN", ["junit-count"])),
                ("the root declaring 2 tests, holding 1", [case("a::x")], {"tests": "2"}, None, ("UNKNOWN", ["junit-count"])),
                ("a suite declaring 1 error, holding 1 pass", [case("a::x")], None, {"errors": "1"}, ("UNKNOWN", ["junit-count"])),
                ("a suite declaring 1 skipped, holding 1 pass", [case("a::x")], None, {"skipped": "1"}, ("UNKNOWN", ["junit-count"])),
                ("a suite declaring failures `broken`", [case("a::x")], None, {"failures": "broken"}, ("UNKNOWN", ["junit-count"])),
                ("a suite declaring tests `²`", [case("a::x")], None, {"tests": "²"}, ("UNKNOWN", ["junit-count"])),
                ("a root with no counts", [case("a::x")], dict.fromkeys(JUNIT_COUNTS), None, ("UNKNOWN", ["junit-count"])),
                ("a suite declaring 1 test, holding 2, one failed", [case("a::x", "fail"), case("a::y")], None, {"tests": "1"},
                 ("FAIL", ["junit-count"])),
                ("the control: the counts as nextest writes them", [case("a::x", "fail"), case("a::y")], None, None, ("FAIL", []))):
            rc, ev, out = run(f"declared-{len(rows)}", [((1, ["a::x", "a::y"][:len(cases)], junit(cases, root=root_over, suite=suite_over)), {})])
            g = ev["groups"][0]
            rows.append((f"a JUnit report's counts: {what}", want, (g["verdict"], sorted(set(kinds(g))))))
        # A JUnit report holding a suite that is no repeat of its leg (a plain leg's suite named @stress-N, a stress leg's
        # suite beyond its count, a suite of another binary than its cases): junit-shape, naming each case it holds and
        # what failed there, and none of its cases counts. Red before (a13cf09d): the extra suite's failure was dropped
        # and the leg read KNOWN beside the other suite's failure. The control: the stress leg's own two suites read.
        for what, xml, count, want in (
                ("a plain leg whose report holds two stress suites", junit([case("a::k", "fail"), case("a::p")],
                                                                           [case("a::k"), case("a::p", "fail")]), 1,
                 ("UNKNOWN", ["junit-shape", "missing-repeat", "test-unknown"], True)),
                ("a stress leg of 2 whose report holds a third suite", junit([case("a::k", "fail"), case("a::p")],
                                                                             [case("a::k", "fail"), case("a::p")],
                                                                             [case("a::k"), case("a::p", "fail")]), 2,
                 ("FAIL", ["junit-shape"], True)),
                ("a suite whose cases name another binary", junit([case("a::k"), case("a::p", "fail")],
                                                                  names=["omp-shell::other"]), 1,
                 ("UNKNOWN", ["junit-shape", "missing-repeat", "test-unknown"], True)),
                ("the control: a stress leg of 2 with its two suites", junit([case("a::k", "fail"), case("a::p")],
                                                                             [case("a::k", "fail"), case("a::p")]), 2,
                 ("FAIL", [], False))):
            rc, ev, out = run(f"suites-{len(rows)}", [((1, ["a::k", "a::p"], xml), {"count": count})], repeat=count)
            g = ev["groups"][0]
            rows.append((f"a report's suites: {what}", want,
                         (g["verdict"], sorted(set(kinds(g))), "omp-shell a::p (FAIL)" in g["line"])))
        # A suite that is no repeat of its leg and holds no case (a plain leg's report holding an empty
        # `omp-shell@stress-1`): junit-shape, so the group never reads PASS. Red before (cf5f34cf): PASS. The control: the
        # same report without that suite.
        for what, names, runs, want in (
                ("a plain leg's report holding an empty stress suite", ["omp-shell", "omp-shell@stress-1"], ([case("a::x")], []),
                 ("UNKNOWN", ["junit-shape"], True)),
                ("the control: its one suite", ["omp-shell"], ([case("a::x")],), ("PASS", [], False))):
            rc, ev, out = run(f"empty-suite-{len(rows)}", [((1, ["a::x"], junit(*runs, names=names)), {})])
            g = ev["groups"][0]
            rows.append((f"a report's suites: {what}", want, (g["verdict"], kinds(g), "is no repeat of this leg of 1 (a suite "
                                                                                      "of another name), and holds no case" in g["line"])))
        # A suite of no repeat names each case of it that did not pass or skip, however many passed before it, then at
        # most 10 others. Red before (cf5f34cf): the failure at position 13 was not named.
        many = [case(f"a::p{i}") for i in range(12)] + [case("a::f", "fail")]
        rc, ev, out = run("stray-many", [((1, ["a::k"], junit([case("a::k")], many, names=["omp-shell", "omp-shell@stress-0"])),
                                          {})])
        shape = next((u["detail"] for u in ev["groups"][0]["unread"] if u["kind"] == "junit-shape"), "")
        rows.append(("a suite of no repeat names each case that did not pass, then 10 others", (True, True, 11),
                     ("omp-shell a::f (FAIL)" in shape, shape.endswith(" ... 2 more"), shape.count(" (PASS)") + shape.count(" (FAIL)"))))
        # Suites nextest does not write (it names each suite by its key, one suite per key, and makes a suite as it adds
        # its first case; quick-junit writes a suite's <properties>, <system-out> and <system-err> at most once each): a
        # suite with no name, one with no case, a name given twice, two <system-out> in a suite. Each is junit-shape, so
        # the group never reads PASS. Red before (a6e8a2c4): PASS for each, but the suite with no name holding a case:
        # UNKNOWN, its case read as a run outside the list, not junit-shape. The control: a suite with its
        # <properties>, one <system-out> and one <system-err>.
        empty = ' tests="0" skipped="0" errors="0" failures="0"/></testsuites>'
        for what, tests, xml, want in (
                ("a suite with no name, holding no case", ["a::x"],
                 junit([case("a::x")]).replace("</testsuites>", "<testsuite" + empty), ("UNKNOWN", ["junit-shape"])),
                ("a suite with no name holding a case of no classname: a suite of no repeat, not a run outside the list",
                 ["a::x"], _counts('<testsuites><testsuite name="omp-shell">' + case("a::x") + '</testsuite><testsuite>'
                                   '<testcase classname="" name="a::h" time="1"/></testsuite></testsuites>'),
                 ("UNKNOWN", ["junit-shape"])),
                ("a suite holding no case", ["a::x"],
                 junit([case("a::x")]).replace("</testsuites>", '<testsuite name="omp-shell::other"' + empty),
                 ("UNKNOWN", ["junit-shape"])),
                ("a suite name given twice", ["a::x", "a::y"], junit([case("a::x")], [case("a::y")], names=["omp-shell", "omp-shell"]),
                 ("UNKNOWN", ["junit-shape"])),
                ("two <system-out> in a suite", ["a::x"],
                 junit([case("a::x")]).replace("</testsuite>", "<system-out>a</system-out><system-out>b</system-out></testsuite>"),
                 ("UNKNOWN", ["junit-shape"])),
                ("the control: a suite with its <properties>, one <system-out> and one <system-err>", ["a::x"],
                 junit([case("a::x")]).replace("</testsuite>", '<properties><property name="command" value="x"/></properties>'
                                                               "<system-out>a</system-out><system-err>b</system-err></testsuite>"),
                 ("PASS", []))):
            rc, ev, out = run(f"suite-shape-{len(rows)}", [((1, tests, xml), {})])
            rows.append((f"a report's suites: {what}", want, (ev["groups"][0]["verdict"], sorted(set(kinds(ev["groups"][0]))))))

        def swap(xml, name, inner):
            """XML with the case NAME's own elements replaced by INNER, its counts left as written."""
            new, n = re.subn(rf'(<testcase classname="omp-shell" name="{re.escape(name)}"[^>]*?)(?: ?/>|>.*?</testcase>)',
                             lambda m: f"{m[1]}>{inner}</testcase>", xml, count=1, flags=re.S)
            assert n == 1, name
            return new

        # Each element inside a suite's or a case's own element that quick-junit (0.8, nextest 0.9.151's; serialize.rs)
        # does not write there, writes there at most once and the report holds twice, or that holds elements itself:
        # junit-shape, so what it holds (a failed case, a skip line) never reads PASS, KNOWN or whole, and a failure read
        # beside it stands. Red before (cf5f34cf): PASS for a failed case inside the suite's <properties> and for an
        # element inside a pass's <system-out>; FAIL or FLAKY with nothing unread for an element inside a <failure>, two
        # <system-out> in a <rerunFailure> and a case inside a <flakyFailure>. The controls: quick-junit's own shapes (a
        # suite's <properties> of <property> elements, a <flakyFailure> holding text, its <stackTrace>, <system-out> and
        # <system-err>). Each case keeps its own output in one <system-out> and one <system-err>, as nextest does, so the
        # wrapper check does not read junit-shape in place of the check each row is for.
        fail_type = 'type="test failure with exit code 101"'
        for what, xml, want in (
                ("a failed case inside the suite's <properties>", junit([case("a::x")]).replace(
                    "</testsuite>", f'<properties><testcase classname="omp-shell" name="a::h"><failure {fail_type} '
                                    'message="hidden"/></testcase></properties></testsuite>'), ("UNKNOWN", ["junit-shape"])),
                ("an element inside a pass's <system-out>", swap(junit([case("a::x")]), "a::x",
                                                                 "<system-out>running 1 test\n<i/>skipped: no tty\n</system-out>"
                                                                 "<system-err></system-err>"),
                 ("UNKNOWN", ["junit-shape"])),
                ("a case inside a <failure>", swap(junit([case("a::x", "fail")]), "a::x",
                                                   f'<failure {fail_type} message="m"><testcase classname="omp-shell" name="a::h"/></failure>'),
                 ("FAIL", ["junit-shape"])),
                ("two <system-out> in a <rerunFailure>", swap(junit([case("a::x", "refail")]), "a::x",
                                                              f'<failure {fail_type} message="m"/><rerunFailure {fail_type} message="r">'
                                                              "<system-out>a</system-out><system-out>b</system-out></rerunFailure>"),
                 ("FAIL", ["junit-shape"])),
                ("a case inside a <flakyFailure>", swap(junit([case("a::x", "flaky")]), "a::x",
                                                        f'<flakyFailure {fail_type} message="m"><testcase classname="omp-shell" '
                                                        'name="a::h"/></flakyFailure><system-out>running 1 test\n</system-out>'
                                                        "<system-err></system-err>"),
                 ("UNKNOWN", ["junit-shape"])),
                ("an element inside a <flakyFailure>'s <system-out>", swap(junit([case("a::x", "flaky")]), "a::x",
                                                                          f'<flakyFailure {fail_type} message="m"><system-out>a<i/>b'
                                                                          "</system-out></flakyFailure><system-out>running 1 test\n"
                                                                          "</system-out><system-err></system-err>"),
                 ("UNKNOWN", ["junit-shape"])),
                # An element with no text beside it, so only the element check can see it (the text check of round
                # 10 also reads the rows above, whose elements have text after them).
                ("an element with no text beside it inside a <flakyFailure>'s <system-out>",
                 swap(junit([case("a::x", "flaky")]), "a::x", f'<flakyFailure {fail_type} message="m"><system-out><i/>'
                                                              "</system-out></flakyFailure><system-out>running 1 test\n"
                                                              "</system-out><system-err></system-err>"),
                 ("UNKNOWN", ["junit-shape"])),
                ("the control: a suite's <properties> of <property> elements", junit([case("a::x")]).replace(
                    "</testsuite>", '<properties><property name="command" value="x"/><property name="args" value=""/></properties>'
                                    "</testsuite>"), ("PASS", [])),
                ("the control: a <flakyFailure> holding text, its <stackTrace>, <system-out> and <system-err>",
                 swap(junit([case("a::x", "flaky")]), "a::x", f'<flakyFailure {fail_type} message="m">first try<stackTrace>at a'
                                                              "</stackTrace><system-out>o</system-out><system-err>e</system-err>"
                                                              "</flakyFailure><system-out>running 1 test\n</system-out>"
                                                              "<system-err></system-err>"),
                 ("FLAKY", []))):
            # nextest's exit for what the cases its suite holds read (the hidden case is none of them).
            rc, ev, out = run(f"inner-{len(rows)}", [((1, ["a::x"], xml), {"run_exit": "100" if want[0] == "FAIL" else "0"})])
            g = ev["groups"][0]
            rows.append((f"inside a report's elements: {what}", want, (g["verdict"], sorted(set(kinds(g))))))
        # A test each partition's test list leaves to another partition (filter-match mismatch, reason partition): no
        # partition ran it, so the group never reads PASS (partition-orphan, naming it). Red before (cf5f34cf): PASS. The
        # control: the same lists with partition 3 owning it, as nextest's count partitioner gives each test one.
        for what, owned, want in (("each list leaves a test to another partition", False, ("UNKNOWN", ["partition-orphan"], True)),
                                  ("the control: partition 3 owns it", True, ("PASS", [], False))):
            legs = []
            for p, mine in ((1, "a::x"), (2, "a::y"), (3, "a::z")):
                runs = [mine] + (["a::o"] if p == 3 and owned else [])
                rest = [t for t in ("a::x", "a::y", "a::z", "a::o") if t not in runs]
                legs.append(((p, [], junit([case(t) for t in runs])),
                             {"part": p, "parts": 3, "list_text": _list([("omp-shell", t) for t in runs], (),
                                                                        [("omp-shell", t) for t in rest])}))
            rc, ev, out = run(f"orphan-{len(rows)}", legs)
            g = ev["groups"][0]
            rows.append((f"partition lists: {what}", want, (g["verdict"], kinds(g), "omp-shell a::o" in g["line"])))
        # A fault reading one leg's report that is no parse error (an XML declaration naming an encoding Python has no
        # codec for: LookupError) makes that report unreadable alone: the other leg's failure stands. Red before
        # (cf5f34cf): the fault left evaluate, and sc.py read every row UNKNOWN. The control: a report cut short (an XML
        # syntax error, which was read so before).
        for what, bad in (("whose XML declaration names an encoding Python has no codec for",
                           '<?xml version="1.0" encoding="bogus"?>' + junit([case("a::q")])),
                          ("the control: cut short", junit([case("a::q")])[:-6])):
            rc, ev, out = run(f"fault-{len(rows)}", [((1, ["a::k"], junit([case("a::k", "fail")])), {"parts": 2}),
                                                     ((2, ["a::q"], bad), {"part": 2, "parts": 2})])
            g = ev["groups"][0]
            rows.append((f"a leg's report {what}: unreadable, the other leg's failure stands", ("FAIL", "unreadable", True),
                         (g["verdict"], g["legs"][1]["junit"], g["line"].startswith("FAIL (1 failed: omp-shell a::k)"))))
        # A fault leg_read does not expect (a leg's meta.env, or a build record, that cannot be opened) is that leg's or
        # build's alone: the leg is unreadable, named, and the other leg's failure stands; the build is unusable, named.
        # Red before (cf5f34cf): the fault left evaluate.
        real_kv = read_kv

        def kv_fault(path):
            if path.name == "build.env" or (path.name == "meta.env" and path.parent.name.endswith("-2")):
                raise PermissionError(13, "Permission denied", path.name)
            return real_kv(path)

        globals()["read_kv"] = kv_fault
        try:
            rc, ev, out = run("fault-kv", [((1, ["a::k"], junit([case("a::k", "fail")])), {"parts": 2}),
                                           ((2, ["a::q"], junit([case("a::q")])), {"part": 2, "parts": 2})],
                              builds=[("macos", "head", "exit=0\nsha=h\n", None)])
        finally:
            globals()["read_kv"] = real_kv
        b, g = ev["builds"][0], ev["groups"][0]
        rows.append(("a leg's meta.env and a build record that cannot be opened: the leg unreadable, the build unusable, "
                     "the other leg's failure read",
                     ("unreadable", "leg 2: its artifacts could not be read (PermissionError: [Errno 13] Permission denied: "
                      "'meta.env')", False, "its build record is malformed: it cannot be read (PermissionError: [Errno 13] "
                      "Permission denied: 'build.env')", True),
                     (g["legs"][1]["state"], g["legs"][1]["why"], b["usable"], b["why"],
                      "its legs read: FAIL (1 failed: omp-shell a::k)" in g["line"])))
        # A run of a test its leg's list did not select that the report holds twice in a repeat (failed, then skipped):
        # each case in unselected as a duplicate, so unselected and duplicate are named and the line names the test.
        rc, ev, out = run("twice-skipped", [((1, ["a::k"], junit([case("a::k", "fail"), case("a::p", "fail"), case("a::p", "skip")])),
                                             {})])
        g = ev["groups"][0]
        rows.append(("a run outside the list held twice, failed then skipped: each case in unselected, a duplicate, named",
                     ([("a::p", "FAIL", True), ("a::p", "SKIPPED", True)], ["duplicate", "unselected"], True),
                     ([(u["test"], u["status"], u["duplicate"]) for u in g["unselected"]], kinds(g),
                      "omp-shell a::p (FAIL/SKIPPED)" in g["line"])))
        # A run outside the list held twice in one repeat, both cases skipped: which stands is not known, so it is a run
        # outside the list all the same (unselected, a duplicate, named), never dropped as a skip.
        rc, ev, out = run("twice-both-skipped", [((1, ["a::k"], junit([case("a::k"), case("a::p", "skip"), case("a::p", "skip")])),
                                                  {})])
        g = ev["groups"][0]
        rows.append(("a run outside the list held twice, both skipped: in unselected, a duplicate, named",
                     (["duplicate", "unselected"], True), (kinds(g), "omp-shell a::p (SKIPPED)" in g["line"])))
        # A test failed in its own partition while another partition's report holds it twice (two passes) outside its
        # list: the failure stands (FAIL, named first), and the runs outside the list are named, each a duplicate.
        rc, ev, out = run("fail-beside-twice", [((1, ["a::k", "a::o"], junit([case("a::k", "fail"), case("a::o")])), {"parts": 2}),
                                                ((2, ["a::q"], junit([case("a::q"), case("a::k"), case("a::k")])), {"part": 2, "parts": 2})])
        g = ev["groups"][0]
        rows.append(("a failure in its own partition beside two passes of it in another's report: FAIL stands",
                     ("FAIL", True, [("a::k", "PASS", True)] * 2, ["duplicate", "unselected"]),
                     (tests_of(g)["a::k"]["verdict"], g["line"].startswith("FAIL (1 failed: omp-shell a::k) run=3"),
                      [(u["test"], u["status"], u["duplicate"]) for u in g["unselected"]], kinds(g))))
        # Two partitions whose lists share a test: it is no partition's (no observation, UNKNOWN), each run of it is in
        # unselected with `shared`, and a failure of another test stands. Red before: no test list, the failure unread.
        rc, ev, out = run("shared", [((1, ["a::k", "a::s"], junit([case("a::k", "fail"), case("a::s")])), {"parts": 2}),
                                     ((2, ["a::s", "a::q"], junit([case("a::s", "fail"), case("a::q")])), {"part": 2, "parts": 2})])
        g = ev["groups"][0]
        rows.append(("partitions that share a test: the shared test UNKNOWN with no observation, its runs shared, the "
                     "other failure stands",
                     ("FAIL", True, ("UNKNOWN", []), [("a::s", "PASS", 1, True, True), ("a::s", "FAIL", 2, True, True)],
                      ["note", "note", "unselected", "test-unknown"]),
                     (g["verdict"], g["line"].startswith("FAIL (1 failed: omp-shell a::k) run=3 ignored=0"),
                      (tests_of(g)["a::s"]["verdict"], tests_of(g)["a::s"]["observations"]),
                      [(u["test"], u["status"], u["partition"], u["shared"], u["listed_elsewhere"]) for u in g["unselected"]],
                      kinds(g))))
        # A split partition's leg whose list differs and whose deadline cut it: it is read, its record keeps its cut, the
        # cut is named, the repeat it stopped is a gap, and the other leg's failure stands. Red before (1880d03b): the leg
        # was read for nothing, and no cut was named.
        rc, ev, out = run("differs-cut", split + [((2, ["a::x", "a::y", "a::z"], junit([case("a::x"), case("a::y"), case("a::z")])),
                                                  {"offset": 1, "count": 1, "meta": "cancelled=deadline\n"})], repeat=2)
        g = ev["groups"][0]
        rows.append(("a split partition's leg whose list differs, cut by its deadline: read, its record cut, the cut named, "
                     "the other leg's failure named",
                     ("FAIL", "read", True, ["cut", "missing-repeat", "list-differs", "test-unknown"]),
                     (g["verdict"], g["legs"][1]["state"], g["legs"][1]["cut"], kinds(g))))
        # A list that selects nothing that runs beside a failed run of a test it did not select: the line names the run.
        rc, ev, out = run("nothing-beside", [((1, [], junit([case("a::p", "fail")])), {})])
        rows.append(("a list that selects nothing beside a failed run of another test: the line names the run",
                     "UNKNOWN (ran nothing: the filter selects no test that runs here) run=0 ignored=0 (and the reports hold "
                     "1 tests the list did not select: omp-shell a::p (FAIL))", ev["groups"][0]["line"]))

        # Builds: a usable head, its plant that failed, and a base that failed with its first compiler error; the
        # base's group reads its build first among what it did not read.
        rc, ev, out = run("builds", [((1, ["a::x"], junit([case("a::x")])), {"tree": "base"})], builds=[
            ("macos", "head", "exit=0\nsha=h\nimage=macos15/20261207.0585.1\nplant_tree=t\nplant_exit=101\n",
             {"plant": "   Compiling x v0.1.0\nerror: expected `;`, found `}`\n --> src/a.rs:4:2\n"}),
            ("macos", "base", "exit=101\nsha=b\nimage=macos15/20261207.0585.1\n",
             {"base": "   Compiling x v0.1.0\nwarning: unused\nerror[E0308]: mismatched types\n  --> src/lib.rs:3:5\n"})],
            extra={"PC_BASE": "b", "PC_PLANT": "p", "PC_PLANT_TREE": "t"})
        rows.append(("each build: tree, usable, why, exit, sha, planted tree, first compiler error",
                     [("head", True, "", "0", "h", "", ""),
                      ("plant", False, "the plant build: 101", "101", "h", "t", "error: expected `;`, found `}` at src/a.rs:4:2"),
                      ("base", False, "the build failed (exit 101)", "101", "b", "", "error[E0308]: mismatched types at src/lib.rs:3:5")],
                     [(b["tree"], b["usable"], b["why"], b["exit"], b["sha"], b["planted"], b["first_error"]) for b in ev["builds"]]))
        g = ev["groups"][0]
        rows.append(("  the base group: build first among what it did not read, its line UNKNOWN as verdicts.tsv's, the run "
                     "not passed",
                     ("build", "UNKNOWN", (out / "verdicts.tsv").read_text(encoding="utf-8").splitlines()[1].split("\t")[3], 1),
                     (kinds(g)[0], g["verdict"], g["line"], rc)))

        # A head build of another commit than the plan's: unusable, why named, and its group reads UNKNOWN beside the
        # failure its legs read. The control: the builds row above (the head build of the plan's commit is usable).
        rc, ev, out = run("build-sha", [((1, ["a::x"], junit([case("a::x", "fail")])), {})], builds=[
            ("macos", "head", "exit=0\nsha=x\nimage=macos15/20261207.0585.1\n", None)])
        b, g = ev["builds"][0], ev["groups"][0]
        rows.append(("a head build of another commit: unusable, why named, its group UNKNOWN beside its legs' failure",
                     (False, "it built x, not h", "UNKNOWN", ["build"]), (b["usable"], b["why"], g["verdict"], kinds(g)[:1])))
        # pc.py verdict (controls.sh's reading of each control leg) is the same evaluator on one leg: what the report
        # reads unread it reads unread, and on the same leg its line is the report's. Red before (a13cf09d): verdict read
        # PASS for nextest killed with 137 beside a count gap. The control: a clean leg reads PASS, as its report does.
        for what, xml, exit_, want in (("exit 137 beside a count gap", junit([case("a::x")], suite={"tests": "2"}), "137", "UNKNOWN"),
                                       ("a test held twice", junit([case("a::x", "fail"), case("a::x")]), "100", "UNKNOWN"),
                                       ("the control: a clean leg", junit([case("a::x")]), "0", "PASS")):
            rc, ev, out = run(f"verdict-{len(rows)}", [((1, ["a::x"], xml), {"run_exit": exit_})])
            said = io.StringIO()
            with contextlib.redirect_stdout(said):
                verdict(Path(top) / f"verdict-{len(rows)}" / "pc-results-macos-head-user-1")
            first = (said.getvalue().splitlines() or [""])[0]
            rows.append((f"pc.py verdict on {what}: its verdict, and its line the report's", (want, True),
                         (first.split(" ", 1)[0], first == ev["groups"][0]["line"])))
        # pc.py verdict reads one leg alone, as the partition its meta.env records: a test its list leaves to another
        # partition is not one no partition ran, since the other partitions' lists are not there to hold it. Red before
        # (a6e8a2c4): verdict read the leg as the one partition of one, the test as run nowhere (partition-orphan),
        # UNKNOWN. The control: a leg recording the one partition of one that leaves a test to another partition is its
        # whole matrix, so that test ran nowhere: partition-orphan, UNKNOWN, as its report reads.
        for what, parts, want in (("a leg of partition 1 of 3 that leaves a test to another partition", 3, "PASS"),
                                  ("the control: a leg of the one partition that leaves a test to another", 1, "UNKNOWN")):
            rc, ev, out = run(f"verdict-{len(rows)}", [((1, [], junit([case("a::x")])), {
                "parts": parts, "list_text": _list([("omp-shell", "a::x")], (), [("omp-shell", "a::o")])})])
            said = io.StringIO()
            with contextlib.redirect_stdout(said):
                verdict(Path(top) / f"verdict-{len(rows)}" / "pc-results-macos-head-user-1")
            first = (said.getvalue().splitlines() or [""])[0]
            rows.append((f"pc.py verdict on {what}: its verdict, and its line the report's", (want, True),
                         (first.split(" ", 1)[0], first == ev["groups"][0]["line"])))
        # A JUnit report's text is read where quick-junit writes it (TEXT_TAGS: a status or retry element's description,
        # <stackTrace>, <system-out>, <system-err>); text anywhere else, in an element or after one, is read by no
        # reader: a junit-shape doubt, so the group never reads PASS, and a failure beside it stands. Red before
        # (1880d03b): a skip line after a case's <system-out> read PASS, and text in a suite, the root, or after a
        # retry's output was dropped. The controls: whitespace there, and a failure's description and a retry's
        # description before its output, read as nextest writes them. A case that keeps output keeps it in one
        # <system-out> and one <system-err>, as nextest does, so the wrapper check does not stand in for the text check.
        T = 'type="test failure with exit code 101"'
        tc = '<testcase classname="omp-shell" name="a::x" time="1">'
        for what, xml, want in (
                ("a skip line after a case's <system-out>", junit([tc + "<system-out>said</system-out>SKIP: no tty"
                                                                                    "<system-err></system-err></testcase>"]),
                 ("UNKNOWN", "PASS", ["junit-shape"])),
                ("a line in a case that holds no element", junit([tc + "SKIP: no tty</testcase>"]), ("UNKNOWN", "PASS", ["junit-shape"])),
                ("a line after a failed case's <system-out>", junit([tc + f"<failure {T}/><system-out>said</system-out>more"
                                                                                       "<system-err></system-err></testcase>"]),
                 ("FAIL", "FAIL", ["junit-shape"])),
                ("a line in a suite, after a case", _counts('<testsuites><testsuite name="omp-shell">' + case("a::x") +
                                                            "stray</testsuite></testsuites>"), ("UNKNOWN", "PASS", ["junit-shape"])),
                ("a line in the root", _counts('<testsuites>stray<testsuite name="omp-shell">' + case("a::x") +
                                               "</testsuite></testsuites>"), ("UNKNOWN", "PASS", ["junit-shape"])),
                ("a line after a retry's <system-out>", junit([tc + f"<failure {T}/><rerunFailure {T}>the retry<system-out>o"
                                                                    "</system-out>tail</rerunFailure></testcase>"]),
                 ("FAIL", "FAIL", ["junit-shape"])),
                ("the control: whitespace after a case's <system-out>",
                 junit([tc + "<system-out>said</system-out>\n  <system-err></system-err>\n  </testcase>"]),
                 ("PASS", "PASS", [])),
                ("the control: a failure's description, and a retry's before its output",
                 junit([tc + f"<failure {T}>panicked at a.rs:1</failure><rerunFailure {T}>the retry<system-out>o</system-out>"
                             "\n</rerunFailure></testcase>"]), ("FAIL", "FAIL", []))):
            rc, ev, out = run(f"text-{len(rows)}", [((1, ["a::x"], xml), {})])
            g = ev["groups"][0]
            rows.append((f"JUnit text: {what}: the group, the test, what it did not read", want,
                         (g["verdict"], tests_of(g)["a::x"]["verdict"], sorted(set(kinds(g))))))
        # nextest's flaky failure (a FAIL whose last attempt passed: its <failure> of type `flaky failure` beside
        # <flakyFailure>s; nextest-runner junit.rs) keeps the last attempt's output at testcase level as a passing
        # attempt's, in one <system-out> and one <system-err>; its observation holds it, and flaky_fail, read from that
        # type. Red before (1880d03b): its output was None. Each other shape keeps its FAIL and reads no retry or output,
        # a junit-shape doubt: that type with no flaky attempt, and flaky attempts beside a <failure> of another type
        # (red before (17545b0d): both read by the count of their elements, nothing unread; the second as a flaky
        # failure whose output was read), and a flaky failure with either wrapper deleted (red before (17545b0d): the
        # channel left read as its whole output). The control: a plain failure's testcase-level output is not read
        # (None), and nothing of it is unread.
        F = f'type="{FLAKY_FAIL_TYPE}"'
        both = "<system-out>last ok</system-out><system-err></system-err>"
        for what, inner, want in (
                ("a flaky failure", f"<failure {F}/><flakyFailure {T}><system-out>tried</system-out></flakyFailure>{both}",
                 ("FAIL", 1, True, "", "last ok\n", [])),
                ("a <failure> of type `flaky failure` with no flaky attempt", f"<failure {F}/>{both}",
                 ("FAIL", 0, False, "odd", None, ["junit-shape"])),
                ("flaky attempts beside a <failure> of another type", f"<failure {T}/><flakyFailure {T}/>{both}",
                 ("FAIL", 1, False, "odd", None, ["junit-shape"])),
                ("a flaky failure whose <system-err> is deleted",
                 f"<failure {F}/><flakyFailure {T}/><system-out>last ok</system-out>", ("FAIL", 1, True, "", None, ["junit-shape"])),
                ("a flaky failure whose <system-out> is deleted",
                 f"<failure {F}/><flakyFailure {T}/><system-err>last ok</system-err>", ("FAIL", 1, True, "", None, ["junit-shape"])),
                ("the control: a plain failure", f"<failure {T}/>{both}", ("FAIL", 0, False, "", None, []))):
            rc, ev, out = run(f"flaky-fail-{len(rows)}", [((1, ["a::x"], junit([tc + f"{inner}</testcase>"])), {})])
            g = ev["groups"][0]
            o = tests_of(g)["a::x"]["observations"][0]
            rows.append((f"{what}: its observation's status, flaky attempts, flaky_fail, odd retries and output; what is unread",
                         want, (o["status"], o["flaky"], o["flaky_fail"], "odd" if o["retries_odd"] else "", o["output"],
                                sorted(set(kinds(g))))))
        # A case's result is read from its status elements alone. Its <system-out> and <system-err> are read apart:
        # nextest writes one of each, or neither (junit.rs, set_execute_status_props), so any other count of them (either
        # twice, or one without the other) is junit-shape and its output is not read (None), and its status stands. Red
        # before (17545b0d): a failed case with two <system-out> or two <system-err> read ERROR, its failure unread
        # (the test UNKNOWN); a pass with its <system-err> deleted read its <system-out> as its whole output, nothing
        # unread. The controls: each case as nextest writes it, and a case of two <failure> elements (two terminal claims,
        # ERROR: no result of it stands).
        ty = '<testcase classname="omp-shell" name="a::y" time="1">'
        for what, inner, want in (
                ("a failed case with two <system-out>", f"<failure {T}/><system-out>a</system-out><system-out>b</system-out>"
                                                        "<system-err></system-err>", ("FAIL", "FAIL", None, ["junit-shape"])),
                ("a failed case with two <system-err>", f"<failure {T}/><system-out>a</system-out><system-err>b</system-err>"
                                                        "<system-err>c</system-err>", ("FAIL", "FAIL", None, ["junit-shape"])),
                ("the control: a failed case as nextest writes it", f"<failure {T}/><system-out>a</system-out>"
                                                                    "<system-err></system-err>", ("FAIL", "FAIL", None, [])),
                ("the control: a case of two <failure>", f"<failure {T}/><failure {T}/><system-out>a</system-out>"
                                                         "<system-err></system-err>",
                 ("UNKNOWN", "UNKNOWN", None, ["junit-shape", "test-unknown"])),
                ("a pass with two <system-out>", "<system-out>running 1 test\n</system-out><system-out>b</system-out>"
                                                 "<system-err></system-err>", ("UNKNOWN", "PASS", None, ["junit-shape"])),
                ("a pass whose <system-err> is deleted", "<system-out>running 1 test\n</system-out>",
                 ("UNKNOWN", "PASS", None, ["junit-shape"])),
                ("a pass whose <system-out> is deleted", "<system-err>skipped: no tty\n</system-err>",
                 ("UNKNOWN", "PASS", None, ["junit-shape"])),
                ("the control: a pass as nextest writes it", "<system-out>running 1 test\n</system-out>"
                                                             "<system-err>skipped: no tty\n</system-err>",
                 ("PASS", "PASS", "running 1 test\nskipped: no tty\n", []))):
            rc, ev, out = run(f"wrappers-{len(rows)}", [((1, ["a::x", "a::y"], junit([case("a::x", out="x said\n"),
                                                                                    ty + inner + "</testcase>"])), {})])
            g = ev["groups"][0]
            o = tests_of(g)["a::y"]["observations"][0]
            rows.append((f"output wrappers: {what}: the group, the test, its output, what is unread", want,
                         (g["verdict"], tests_of(g)["a::y"]["verdict"], o["output"], sorted(set(kinds(g))))))
        # A test's ignored is its own #[ignore], the same in every list of one build: lists of the group that give it
        # differently leave it in doubt (list-differs, naming it and the legs on each side), whatever holds it, in any
        # leg order, and whether or not a leg on either side left a report. Red before (17545b0d): two partitions' lists
        # leave k to the third as a test that runs, the third's list holds it ignored, and no case of it ran: PASS (an
        # ignored holder cleared the orphan check). The controls: the lists agree that k is ignored, or that it runs and
        # its owner passed it: PASS; and an unrelated failure beside the disagreement: FAIL, the disagreement named.
        def parts3(k_of, order=(1, 2, 3), fail=False, owner_report=True):
            """The three partitions' legs: partition p runs a::p (a failure of a::1 with FAIL), and k_of(p) says how its
            list holds k: runs, ignored, else (another partition's), else-ignored (an ignored one of another)."""
            legs = []
            for p in order:
                held = k_of(p)
                runs = [f"a::{p}"] + (["k"] if held == "runs" else [])
                cases = [case(f"a::{p}", "fail" if fail and p == 1 else "pass", out=f"a{p} said\n")] + (
                    [case("k", out="k said\n")] if held == "runs" else [])
                legs.append(((p, [], junit(cases) if owner_report or held not in ("runs", "ignored") else None),
                             {"part": p, "parts": 3, "list_text": _list(
                                 [("omp-shell", t) for t in runs], [("omp-shell", "k")] if held == "ignored" else (),
                                 [("omp-shell", "k")] if held == "else" else (),
                                 [("omp-shell", "k")] if held == "else-ignored" else ())}))
            return legs
        torn = lambda p: "ignored" if p == 3 else "else"
        for what, legs, want in (
                ("two lists leave k to the third as a test that runs, the third holds it ignored", parts3(torn),
                 ("UNKNOWN", True, ["list-differs"])),
                ("  the same, its legs in another order", parts3(torn, order=(3, 1, 2)), ("UNKNOWN", True, ["list-differs"])),
                ("  the same, the third's leg with no report", parts3(torn, owner_report=False),
                 ("UNKNOWN", True, ["list-differs", "missing-repeat", "test-unknown"])),
                ("  the same beside an unrelated failure", parts3(torn, fail=True), ("FAIL", True, ["list-differs"])),
                ("the control: every list holds k ignored", parts3(lambda p: "ignored" if p == 3 else "else-ignored"),
                 ("PASS", False, [])),
                ("the control: every list holds k as a test that runs, and its owner passed it",
                 parts3(lambda p: "runs" if p == 3 else "else"), ("PASS", False, []))):
            rc, ev, out = run(f"ignored-flags-{len(rows)}", legs)
            g = ev["groups"][0]
            named = [u["detail"] for u in g["unread"] if u["kind"] == "list-differs"]
            rows.append((f"ignored flags: {what}: the group, k named with its legs, what is unread", want,
                         (g["verdict"], bool(named) and "omp-shell k (ignored in leg 3; not in leg 1, 2)" in named[0],
                          sorted(set(kinds(g))))))
        # A leg whose list.json is gone keeps its report: each run in it is a run no list selected (unselected, with
        # unlisted), so its failure is named on the line and reaches sc.py; its partition is unlisted. Red before
        # (1880d03b): the leg was read for nothing, so a failure only it held was named nowhere. The control: the same
        # leg with its list reads the failure as its test's.
        for what, gone_list, want in (("a partition's leg whose list.json is gone", True,
                                       ("UNKNOWN", True, [("a::k", "FAIL", 2, True)], "no-list")),
                                      ("the control: the same leg with its list", False, ("FAIL", True, [], "read"))):
            rc, ev, out = run(f"unlisted-{len(rows)}", [
                ((1, ["a::x"], junit([case("a::x")])), {"parts": 3}),
                ((2, ["a::k"], junit([case("a::k", "fail")])), {"part": 2, "parts": 3, "no_list": gone_list}),
                ((3, ["a::z"], junit([case("a::z")])), {"part": 3, "parts": 3})])
            g = ev["groups"][0]
            rows.append((f"{what}: the group, its line names the failure, the runs outside a list, the leg's state", want,
                         (g["verdict"], "omp-shell a::k (FAIL)" in g["line"] or g["line"].startswith("FAIL (1 failed: omp-shell a::k)"),
                          [(u["test"], u["status"], u["partition"], u.get("unlisted")) for u in g["unselected"]],
                          g["legs"][1]["state"])))
        # A plan of one partition whose leg's list.json is gone: the group has no test list, and its line still names the
        # runs its report holds, so the failure is named. Red before (1880d03b): the report was not read, and the line
        # named no run. The control: the same leg with its list reads the failure as its test's.
        for what, gone_list, want in (("the one partition's leg whose list.json is gone", True,
                                       "UNKNOWN (no test list: no archive, the list failed, or the leg did not run) run=? "
                                       "ignored=? (and the reports hold 1 tests the list did not select: omp-shell a::k (FAIL))"),
                                      ("the control: the same leg with its list", False, "FAIL (1 failed: omp-shell a::k) run=1 ")):
            rc, ev, out = run(f"no-list-line-{len(rows)}", [((1, ["a::k"], junit([case("a::k", "fail")])), {"no_list": gone_list})])
            rows.append((f"{what}: its line names the failure", (True, gone_list),
                         (ev["groups"][0]["line"].startswith(want), "no-test-list" in kinds(ev["groups"][0]))))
        # The inventory is every test a read list names, whatever it selects (an ignored test, and one left to another
        # partition, among them); whole when each partition left a list and each list lists every suite. Red before
        # (1880d03b): the group named no inventory, and sc.py took the runnable tests for every test, so an ignored
        # test's entry was listed for removal. The controls: a list with a skipped suite, and a partition that left no
        # list, are not whole.
        full = _list([("omp-shell", "a::x")], [("omp-shell", "a::i")], [("omp-shell", "a::e")])
        skipped = json.loads(full)
        skipped["rust-suites"]["omp-other"] = dict(skipped["rust-suites"]["omp-shell"], **{"binary-id": "omp-other",
                                                                                           "status": "skipped", "testcases": {}})
        every = [("omp-shell", "a::e"), ("omp-shell", "a::i"), ("omp-shell", "a::x")]
        for what, legs_, want in (
                ("a list with an ignored test and one left to another partition",
                 [((1, [], junit([case("a::x")])), {"list_text": full})], (every, True)),
                ("the control: a list with a skipped suite",
                 [((1, [], junit([case("a::x")])), {"list_text": json.dumps(skipped)})], (every, False)),
                ("the control: a partition that left no list",
                 [((1, [], junit([case("a::x")])), {"list_text": full, "parts": 2}),
                  ((2, [], None), {"part": 2, "parts": 2, "gone": True})], (every, False))):
            rc, ev, out = run(f"inventory-{len(rows)}", legs_)
            g = ev["groups"][0]
            rows.append((f"the inventory: {what}: its tests, whole", want,
                         ([(i["binary"], i["test"]) for i in g.get("inventory", [])], g.get("inventory_whole"))))
        # pc.py verdict on a leg recording partition 1 of 999999999 (the most its record reads) counts the partitions
        # and never enumerates them, so it reads at once in little memory. Red before (1880d03b): it built a set of every
        # partition number and ran out of memory. It runs in a child under a 2 GiB address-space bound, so a regression
        # stops there and not the pod. The control: the same leg as partition 1 of 3.
        import subprocess

        def small_memory():
            try:
                import resource
                resource.setrlimit(resource.RLIMIT_AS, (2 << 30, 2 << 30))
            except (ImportError, ValueError, OSError):
                pass

        for what, parts in (("a leg of partition 1 of 999999999", 999999999), ("the control: a leg of partition 1 of 3", 3)):
            folder = Path(top) / f"huge-{len(rows)}"
            folder.mkdir()
            (folder / "meta.env").write_text(f"platform=macos\ntree=head\nwho=user\nleg=1\noffset=0\ncount=1\n"
                                             f"partition=1/{parts}\nlist_exit=0\nrun_exit=100\n", encoding="utf-8")
            (folder / "list.json").write_text(_list([("omp-shell", "a::x")]), encoding="utf-8")
            (folder / "junit.xml").write_text(junit([case("a::x", "fail")]), encoding="utf-8")
            try:
                r = subprocess.run([sys.executable, "-I", "-B", str(Path(__file__).resolve()), "verdict", str(folder)],
                                   capture_output=True, text=True, timeout=300, preexec_fn=small_memory)
                got = (r.returncode, r.stdout.startswith("FAIL (1 failed: omp-shell a::x) run=1"), r.stderr[-200:])
            except subprocess.TimeoutExpired:
                got = ("timeout", False, "")
            rows.append((f"pc.py verdict on {what}: it reads at once, its line the failure", (0, True, ""), got))
    bad = 0
    for name, want, got in rows:
        print(f"{'OK      ' if got == want else 'MISMATCH'} evaluate: {name}: {got!r}")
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
    old, new = "macos15/20261130.0560.1", "macos15/20261207.0585.1"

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
            build = root / "builds" / "pc-build-macos-head"
            build.mkdir(parents=True)
            kv = {"exit": "0", "sha": head, "image": build_image, "seconds": "1", "rustc": "x"}
            if plant:
                kv |= {"plant_tree": plant_tree} | ({} if plant_exit is None else {"plant_exit": plant_exit})
            record(build / "build.env", "".join(f"{k}={v}\n" for k, v in kv.items()) + build_extra)
            builds = [{"platform": "macos", "tree": "head"}]
            if base_extra is not None:
                (root / "builds" / "pc-build-macos-base").mkdir()
                record(root / "builds" / "pc-build-macos-base" / "build.env",
                       f"exit=0\nsha={base}\nimage={build_image}\nseconds=1\nrustc=x\n" + base_extra)
                builds.append({"platform": "macos", "tree": "base"})
            parts = max(leg[3] if len(leg) > 3 else 1 for leg in legs)
            members = []
            for n, (tree, image, kinds, *rest) in enumerate(legs, 1):
                kinds = kinds if isinstance(kinds, dict) else {"t::one": kinds}
                f = root / "results" / f"pc-results-macos-{tree}-user-{n}"
                f.mkdir(parents=True)
                # The fields leg.sh writes, then any the row changes (None: not written), then more text.
                fields = {"platform": "macos", "tree": tree, "who": "user", "leg": str(n), "offset": "0",
                          "count": "1", "partition": f"{rest[0] if rest else 1}/{parts}", "list_exit": "0",
                          "run_exit": _exit(*kinds.values()), "image": image}
                if len(rest) > 2 and isinstance(rest[2], str):
                    record(f / "meta.env", rest[2])  # a whole record, as another writer gave it
                else:
                    fields |= rest[2] if len(rest) > 2 else {}
                    record(f / "meta.env", "".join(f"{k}={v}\n" for k, v in fields.items() if v is not None)
                           + (rest[1] if len(rest) > 1 else ""))
                (f / "list.json").write_text(_list([("omp-shell", t) for t in kinds]), encoding="utf-8")
                (f / "junit.xml").write_bytes(_junit([[("omp-shell", t, k) for t, k in kinds.items()]]))
                members.append({"platform": "macos", "tree": tree, "who": "user", "leg": n, "offset": 0, "count": 1,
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
    unset_version, unset_both = "macos15/?", "?/?"
    no_version, no_name = "macos15/", "/20261207.0585.1"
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
         0, ["Run conclusion: PASS", unknown, f"- macos: `{unset_version}`."], [shown]),
        ("two full images and a record with no version, every verdict PASS",
         run(new, [("head", old, {"t::x": "pass"}, 1), ("head", unset_version, {"t::y": "pass"}, 2)]),
         0, ["Run conclusion: PASS", f"- macos: {old}, {new}. The trees", unknown,
             f"- macos: `{unset_version}`."], []),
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
                  unknown, f"- macos: `{record}`."], ["PLANT CAUGHT", shown])
             for record in ("macos15//", "a/b/c", "macos15/2026120a.0585.1", "../1")]
    rows.append(("an empty build image record (a failed pc.py image), every verdict PASS",
                 run("", [("head", new, "pass")]),
                 0, ["Run conclusion: PASS", unknown, "- macos: `?`.", "| 1 | - | ? | x |"], [shown]))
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
         1, ["| macos | head | user | UNKNOWN", "meta.env is malformed", "the value of cancelled",
             "Run conclusion: not PASS"], ["Run conclusion: PASS"]),
    ]
    for name, extra in (("a line separator and another key after the deadline marker", "cancelled=deadline\u2028x=1\n"),
                        ("a deadline marker behind a line separator in a note", "note=a\u2028cancelled=deadline\n"),
                        ("a zero-width space after the deadline marker", "cancelled=deadline\u200b\n"),
                        ("a deadline marker of another word", "cancelled=yes\n")):
        rows.append((f"a leg with {name}, its one repeat passed", run(new, [("head", new, "pass", 1, extra)]),
                     1, ["| macos | head | user | UNKNOWN", "meta.env is malformed", "Run conclusion: not PASS"],
                     ["Run conclusion: PASS"]))
    rows += [
        ("a build record whose image ends in a vertical tab, every verdict PASS",
         run(new + "\v", [("head", new, "pass")]),
         1, ["build record is malformed", "the value of image", "Run conclusion: not PASS"], ["Run conclusion: PASS"]),
        ("a build record with a tab in another value, every leg passed: the verdict file reads UNKNOWN",
         run(new, [("head", new, "pass")], build_extra="nextest=left\tright\n"),
         1, ["build record is malformed", "the value of nextest", "macos\thead\tuser\tUNKNOWN"],
         ["macos\thead\tuser\tPASS", "Run conclusion: PASS"]),
        ("a plant 'caught' where the head leg's record is malformed",
         run(old, [("head", new, "pass", 1, "junk\n"), ("plant", new, "fail")], plant=True),
         1, ["PLANT UNKNOWN", "meta.env is malformed", "Run conclusion: not PASS"], ["PLANT CAUGHT", "PLANT NOT CAUGHT"]),
        ("a plant 'caught' whose head build records the planted tree and no plant_exit",
         run(old, caught_pair, plant=True, plant_exit=None),
         1, ["PLANT UNKNOWN", "macos\tplant\tuser\tUNKNOWN", "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
        ("a plant 'caught' whose head build records an empty plant_exit",
         run(old, caught_pair, plant=True, plant_exit=""),
         1, ["PLANT UNKNOWN", "macos\tplant\tuser\tUNKNOWN", "Run conclusion: not PASS"], ["PLANT CAUGHT"]),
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
                     1, ["| macos | head | user | UNKNOWN", f"meta.env's {field} is", "macos\thead\tuser\tUNKNOWN"],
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
                       env={"PATH": os.environ.get("PATH", ""), "PC": d, "PC_PLATFORM": "macos", "PC_TREE": "head",
                            "PC_WHO": "user", "PC_LEG": "1", "PC_OFFSET": "0", "PC_COUNT": "1", "PC_PARTITION": "1",
                            "PC_PARTITIONS": "1"}, capture_output=True, text=True)
        stopped = (Path(d) / "results" / "meta.env").read_text(encoding="utf-8") if m else ""
    rows.append(("a leg the bash 5 check stopped, with the record that check's lines write",
                 run(new, [("head", new, "pass", 1, "", stopped)]),
                 1, ["| macos | head | user | UNKNOWN", "no bash 5 on this macOS leg: bash on PATH is /bin/bash",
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
    for what, meta, says in (("a padded deadline marker", b"platform=macos\nlist_exit=0\ncancelled=deadline \n",
                              "meta.env is malformed"),
                             ("an empty count and a blank line", b"platform=macos\nlist_exit=0\ncount=\n\n",
                              "meta.env is malformed"),
                             ("an empty count", b"platform=macos\nlist_exit=0\noffset=0\ncount=\n", "not a whole number"),
                             ("a count of 0", b"platform=macos\nlist_exit=0\noffset=0\ncount=0\n", "not a whole number"),
                             ("a count of -1", b"platform=macos\nlist_exit=0\noffset=0\ncount=-1\n", "not a whole number"),
                             ("a count of +1", b"platform=macos\nlist_exit=0\noffset=0\ncount=+1\n", "not a whole number"),
                             ("a count of 01", b"platform=macos\nlist_exit=0\noffset=0\ncount=01\n", "not a whole number"),
                             ("a count of 1_0", b"platform=macos\nlist_exit=0\noffset=0\ncount=1_0\n", "not a whole number"),
                             ("no count", b"platform=macos\nlist_exit=0\noffset=0\n", "not a whole number"),
                             ("no offset", b"platform=macos\nlist_exit=0\ncount=1\n", "not a whole number")):
        with tempfile.TemporaryDirectory() as d:
            leg = Path(d)
            (leg / "meta.env").write_bytes(meta)
            (leg / "list.json").write_text(_list([("omp-shell", "t::one")]), encoding="utf-8")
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
    bad = (classifier_selftest() | scope_selftest() | partition_selftest() | image_selftest() | passes_selftest()
           | evaluate_selftest())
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
