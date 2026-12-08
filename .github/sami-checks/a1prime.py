#!/usr/bin/env python3
"""a1prime.py: the reader of INFRA-8093's A1-prime browser diagnostic (ts.sh a1prime).

  a1prime.py files CASES observed|unobserved              the test files of each bun run of an arm, one a line
  a1prime.py arm OUT ARM EXE RC RC_AX SECS UP0 UPMID UP1 COMMIT TESTDIR
                                                           the arm's record, OUT/ARM/arm.json
  a1prime.py surviving-pids OUT ARM observed|unobserved     read-only launch-pid snapshot after a stop trigger
  a1prime.py read OUT CASES                                the reading, as markdown; exit 0, 1 or 2
  a1prime.py selftest                                      the reader's controls, on made-up records

One dispatch runs both arms (ts.sh a1prime both), each against one binary: pinned, the Chrome for Testing
the tree pins; runner, the runner's google-chrome. An arm is two `bun test` runs with the runner's flags:
  - the observed run: the files CASES does not list as unobserved, with the launch observer
    (a1prime-observer.ts) preloaded; OUT/<arm>/ junit.xml, bun.log, bun.json (sc.py bun's reading) and
    observer.jsonl;
  - the unobserved run: browser-role-ax.test.ts alone, without the preload, because a preload would load
    puppeteer-core before role-ax's product path imports it under an overridden process.cwd(); OUT/<arm>/
    role-ax.junit.xml, role-ax.log and role-ax.bun.json.
OUT/<arm>/arm.json records what ran; OUT/host-<label>.txt and OUT/kmsg-<label>.txt the host.
Exit 124/137 stops all later diagnostic Bun invocations, without establishing the termination's cause.
Their arm.json exit is stopped-after-timeout; their cases remain UNKNOWN with the explicit not-run label.
OUT/<arm>/surviving-pids.txt samples only launch-recorded pids after a trigger. Missing ownership, pid
continuity, unrecorded descendants and later exits remain unknown; the snapshot never proves cleanup.

How it links, never by order:
  - a launch to a case by its recorded stack: the outermost frame in a test file lies in the case's span,
    and it is the case's own launch when the innermost frame in a test file lies in the case's launch call;
    a launch placed in an unobserved file's case is never linked (no such launch should exist);
  - a Chrome stderr line ("[pid:tid:...:LEVEL:source] text") of the observed run's log to a launch only
    when its pid equals the one `Launched <pid>` that launch's own logger recorded, that pid was launched
    once in the arm, and, when the launch's executable is a wrapper script, the wrapper ends in exec and
    /proc/<pid>/exe of the launched browser is a binary beside the wrapper (a verified exec). The
    unobserved run's log is never read for pids;
  - a kernel audit line to a launch only when its pid= equals that Launched pid and it falls in the
    observed run's window.
A launch's dump is complete when its pid links, its logger recorded `Browser process <pid> onExit`,
and the observed run ended as sc.py bun reads a finished run (PASS or FAIL). The sandbox message
("No usable sandbox", at FATAL) is present when a linked line holds it, absent only in a complete
dump, unknown otherwise. A resolved process also supplies /proc argv. Sandbox-related --option tokens
absent from the original supplied args are reported as an unmeasured launch-layer/wrapper difference,
never silently normalized; a launch rejected before resolution has unknown argv.

Verdicts per case, read from its own run's JUnit report, which must be complete (sc.py bun: PASS or
FAIL), else UNKNOWN: in the pinned arm REPRODUCED (its recorded failure again), DIFFERENT (another
failure: its own cause reading), NOT REPRODUCED (it passed) or UNKNOWN; in the runner arm PASSED (it
passed, and every launch of its own was observed returning a browser; a fixture's real tests, as many
as the case map counts, all passed and no unnamed row is left), FAILED, DIFFERENT or UNKNOWN. A missing
observation is UNKNOWN, except for a case of an unobserved file, whose verdict comes from its JUnit entry
alone. Each case of the pinned arm also reads SUPPORTS (a linked line holds the sandbox message),
REFUTES (a complete dump lacks it) or UNKNOWN for the shared sandbox-failure hypothesis; an unobserved
case always reads UNKNOWN there, by decision, and that reading does not count toward the exit.
The arms must be one dispatch's first attempt (one GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT 1), else every
case reads UNKNOWN. Exit 0: every case of both arms read, the pinned arm reproduced all, the runner arm
passed all, no other failure; 1: a case read against its arm's expectation or another failure; 2: else
(some case, arm or observed hypothesis reading could not be read, or resolved argv added sandbox flags).
Unfinished reports and another tested tree do not turn the original identities into unrelated failures."""
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections import Counter

ARMS = ("pinned", "runner")
LAUNCH_SANDBOX = "launch-sandbox"
TARGET_CLOSED = "target-closed"
SANDBOX_TEXT = "No usable sandbox"
SHELLS = {"sh", "bash", "dash", "zsh"}
UNNAMED = "(unnamed)"
DECISION = "unobserved launch policy"
STOPPED = "stopped-after-timeout"
STOP_LABEL = "not run: stopped after a timeout"
# The two bun runs of an arm: (report name, JUnit report, log, sc.py bun's reading).
RUNS = {"observed": ("junit.xml", "bun.log", "bun.json"), "unobserved": ("role-ax.junit.xml", "role-ax.log", "role-ax.bun.json")}
# A Chrome log line: [pid:tid:MMDD/HHMMSS.micro:LEVEL:source:line] text
CHROME_LINE = re.compile(r"^\[(\d+):(\d+):(\d{4}/\d{6}\.\d{6}):([A-Z_]+):([^\]]*)\] ?(.*)$")
KMSG_LINE = re.compile(r"^\[\s*(\d+\.\d+)\]\s?(.*)$")
AUDIT = re.compile(r'apparmor="[A-Z]+"')
SUPPRESSED = re.compile(r"callbacks suppressed|audit: rate limit exceeded|audit_lost|kauditd hold queue overflow|backlog limit exceeded")


def failure_class(kind, ftype, message):
    if kind != "fail":
        return None
    if ftype == "Error" and message.startswith("Failed to launch the browser process") and SANDBOX_TEXT in message:
        return LAUNCH_SANDBOX
    if ftype == "TargetCloseError" and message.strip() == "Protocol error (Target.setDiscoverTargets): Target closed":
        return TARGET_CLOSED
    return "other"


def read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return None


def read_json(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def observer_records(path):
    """(records, lines that are not JSON) of an observer.jsonl; None when there is no file."""
    text = read_text(path)
    if text is None:
        return None, 0
    records, bad = [], 0
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            records.append(json.loads(line))
        except ValueError:
            bad += 1
    return records, bad


def chrome_lines(text):
    out = []
    for raw in (text or "").splitlines():
        m = CHROME_LINE.match(raw.rstrip("\r"))
        if m:
            out.append({"pid": int(m.group(1)), "tid": int(m.group(2)), "level": m.group(4), "source": m.group(5),
                        "text": m.group(6)})
    return out


def observed_chrome_lines(arm_dir):
    """The Chrome lines a launch may be linked to: the observed run's log only. The unobserved run's log
    (role-ax.log) is never read for pids: no launch of that run was observed."""
    return chrome_lines(read_text(os.path.join(arm_dir, RUNS["observed"][1])))


def junit_cases(path):
    """Each <testcase> of a bun JUnit report: file, classname, name, line, kind (pass, fail, skip), the
    failure's type and message. Strict: a report that does not parse raises ET.ParseError."""
    root = ET.parse(path).getroot()
    out = []
    for tc in root.iter("testcase"):
        failure = next((e for e in tc if e.tag in ("failure", "error")), None)
        kind = "skip" if tc.find("skipped") is not None else "fail" if failure is not None else "pass"
        out.append({"file": tc.get("file", ""), "classname": tc.get("classname", ""), "name": tc.get("name", ""),
                    "line": tc.get("line"), "kind": kind,
                    "type": failure.get("type", "") if failure is not None else "",
                    "message": failure.get("message", "") if failure is not None else ""})
    return out


def read_report(arm_dir, run):
    """One bun run of an arm: its JUnit cases (None when the report is missing or does not parse
    strictly), whether sc.py bun reads the run as finished, and a note."""
    record = read_json(os.path.join(arm_dir, "arm.json")) or {}
    if record.get("rc" if run == "observed" else "rc_unobserved") == STOPPED:
        return {"run": run, "finished": False, "junit": None, "note": STOP_LABEL, "stopped": True}
    junit_name, _, bun_name = RUNS[run]
    bun = read_json(os.path.join(arm_dir, bun_name)) or {}
    finished = bun.get("status") in ("PASS", "FAIL")
    note = f"sc.py bun reads it {bun.get('status', 'UNREAD')}" + (f": {bun.get('note')}" if bun.get("note") else "")
    try:
        cases = junit_cases(os.path.join(arm_dir, junit_name))
    except (OSError, ET.ParseError) as e:
        cases = None
        note += f"; its JUnit report cannot be read strictly: {e}"
    return {"run": run, "finished": finished and cases is not None, "junit": cases, "note": note}


def host_sections(path):
    """{name: (exit, text)} of a host record (a1prime-host.sh): sections "@@ name" ... "@@ exit N"."""
    text = read_text(path)
    if text is None:
        return None
    sections, name, body = {}, None, []
    for line in text.splitlines():
        if line.startswith("@@ exit "):
            if name is not None:
                sections[name] = (line[len("@@ exit "):].strip(), "\n".join(body))
            name, body = None, []
        elif line.startswith("@@ "):
            name, body = line[3:].strip(), []
        elif name is not None:
            body.append(line)
    return sections


def exe_records(sections):
    """{path: {key: value}} of the host record's `exe <path>` sections."""
    out = {}
    for name, (_, body) in (sections or {}).items():
        if not name.startswith("exe "):
            continue
        fields = {}
        for line in body.split("\nwrapper-text-begin", 1)[0].splitlines():
            if ": " in line and not line.startswith(" "):
                k, v = line.split(": ", 1)
                fields[k] = v
        out[name[4:]] = fields
    return out


def gather_launches(records):
    """{tag: launch} from observer records: its frames and shape, its launcher messages, its result."""
    launches = {}
    for r in records:
        tag = r.get("tag")
        if not tag:
            continue
        launch = launches.setdefault(tag, {"tag": tag, "frames": None, "shape": {}, "messages": [], "resolved": None,
                                           "rejected": None})
        event = r.get("event")
        if event == "launch":
            launch["frames"] = r.get("frames") or []
            launch["shape"] = {k: r.get(k) for k in ("executablePath", "pipe", "enableExtensions", "args")}
        elif event == "launcher":
            launch["messages"].append(str(r.get("message", "")))
        elif event == "resolved":
            launch["resolved"] = r
        elif event == "rejected":
            launch["rejected"] = r
    for launch in launches.values():
        launch["launched"] = [int(m.group(1)) for m in (re.fullmatch(r"Launched (\d+)", x) for x in launch["messages"]) if m]
        launch["exited"] = {int(m.group(1)) for m in (re.fullmatch(r"Browser process (\d+) onExit", x) for x in launch["messages"])
                            if m}
    return launches


def place(launch, cases):
    """(case, own) for a launch by its recorded frames; (None, False) when its frames place it in no case."""
    frames = launch["frames"] or []
    if not frames:
        return None, False
    outer, inner = frames[-1], frames[0]
    case = next((c for c in cases if c["file"] == outer.get("file") and c["span"][0] <= int(outer.get("line", 0)) <= c["span"][1]),
                None)
    own = case is not None and inner.get("file") == case["file"] and case["site"][0] <= int(inner.get("line", 0)) <= case["site"][1]
    return case, own


def unobserved(case, cases_doc):
    """Whether a case is in a file the arms run without the observer (role-ax)."""
    return case is not None and case["file"] in cases_doc.get("unobserved", [])


def link_pid(launch, pid_counts, exes):
    """(pid, None) when the launch's Chrome lines may be matched by pid, else (None, why)."""
    if len(launch["launched"]) != 1:
        return None, f"its logger recorded `Launched <pid>` {len(launch['launched'])} times"
    pid = launch["launched"][0]
    if pid_counts[pid] > 1:
        return None, f"pid {pid} was launched {pid_counts[pid]} times in this arm"
    exe = launch["shape"].get("executablePath")
    info = exes.get(exe) if exe else None
    if info is None:
        return None, f"no host record of its executable {exe!r}"
    kind = info.get("kind")
    if kind == "elf":
        return pid, None
    if kind != "script":
        return None, f"its executable is {kind or 'of no recorded kind'}"
    if not info.get("last-command", "").startswith("exec "):
        return None, "its wrapper does not end in exec"
    got = (launch["resolved"] or {}).get("exe")
    if not got:
        return None, "the wrapper's exec is not verified: no /proc/<pid>/exe of the launched browser was read"
    if os.path.dirname(got) != os.path.dirname(info.get("resolved", "")) or os.path.basename(got) in SHELLS:
        return None, f"the wrapper's exec is not verified: /proc/{pid}/exe is {got}"
    return pid, None


def argv_reading(launch):
    """Compare resolved /proc argv with the caller's original args. A failed launch exposes no
    resolved process, so missing argv is unknown, never evidence that a wrapper added no flag.
    A sandbox flag is a --option whose name contains 'sandbox'; compare whole tokens, including values."""
    argv = (launch["resolved"] or {}).get("argv")
    supplied = launch["shape"].get("args")
    if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv):
        return "unknown", [], "no readable /proc argv at launch resolution"
    if not isinstance(supplied, list) or not all(isinstance(a, str) for a in supplied):
        return "unknown", [], "the original launch args were not recorded"
    added = sorted({a for a in argv[1:] if a.startswith("--") and "sandbox" in a.split("=", 1)[0].lower()} - set(supplied))
    return ("additional" if added else "no additional sandbox flags"), added, None


def read_kernel(out, arm, record, launched):
    """The arm's kernel audit reading: (state, lines, why), state present, absent or unknown. A line links
    to a launch only by its pid= and only inside the observed run's window (to UPMID)."""
    kmsg = read_text(os.path.join(out, f"kmsg-after-{arm}.txt"))
    host = host_sections(os.path.join(out, f"host-after-{arm}.txt")) or {}
    if kmsg is None or host.get("dmesg", ("?",))[0] != "0":
        return "unknown", [], "the kernel log after the arm was not read"
    try:
        up0, upmid, up1 = float(record["uptime_start"]), float(record["uptime_observed_end"]), float(record["uptime_end"])
    except (KeyError, TypeError, ValueError):
        return "unknown", [], "the arm's uptime window is not recorded"
    stamped = [(float(m.group(1)), m.group(2)) for m in map(KMSG_LINE.match, kmsg.splitlines()) if m]
    window = [(t, text) for t, text in stamped if up0 - 2 <= t <= up1 + 2]
    lines = []
    for t, text in window:
        if AUDIT.search(text):
            pid = re.search(r"\bpid=(\d+)", text)
            lines.append({"t": t, "text": text, "pid": int(pid.group(1)) if pid else None,
                          "linked": bool(pid) and t <= upmid and int(pid.group(1)) in launched})
    if lines:
        return "present", lines, None
    if not stamped or stamped[0][0] > up0:
        return "unknown", lines, "the kernel log does not reach back to the arm's start"
    if any(SUPPRESSED.search(text) for _, text in window):
        return "unknown", lines, "the kernel log suppressed messages in the arm's window"
    if (host.get("auditd", ("?", ""))[1].splitlines() or ["?"])[0].strip() != "none":
        return "unknown", lines, "auditd may hold audit lines the kernel log lacks"
    return "absent", lines, None


def read_arm(out, arm, cases_doc):
    """The reading of one arm: per case, per launch, the other failures, the host's kernel lines."""
    cases = cases_doc["cases"]
    d = os.path.join(out, arm)
    record = read_json(os.path.join(d, "arm.json"))
    res = {"arm": arm, "ran": record is not None, "record": record or {}, "cases": {}, "launches": [], "others": [],
           "notes": [], "reports": {}}
    res["surviving_pids"] = read_text(os.path.join(d, "surviving-pids.txt")) or "unknown (not recorded)"
    if record is None:
        res["notes"].append("the arm did not run (no arm.json)")
        for c in cases:
            res["cases"][c["id"]] = {"verdict": "UNKNOWN", "why": "the arm did not run", "launches": [], "outcome": "not run"}
        return res
    tree_ok = record.get("commit") == cases_doc["tree"] and record.get("sha256") == cases_doc["sha256"]
    if not tree_ok:
        res["notes"].append(f"the arm ran commit {record.get('commit')} and files the case map does not name")
    reports = {run: read_report(d, run) for run in RUNS}
    res["reports"] = reports
    for run, report in reports.items():
        res["notes"].append(f"the {run} run ({RUNS[run][0]}): {report['note']}")
    records, bad = (None, 0) if reports["observed"].get("stopped") else observer_records(os.path.join(d, "observer.jsonl"))
    if records is None:
        records = []
        res["notes"].append("no observer.jsonl")
    if bad:
        res["notes"].append(f"{bad} observer lines are not JSON")
    evaluations = [r for r in records if r.get("event") == "observer"]
    wrapped = sum(1 for r in evaluations if r.get("wrapped"))
    res["notes"].append(f"the observer ran in {len(evaluations)} globals and wrapped launch in {wrapped} "
                        f"({len(cases_doc['files']) - len(cases_doc.get('unobserved', []))} files are preloaded)")
    for r in evaluations:
        if not r.get("wrapped"):
            res["notes"].append(f"the observer did not wrap launch: {r.get('why')}")
    launches = gather_launches(records)
    if wrapped and not launches:
        res["notes"].append("WARNING: installation was reported but zero launch calls were observed; this is not observer runtime evidence")
    pid_counts = Counter(p for l in launches.values() for p in l["launched"])
    exes = exe_records(host_sections(os.path.join(out, "host-before.txt")))
    by_pid = {}
    for line in [] if reports["observed"].get("stopped") else observed_chrome_lines(d):
        by_pid.setdefault(line["pid"], []).append(line)
    finished = reports["observed"]["finished"]
    for launch in launches.values():
        case, own = place(launch, cases)
        if unobserved(case, cases_doc) or any(unobserved(frame, cases_doc) for frame in launch["frames"] or []):
            own, pid, why = False, None, "a launch in an unobserved file is never linked"
        else:
            pid, why = link_pid(launch, pid_counts, exes)
        matched = by_pid.get(pid, []) if pid is not None else []
        complete = pid is not None and pid in launch["exited"] and finished and tree_ok
        if any(l["level"] == "FATAL" and SANDBOX_TEXT in l["text"] for l in matched):
            sandbox = "present"
        elif complete:
            sandbox = "absent"
        else:
            sandbox = "unknown"
        if sandbox == "unknown" and why is None:
            why = ("the observed run did not finish" if not finished else "the tree differs" if not tree_ok
                   else f"its logger recorded no `Browser process {pid} onExit`")
        argv_state, added_sandbox, argv_why = argv_reading(launch)
        launch.update(case=case["id"] if case else None, own=own, pid=pid, why=why, matched=matched, sandbox=sandbox,
                      argv_state=argv_state, added_sandbox=added_sandbox, argv_why=argv_why,
                      other_fatal=[l for l in matched if l["level"] == "FATAL" and SANDBOX_TEXT not in l["text"]]
                      if tree_ok and finished else [],
                      result="resolved" if launch["resolved"] else "rejected" if launch["rejected"] else "no result")
        res["launches"].append(launch)
    known = set()
    for c in cases:
        own = [l for l in res["launches"] if l["case"] == c["id"] and l["own"]]
        report = reports["unobserved" if unobserved(c, cases_doc) else "observed"]
        res["cases"][c["id"]] = judge(arm, c, own, report, tree_ok, known, not unobserved(c, cases_doc))
    for report in reports.values():
        if not tree_ok or not report["finished"]:
            continue
        for t in report["junit"] or []:
            if t["kind"] == "fail" and (t["file"], t["classname"], t["name"]) not in known and t["file"] in cases_doc["files"]:
                res["others"].append(t)
    if all(report.get("stopped") for report in reports.values()):
        res["kernel"] = "unknown", [], STOP_LABEL
    else:
        res["kernel"] = read_kernel(out, arm, record, {l["pid"] for l in res["launches"] if l["pid"] is not None})
    return res


def judge(arm, c, own, report, tree_ok, known, observed):
    """One case's verdict in one arm, from its own run's report. `known` collects the JUnit identities the
    case accounts for; `observed` is False for a case of an unobserved file (its launch is not observed)."""
    base = {"launches": own, "outcome": "", "why": "", "observed": observed}
    fixture = c["kind"] == "fixture"
    row_name = UNNAMED if fixture else c["name"]
    # Identity accounting is independent of whether this report may receive a verdict.
    known.add((c["file"], c["classname"], row_name))
    if report.get("stopped"):
        return {**base, "verdict": "UNKNOWN", "why": STOP_LABEL, "outcome": STOP_LABEL}
    if not tree_ok:
        return {**base, "verdict": "UNKNOWN", "why": "the arm did not run the tree the case map names", "outcome": "?"}
    junit = report["junit"]
    if not report["finished"]:
        return {**base, "verdict": "UNKNOWN", "why": f"its {report['run']} run's report is not complete: {report['note']}",
                "outcome": "?"}
    rows = [t for t in junit if (t["file"], t["classname"], t["name"]) == (c["file"], c["classname"], row_name)]
    if len(rows) > 1:
        return {**base, "verdict": "UNKNOWN", "why": f"{len(rows)} JUnit rows of one identity", "outcome": "duplicate"}
    row = rows[0] if rows else None
    if arm == "pinned":
        if row is None:
            return {**base, "verdict": "UNKNOWN", "why": "its row is not in the JUnit report", "outcome": "missing"}
        cls = failure_class(row["kind"], row["type"], row["message"])
        outcome = row["kind"] if cls is None else f"fail ({cls})"
        if row["kind"] == "skip":
            return {**base, "verdict": "UNKNOWN", "why": "skipped", "outcome": outcome}
        if row["kind"] == "pass":
            return {**base, "verdict": "NOT REPRODUCED", "why": "it passed", "outcome": outcome}
        if cls == c["recorded"]:
            return {**base, "verdict": "REPRODUCED", "outcome": outcome}
        return {**base, "verdict": "DIFFERENT", "why": f"{row['type']}: {row['message'].splitlines()[0][:160] if row['message'] else ''}",
                "outcome": outcome}
    # The runner arm: the case must get past its own launch and pass.
    if row is not None and row["kind"] == "fail":
        cls = failure_class(row["kind"], row["type"], row["message"])
        verdict = "FAILED" if cls == c["recorded"] else "DIFFERENT"
        return {**base, "verdict": verdict, "outcome": f"fail ({cls})",
                "why": f"{row['type']}: {row['message'].splitlines()[0][:160] if row['message'] else ''}"}
    if fixture:
        tests = [t for t in junit if t["file"] == c["file"] and t["classname"] in c["owner"]["suites"] and t["name"] != UNNAMED]
        for t in tests:
            known.add((t["file"], t["classname"], t["name"]))
        failed = [t for t in tests if t["kind"] == "fail"]
        want = c["owner"]["tests"]
        outcome = f"{sum(t['kind'] == 'pass' for t in tests)} of {want} real tests passed"
        if failed:
            return {**base, "verdict": "DIFFERENT", "outcome": outcome,
                    "why": "real tests failed: " + "; ".join(f"{t['classname']} > {t['name']}" for t in failed[:4])}
        if row is not None:
            return {**base, "verdict": "UNKNOWN", "outcome": outcome, "why": f"its unnamed row is still there ({row['kind']})"}
        if not tests:
            return {**base, "verdict": "UNKNOWN", "outcome": "no unnamed row and no real test",
                    "why": "the unnamed row is gone but none of the fixture's tests ran: not a pass"}
        if len(tests) != want or any(t["kind"] != "pass" for t in tests):
            return {**base, "verdict": "UNKNOWN", "outcome": outcome,
                    "why": f"{len(tests)} real tests in the report ({sum(t['kind'] == 'skip' for t in tests)} skipped), the case map counts {want}"}
    else:
        if row is None:
            return {**base, "verdict": "UNKNOWN", "why": "its row is not in the JUnit report", "outcome": "missing"}
        outcome = row["kind"]
        if row["kind"] != "pass":
            return {**base, "verdict": "UNKNOWN", "why": row["kind"], "outcome": outcome}
    if not observed:
        return {**base, "verdict": "PASSED", "outcome": outcome,
                "why": "from its JUnit entry alone: its file runs without the observer, so its launch is not observed"}
    if not own:
        return {**base, "verdict": "UNKNOWN", "outcome": outcome, "why": "its own launch was not observed"}
    if not all(l["result"] == "resolved" for l in own):
        return {**base, "verdict": "UNKNOWN", "outcome": outcome,
                "why": "it passed, but not every launch of its own returned a browser: " + ", ".join(l["result"] for l in own)}
    return {**base, "verdict": "PASSED", "outcome": outcome}


def hypothesis(case_reading):
    """The shared sandbox-failure hypothesis for one case of the pinned arm."""
    failed = [l for l in case_reading["launches"] if l["result"] == "rejected"]
    if not failed:
        return "UNKNOWN"
    if any(l["sandbox"] == "present" for l in failed):
        return "SUPPORTS"
    if all(l["sandbox"] == "absent" for l in failed):
        return "REFUTES"
    return "UNKNOWN"


def one_dispatch(arms):
    """None when the arms that ran are one dispatch's first attempt (one GITHUB_RUN_ID, attempt 1); else
    why not. An arm is never repeated by dispatching again or by re-running the job: a fault that ends a leg
    is read from its log and reported to the architect first."""
    ran = [(a, arms[a]["record"]) for a in ARMS if arms[a]["ran"]]
    ids = {str(r.get("run_id") or "") for _, r in ran}
    attempts = {a: str(r.get("run_attempt") or "") for a, r in ran}
    if "" in ids:
        return "an arm records no GITHUB_RUN_ID"
    if len(ids) > 1:
        return f"the arms come from different runs ({', '.join(sorted(ids))})"
    repeated = {a: n for a, n in attempts.items() if n != "1"}
    if repeated:
        return "an arm ran in a re-run, not the dispatch's first attempt (" + ", ".join(f"{a}: attempt {n or '?'}" for a, n in repeated.items()) + ")"
    return None


def evaluate(out, cases_doc):
    arms = {arm: read_arm(out, arm, cases_doc) for arm in ARMS}
    readings = {c["id"]: hypothesis(arms["pinned"]["cases"][c["id"]]) for c in cases_doc["cases"]}
    guard = one_dispatch(arms)
    if guard:
        for a in ARMS:
            for r in arms[a]["cases"].values():
                r.update(verdict="UNKNOWN", why=guard)
        readings = {k: "UNKNOWN" for k in readings}
        return {"arms": arms, "hypothesis": readings, "guard": guard, "exit": 2}
    want = {"pinned": "REPRODUCED", "runner": "PASSED"}
    contrary = any(r["verdict"] not in (want[a], "UNKNOWN") for a in ARMS for r in arms[a]["cases"].values())
    contrary = contrary or any(arms[a]["others"] for a in ARMS)
    contrary = contrary or any(l["other_fatal"] for a in ARMS for l in arms[a]["launches"] if l["own"])
    unknown = any(r["verdict"] == "UNKNOWN" for a in ARMS for r in arms[a]["cases"].values())
    observed = [c["id"] for c in cases_doc["cases"] if not unobserved(c, cases_doc)]
    unknown = unknown or any(readings[i] == "UNKNOWN" for i in observed)
    unknown = unknown or any(l["added_sandbox"] for a in ARMS for l in arms[a]["launches"] if l["own"])
    return {"arms": arms, "hypothesis": readings, "guard": None, "exit": 1 if contrary else 2 if unknown else 0}


def cell(text):
    return str(text).replace("|", "\\|").replace("\n", " ")


def render(reading, cases_doc, out):
    arms, lines = reading["arms"], []
    add = lines.append
    add(f"# A1-prime reading (exit {reading['exit']})")
    add("")
    add(f"Case map: tree {cases_doc['tree']}, {len(cases_doc['cases'])} cases over {len(cases_doc['files'])} files.")
    runs = ", ".join(f"{a}: run {arms[a]['record'].get('run_id')} attempt {arms[a]['record'].get('run_attempt')}"
                     for a in ARMS if arms[a]["ran"])
    add(f"Dispatch: {runs or 'no arm ran'}." + (f" Not read: {reading['guard']}." if reading["guard"] else ""))
    unread = cases_doc.get("unobserved", [])
    if unread:
        add("")
        add(f"Limit ({DECISION}, decision 3): {', '.join(unread)} runs in each arm in a bun run of its own, with the same "
            "flags and binary and without the observer. Its launch is not observed, no line of its log is linked to a "
            "launch, its verdict comes from its JUnit entry alone, and its hypothesis reading is UNKNOWN and does not count "
            "toward the exit. Its own failure message carries Chrome's stderr.")
    for arm in ARMS:
        a = arms[arm]
        rec = a["record"]
        counts = Counter(r["verdict"] for r in a["cases"].values())
        add("")
        add(f"## Arm {arm}: " + ", ".join(f"{v} {n}" for v, n in sorted(counts.items())))
        add("")
        if rec:
            add(f"- executable `{rec.get('exe')}`, bun exit {rec.get('rc')} (observed run) and {rec.get('rc_unobserved')} "
                f"(unobserved run), {rec.get('secs')} s, commit {rec.get('commit')}")
        for note in a["notes"]:
            add(f"- {note}")
        add("")
        add("Surviving launch-owned process witness (read-only snapshot; not a cleanup proof):")
        for line in a["surviving_pids"].splitlines():
            add(f"- {cell(line)}")
        add("")
        add("| case | identity | launches (tag, result) | Launched pid | matched Chrome lines | sandbox message | actual argv vs original args | outcome | verdict |")
        add("| --- | --- | --- | --- | --- | --- | --- | --- | --- |")
        for c in cases_doc["cases"]:
            r = a["cases"][c["id"]]
            own = r["launches"]
            if unobserved(c, cases_doc):
                tags, pids, matched = "not observed (no preload)", "-", "not read"
            else:
                tags = ", ".join(f"{l['tag'][:8]} {l['result']}" for l in own) or "none observed"
                pids = ", ".join(str(l["pid"]) if l["pid"] is not None else f"? ({l['why']})" for l in own) or "-"
                matched = "; ".join(f"{len(l['matched'])}: " + " / ".join(sorted({f"{m['level']} {m['source']}" for m in l["matched"]}))
                                    for l in own if l["matched"]) or "0"
            sandbox = ", ".join(l["sandbox"] for l in own) or "unknown"
            argv = "; ".join(l["argv_state"] + (": " + ", ".join(l["added_sandbox"]) if l["added_sandbox"] else "")
                             + (f" ({l['argv_why']})" if l["argv_why"] else "") for l in own) or "unknown (not observed)"
            verdict = r["verdict"] + (f" ({r['why']})" if r.get("why") else "")
            add(f"| {c['id']} | {cell(c['file'].split('/')[-1])} :: {cell(c['classname'] or '(none)')} :: {cell(c['name'])} | "
                f"{cell(tags)} | {cell(pids)} | {cell(matched)} | {sandbox} | {cell(argv)} | {cell(r['outcome'])} | {cell(verdict)} |")
        other = [l for l in a["launches"] if not l["own"]]
        if other:
            add("")
            add(f"Launches that are no case's own ({len(other)}): " + "; ".join(
                f"{l['tag'][:8]} {l['result']} at {l['frames'][-1]['file'].split('/')[-1]}:{l['frames'][-1]['line']}"
                + (f" ({l['why']})" if l["case"] else "") if l["frames"]
                else f"{l['tag'][:8]} {l['result']} with no test frame" for l in other))
        fatal = [(l, m) for l in a["launches"] for m in l["other_fatal"]]
        if a["others"] or fatal:
            add("")
            add("Different failures, each needing its own cause reading:")
            for t in a["others"]:
                add(f"- {cell(t['file'])} :: {cell(t['classname'])} :: {cell(t['name'])}: {cell(t['type'])} "
                    f"{cell(t['message'].splitlines()[0][:200] if t['message'] else '')}")
            for l, m in fatal:
                add(f"- launch {l['tag'][:8]} (case {l['case']}): FATAL {cell(m['source'])} {cell(m['text'][:200])}")
        rewritten = [l for l in a["launches"] if l["added_sandbox"]]
        if rewritten:
            add("")
            add("Argument-comparison limits: sandbox flags in resolved /proc argv but absent from the original supplied args "
                "(a launch-layer or wrapper difference, not attributed to a cause):")
            for l in rewritten:
                add(f"- launch {l['tag'][:8]}: {cell(', '.join(l['added_sandbox']))}")
        state, klines, why = a.get("kernel", ("unknown", [], "not read"))
        add("")
        add(f"Kernel audit lines in the arm's window: {state}" + (f" ({why})" if why else ""))
        for k in klines[:20]:
            add(f"- [{k['t']:.6f}] {'linked to a launch' if k['linked'] else 'linked to no launch'}: {cell(k['text'][:300])}")
    add("")
    add("## Shared sandbox-failure hypothesis (pinned arm)")
    add("")
    for group in ("G1", "G2"):
        ids = [c["id"] for c in cases_doc["cases"] if c["group"] == group]
        counts = Counter(reading["hypothesis"][i] for i in ids)
        add(f"- {group}: " + ", ".join(f"{v} {n}" for v, n in sorted(counts.items())) + " (" +
            ", ".join(f"{i} {reading['hypothesis'][i]}" + (" (not observed, by decision)" if i in
                      {c['id'] for c in cases_doc['cases'] if unobserved(c, cases_doc)} else "") for i in ids) + ")")
    add("")
    add("## Host records")
    for label in ["before"] + [f"after-{a}" for a in ARMS]:
        s = host_sections(os.path.join(out, f"host-{label}.txt"))
        add("")
        if s is None:
            add(f"- {label}: not recorded")
            continue
        pretty = re.search(r'^PRETTY_NAME="?([^"\n]*)', s.get("os-release", ("", ""))[1], re.M)
        add(f"- {label}: {pretty.group(1) if pretty else '?'}; {s.get('uname', ('', '?'))[1].strip()}; "
            f"{s.get('image', ('', '?'))[1].strip()}")
        for key in ("userns", "apparmor-enabled", "auditd", "dmesg"):
            if key in s:
                add(f"  - {key} (exit {s[key][0]}): {cell(' ; '.join(x for x in s[key][1].splitlines()[:8] if x.strip()))}")
        for path, fields in exe_records(s).items():
            add(f"  - exe {path}: " + "; ".join(f"{k} {fields[k]}" for k in ("resolved", "kind", "sha256", "version", "last-command")
                                                if k in fields))
        for key in sorted(k for k in s if k.startswith("sandbox-helper")):
            add(f"  - {key}: {cell(s[key][1].strip())}")
    return "\n".join(lines) + "\n"


def cmd_files(cases_path, which):
    doc = json.load(open(cases_path))
    skip = set(doc.get("unobserved", []))
    for f in doc["files"]:
        if (f in skip) == (which == "unobserved"):
            print(f"./{f}")


def cmd_arm(out, arm, exe, rc, rc_unobserved, secs, up0, upmid, up1, commit, test_dir):
    """OUT/ARM/arm.json: what ran (the executable, each run's bun exit, the uptime window and the observed
    run's end in it, the commit, the dispatch's run id and attempt) and the sha256 of each file of the case
    map (a1prime-cases.json beside this file) as the arm read it."""
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "a1prime-cases.json")) as fh:
        files = json.load(fh)["files"]
    digests = {}
    for f in files:
        try:
            digests[f] = hashlib.sha256(open(os.path.join(test_dir, f), "rb").read()).hexdigest()
        except OSError:
            digests[f] = None
    os.makedirs(os.path.join(out, arm), exist_ok=True)
    with open(os.path.join(out, arm, "arm.json"), "w") as fh:
        json.dump({"arm": arm, "exe": exe, "rc": rc, "rc_unobserved": rc_unobserved, "secs": secs, "uptime_start": up0,
                   "uptime_observed_end": upmid, "uptime_end": up1, "commit": commit, "sha256": digests,
                   "run_id": os.environ.get("GITHUB_RUN_ID"), "run_attempt": os.environ.get("GITHUB_RUN_ATTEMPT")}, fh, indent=1)


def cmd_survivors(out, arm, run):
    """Sample only observer-owned Launched pids: pid, ppid, stat, comm, never argv or environment."""
    d = os.path.join(out, arm)
    records, bad = observer_records(os.path.join(d, "observer.jsonl"))
    launches = gather_launches(records or [])
    counts = Counter(p for launch in launches.values() for p in launch["launched"])
    pids = sorted({launch["launched"][0] for launch in launches.values()
                   if launch["frames"] is not None and len(launch["launched"]) == 1
                   and launch["launched"][0] > 0 and counts[launch["launched"][0]] == 1})
    lines = [f"Snapshot after {run} stop-policy trigger (policy exit codes: 124/137). "
             "The observed trigger status is in arm.json. The termination cause is unknown.",
             "PID continuity/reuse, unrecorded descendants and later exits are unknown; this is not a cleanup proof."]
    if run == "unobserved":
        lines.append("unknown: role-ax ownership is unobservable (no preload); sampled pids were recorded in the earlier observed run.")
    if not pids:
        lines.append("unknown: no unambiguous launch-owned pids were recorded.")
    if bad or any(launch["frames"] is None or len(launch["launched"]) != 1
                  or any(counts[p] != 1 for p in launch["launched"]) for launch in launches.values()):
        lines.append("unknown: ownership evidence is incomplete or ambiguous.")
    for pid in pids:
        # /proc stat encloses comm in parentheses; split at the last ')' because comm may contain ')'.
        try:
            with open(f"/proc/{pid}/stat") as fh:
                identity, fields = fh.read().rsplit(")", 1)
            got_pid, comm = identity.split(" (", 1)
            stat, ppid = fields.split()[:2]
            if int(got_pid) != pid or not ppid.isdigit() or len(stat) != 1:
                raise ValueError("invalid process identity")
            lines.append(f"pid {pid} ppid {ppid} stat {stat} comm {cell(comm)} (present; launch continuity unknown)")
        except FileNotFoundError:
            lines.append(f"pid {pid}: not present at snapshot; exit/ownership continuity unknown")
        except (OSError, ValueError):
            lines.append(f"pid {pid}: unknown (process identity unreadable)")
    with open(os.path.join(d, "surviving-pids.txt"), "w") as fh:
        fh.write("\n".join(lines) + "\n")


def cmd_read(out, cases_path):
    cases_doc = json.load(open(cases_path))
    reading = evaluate(out, cases_doc)
    sys.stdout.write(render(reading, cases_doc, out))
    return reading["exit"]


# ---------------------------------------------------------------------------------------------------------------
# The controls: made-up arms whose right reading is known. test/c.test.ts stands for role-ax: unobserved.

CASES = {
    "tree": "t" * 40,
    "files": ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"],
    "unobserved": ["test/c.test.ts"],
    "sha256": {"test/a.test.ts": "aa", "test/b.test.ts": "bb", "test/c.test.ts": "cc"},
    "cases": [
        {"id": "G1.1", "group": "G1", "file": "test/a.test.ts", "classname": "suite a", "name": "launches",
         "kind": "test", "line": 10, "span": [10, 20], "site": [12, 13], "recorded": LAUNCH_SANDBOX},
        {"id": "G1.2", "group": "G1", "file": "test/b.test.ts", "classname": "suite b", "name": UNNAMED,
         "kind": "fixture", "line": 5, "span": [5, 8], "site": [7, 7], "recorded": LAUNCH_SANDBOX,
         "owner": {"suites": ["suite b"], "lines": [3], "tests": 2}},
        {"id": "G1.6", "group": "G1", "file": "test/c.test.ts", "classname": "", "name": UNNAMED,
         "kind": "fixture", "line": 3, "span": [3, 6], "site": [5, 5], "recorded": LAUNCH_SANDBOX,
         "owner": {"suites": ["suite c1", "suite c2"], "lines": [8, 20], "tests": 12}},
        {"id": "G2.1", "group": "G2", "file": "test/a.test.ts", "classname": "suite a", "name": "relay one",
         "kind": "test", "line": 30, "span": [30, 40], "site": [50, 55], "recorded": TARGET_CLOSED},
        {"id": "G2.2", "group": "G2", "file": "test/a.test.ts", "classname": "suite a", "name": "relay two",
         "kind": "test", "line": 60, "span": [60, 70], "site": [50, 55], "recorded": TARGET_CLOSED},
    ],
}
CFT = "/cft/chrome-linux64/chrome"
WRAPPER = "/usr/bin/google-chrome"
HOST = f"""@@ os-release
PRETTY_NAME="Ubuntu 24.04.3 LTS"
@@ exit 0
@@ exe {CFT}
path: {CFT}
resolved: {CFT}
kind: elf
@@ exit 0
@@ exe {WRAPPER}
path: {WRAPPER}
resolved: /opt/google/chrome/google-chrome
kind: script
last-command: exec -a "$0" "$HERE/chrome" "$@"
@@ exit 0
"""
FATAL = "[{pid}:{pid}:1207/174646.126566:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:144] No usable sandbox! If you are running on Ubuntu 23.10+ ..."
SANDBOX_MESSAGE = "Failed to launch the browser process:  Code: null\n\nstderr:\n" + FATAL.format(pid=1)
CLOSED = ("TargetCloseError", "Protocol error (Target.setDiscoverTargets): Target closed")


def frames(*places):
    return [{"fn": "", "file": f, "line": line, "column": 1, "async": True} for f, line in places]


def launch_records(tag, exe, places, pid=None, exited=True, result=None, exe_link=None, extra_launched=None):
    recs = [{"event": "launch", "tag": tag, "executablePath": exe, "pipe": False, "frames": frames(*places)},
            {"event": "launcher", "tag": tag, "message": f"Launching {exe} --headless=new"}]
    if pid is not None:
        recs.append({"event": "launcher", "tag": tag, "message": f"Launched {pid}"})
    if extra_launched is not None:
        recs.append({"event": "launcher", "tag": tag, "message": f"Launched {extra_launched}"})
    if pid is not None and exited:
        recs.append({"event": "launcher", "tag": tag, "message": f"Browser process {pid} onExit"})
    if result == "resolved":
        recs.append({"event": "resolved", "tag": tag, "pid": pid, "exe": exe_link})
    elif result:
        recs.append({"event": "rejected", "tag": tag, "name": result[0], "message": result[1]})
    return recs


def junit_xml(rows):
    """rows: (file, classname, name, kind, type, message)."""
    root = ET.Element("testsuites")
    suite = ET.SubElement(root, "testsuite", name="all")
    for f, cls, name, kind, ftype, message in rows:
        tc = ET.SubElement(suite, "testcase", name=name, classname=cls, file=f)
        if kind == "fail":
            ET.SubElement(tc, "failure", type=ftype, message=message)
        elif kind == "skip":
            ET.SubElement(tc, "skipped")
    return ET.tostring(root, encoding="unicode")


def write_arm(out, arm, exe, records, log_lines, rows, ax_rows, ax_log=(), status="FAIL", ax_status="FAIL", commit=None,
              sha=None, run_id="77", attempt="1", rc="1", rc_unobserved="1", survivors=None):
    """One made-up arm: the observed run (records, log_lines, rows) and the unobserved run (ax_rows, ax_log);
    ax_rows None leaves the unobserved run's report out."""
    d = os.path.join(out, arm)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "arm.json"), "w") as fh:
        json.dump({"arm": arm, "exe": exe, "rc": rc, "rc_unobserved": rc_unobserved, "secs": "9", "uptime_start": "100.0",
                   "uptime_observed_end": "180.0", "uptime_end": "200.0", "commit": commit or CASES["tree"],
                   "sha256": sha or CASES["sha256"], "run_id": run_id, "run_attempt": attempt}, fh)
    for name, st in (("bun.json", status), ("role-ax.bun.json", ax_status)):
        with open(os.path.join(d, name), "w") as fh:
            json.dump({"status": st, "note": "" if st != "UNKNOWN" else "exit 124: the run did not finish"}, fh)
    with open(os.path.join(d, "observer.jsonl"), "w") as fh:
        for r in [{"event": "observer", "wrapped": True}] + records:
            fh.write(json.dumps(r) + "\n")
    with open(os.path.join(d, "bun.log"), "w") as fh:
        fh.write("\n".join(log_lines) + "\n")
    with open(os.path.join(d, "junit.xml"), "w") as fh:
        fh.write(junit_xml(rows))
    with open(os.path.join(d, "role-ax.log"), "w") as fh:
        fh.write("\n".join(ax_log) + "\n")
    if ax_rows is not None:
        with open(os.path.join(d, "role-ax.junit.xml"), "w") as fh:
            fh.write(junit_xml(ax_rows))
    if survivors is not None:
        with open(os.path.join(d, "surviving-pids.txt"), "w") as fh:
            fh.write(survivors)


def pinned_arm(out, ax=True, **kw):
    """The pinned arm whose right reading is: all five REPRODUCED; G2.1 SUPPORTS by its own pid; G2.2
    REFUTES, though a sandbox line of another pid is printed right after its records, and though the
    unobserved run's log holds a sandbox line of G2.2's own pid; a launch recorded in c (role-ax) links
    nothing though the observed log holds a line of its pid; G1.6 REPRODUCED from its own report."""
    a, b, c = "test/a.test.ts", "test/b.test.ts", "test/c.test.ts"
    records = (launch_records("t-g11", CFT, [(a, 12), (a, 12)], pid=100, result=("Error", "Failed to launch the browser process:  Code: null"))
               + launch_records("t-g12", CFT, [(b, 7)], pid=200, result=("Error", "Failed to launch the browser process:  Code: null"))
               + launch_records("t-g21", CFT, [(a, 52), (a, 35)], pid=300, result=CLOSED)
               + launch_records("t-g22", CFT, [(a, 51), (a, 65)], pid=400, result=CLOSED)
               + launch_records("t-ax", CFT, [(c, 5), (c, 5)], pid=900, result=("Error", "Failed to launch the browser process:  Code: null"))
               + launch_records("t-ax-outside", CFT, [(c, 99)], pid=901, result=CLOSED))
    log = [FATAL.format(pid=100), "Received signal 6", FATAL.format(pid=200), FATAL.format(pid=300),
           "(fail) suite a > relay one", FATAL.format(pid=401), "(fail) suite a > relay two", FATAL.format(pid=900), FATAL.format(pid=901)]
    rows = [(a, "suite a", "launches", "fail", "Error", SANDBOX_MESSAGE), (b, "suite b", UNNAMED, "fail", "Error", SANDBOX_MESSAGE),
            (a, "suite a", "relay one", "fail", *CLOSED), (a, "suite a", "relay two", "fail", *CLOSED),
            (a, "suite a", "an unrelated test", "pass", "", "")]
    ax_rows = [(c, "", UNNAMED, "fail", "Error", SANDBOX_MESSAGE)] if ax else None
    write_arm(out, "pinned", CFT, records, log, rows, ax_rows, ax_log=[FATAL.format(pid=400)], **kw)


def runner_arm(out, f12_tests=2, f12_unnamed=False, g21_observed=False, ax_tests=12, **kw):
    """The runner arm: G1.1 PASSED (its wrapper exec verified, no sandbox line: absent); G1.2 PASSED, but its
    wrapper exec is not verified (/proc/<pid>/exe is bash), so the sandbox line of its pid stays unread;
    G2.1 passed with no observed launch: UNKNOWN; G2.2 PASSED with an ambiguous pid (two launches); G1.6
    PASSED from its own report alone, without the observer."""
    a, b, c = "test/a.test.ts", "test/b.test.ts", "test/c.test.ts"
    records = (launch_records("r-g11", WRAPPER, [(a, 12)], pid=500, result="resolved", exe_link="/opt/google/chrome/chrome")
               + launch_records("r-g12", WRAPPER, [(b, 7)], pid=600, result="resolved", exe_link="/usr/bin/bash")
               + launch_records("r-g22", WRAPPER, [(a, 50), (a, 62)], pid=700, result="resolved", exe_link="/opt/google/chrome/chrome")
               + launch_records("r-other", WRAPPER, [(a, 90)], pid=700, result="resolved", exe_link="/opt/google/chrome/chrome"))
    if g21_observed:
        records += launch_records("r-g21", WRAPPER, [(a, 50), (a, 33)], pid=800, result="resolved", exe_link="/opt/google/chrome/chrome")
    log = [FATAL.format(pid=600), FATAL.format(pid=700)]
    rows = [(a, "suite a", "launches", "pass", "", ""), (a, "suite a", "relay one", "pass", "", ""),
            (a, "suite a", "relay two", "pass", "", "")]
    rows += [(b, "suite b", f"real {i}", "pass", "", "") for i in range(f12_tests)]
    if f12_unnamed:
        rows.append((b, "suite b", UNNAMED, "fail", "Error", SANDBOX_MESSAGE))
    ax_rows = [(c, f"suite c{i % 2 + 1}", f"ax {i}", "pass", "", "") for i in range(ax_tests)]
    write_arm(out, "runner", WRAPPER, records, log, rows, ax_rows, **{"status": "PASS", "ax_status": "PASS", **kw})


def scenario(build):
    out = tempfile.mkdtemp(prefix="a1prime-selftest-")
    try:
        with open(os.path.join(out, "host-before.txt"), "w") as fh:
            fh.write(HOST)
        build(out)
        reading = evaluate(out, CASES)
        render(reading, CASES, out)
        return reading, out
    finally:
        shutil.rmtree(out, ignore_errors=True)


def selftest():
    failures = []

    def check(name, got, want):
        ok = got == want
        print(f"{'ok  ' if ok else 'FAIL'} {name}" + ("" if ok else f": got {got!r}, want {want!r}"))
        if not ok:
            failures.append(name)

    def verdicts(reading, arm):
        return {k: v["verdict"] for k, v in reading["arms"][arm]["cases"].items()}

    def launch(reading, arm, tag):
        return next(l for l in reading["arms"][arm]["launches"] if l["tag"] == tag)

    arg_sample = {"shape": {"args": ["--disable-gpu-sandbox", "--headless=new"]},
                  "resolved": {"argv": ["/opt/google/chrome/chrome", "--headless=new", "--disable-gpu-sandbox", "--no-sandbox"]}}
    check("resolved argv: a sandbox flag not in the original args is reported",
          argv_reading(arg_sample), ("additional", ["--no-sandbox"], None))
    check("resolved argv: an existing sandbox flag is not reported as added",
          argv_reading({**arg_sample, "resolved": {"argv": ["/chrome", "--disable-gpu-sandbox"]}}),
          ("no additional sandbox flags", [], None))
    check("resolved argv: missing argv stays unknown, not an empty comparison",
          argv_reading({**arg_sample, "resolved": {}})[0], "unknown")
    check("resolved argv: a launch rejected before resolution has no real argv observation",
          argv_reading({**arg_sample, "resolved": None})[0], "unknown")
    wrapper_record = {"exe /wrapper": ("0", "kind: script\nresolved: /opt/chrome/wrapper\n"
                                     "wrapper-text-begin\nkind: elf\nexec chrome --no-sandbox\nwrapper-text-end")}
    check("the complete wrapper body cannot overwrite its metadata",
          exe_records(wrapper_record)["/wrapper"]["kind"], "script")

    both, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out)))
    check("pinned: every recorded failure reproduced, role-ax's from its own report", verdicts(both, "pinned"),
          {"G1.1": "REPRODUCED", "G1.2": "REPRODUCED", "G1.6": "REPRODUCED", "G2.1": "REPRODUCED", "G2.2": "REPRODUCED"})
    check("pid match: the sandbox line of the launch's own Launched pid is present",
          (launch(both, "pinned", "t-g21")["pid"], launch(both, "pinned", "t-g21")["sandbox"]), (300, "present"))
    check("no order link: a sandbox line of pid 401 printed next to launch 400 is not its; its complete dump lacks it",
          (launch(both, "pinned", "t-g22")["sandbox"], len(launch(both, "pinned", "t-g22")["matched"])), ("absent", 0))
    check("role-ax: a sandbox line of pid 400 in the unobserved run's log is never linked to launch 400",
          launch(both, "pinned", "t-g22")["sandbox"], "absent")
    ax = launch(both, "pinned", "t-ax")
    check("role-ax: a launch recorded in its file is never linked, though the observed log holds a line of its pid",
          (ax["case"], ax["own"], ax["pid"], len(ax["matched"]), "never linked" in (ax["why"] or "")), ("G1.6", False, None, 0, True))
    ax_outside = launch(both, "pinned", "t-ax-outside")
    check("role-ax: a frame outside its fixture span still cannot link a launch",
          (ax_outside["case"], ax_outside["own"], ax_outside["pid"], ax_outside["matched"]), (None, False, None, []))
    check("hypothesis: G2.1 supports, G2.2 refutes, G1 supports, role-ax unknown",
          both["hypothesis"], {"G1.1": "SUPPORTS", "G1.2": "SUPPORTS", "G1.6": "UNKNOWN", "G2.1": "SUPPORTS", "G2.2": "REFUTES"})
    check("a launch placed by its outermost test frame, own only through its launch call",
          (launch(both, "pinned", "t-g22")["case"], launch(both, "pinned", "t-g22")["own"]), ("G2.2", True))
    check("wrapper: a verified exec (/proc/<pid>/exe beside the wrapper) links the pid",
          (launch(both, "runner", "r-g11")["pid"], launch(both, "runner", "r-g11")["sandbox"]), (500, "absent"))
    g12 = launch(both, "runner", "r-g12")
    check("wrapper: /proc/<pid>/exe is bash, so the exec is not verified and the sandbox line of pid 600 stays unread",
          (g12["pid"], g12["sandbox"], len(g12["matched"]), "not verified" in (g12["why"] or "")), (None, "unknown", 0, True))
    check("a pid launched twice in the arm links neither launch",
          (launch(both, "runner", "r-g22")["pid"], launch(both, "runner", "r-other")["pid"]), (None, None))
    check("runner: passes past own launches; an unobserved launch is UNKNOWN though the test passed; role-ax from its JUnit",
          verdicts(both, "runner"), {"G1.1": "PASSED", "G1.2": "PASSED", "G1.6": "PASSED", "G2.1": "UNKNOWN", "G2.2": "PASSED"})
    g16 = both["arms"]["runner"]["cases"]["G1.6"]
    check("role-ax without the preload passing: PASSED from its 12 real tests, with no launch observed",
          (g16["verdict"], g16["launches"], g16["outcome"], g16["observed"]), ("PASSED", [], "12 of 12 real tests passed", False))
    check("a launch whose frames sit in no case is no case's own", (launch(both, "runner", "r-other")["case"],), (None,))
    check("exit 2 when one case is UNKNOWN and nothing reads against its arm", both["exit"], 2)

    full, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, g21_observed=True)))
    check("exit 0 when both arms read as expected, every case read; role-ax's UNKNOWN hypothesis does not count",
          (full["exit"], full["hypothesis"]["G1.6"]), (0, "UNKNOWN"))

    fewer, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, f12_tests=1, g21_observed=True)))
    check("fixture: one of its two real tests in the report is not a pass", verdicts(fewer, "runner")["G1.2"], "UNKNOWN")
    gone, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, f12_tests=0, g21_observed=True)))
    check("fixture: the unnamed row gone with no real test is not a pass", (verdicts(gone, "runner")["G1.2"],
          "not a pass" in gone["arms"]["runner"]["cases"]["G1.2"]["why"]), ("UNKNOWN", True))
    short, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, ax_tests=11, g21_observed=True)))
    check("role-ax keeps its fixture rule: 11 of its 12 real tests is not a pass", verdicts(short, "runner")["G1.6"], "UNKNOWN")
    still, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, f12_unnamed=True, g21_observed=True)))
    check("fixture: its launch failing again in the runner arm reads FAILED", verdicts(still, "runner")["G1.2"], "FAILED")
    check("exit 1 when a runner case fails", still["exit"], 1)

    def unfinished(out):
        pinned_arm(out, status="UNKNOWN")
        runner_arm(out, g21_observed=True)

    cut, _ = scenario(unfinished)
    check("an unfinished observed run: its cases UNKNOWN, an absent sandbox line unknown, G2.2's reading UNKNOWN; role-ax still read",
          (verdicts(cut, "pinned"), launch(cut, "pinned", "t-g22")["sandbox"], cut["hypothesis"]["G2.2"],
           launch(cut, "pinned", "t-g21")["sandbox"]),
          ({"G1.1": "UNKNOWN", "G1.2": "UNKNOWN", "G1.6": "REPRODUCED", "G2.1": "UNKNOWN", "G2.2": "UNKNOWN"}, "unknown", "UNKNOWN",
           "present"))
    check("unfinished report: original failures are not unrelated failures and the reading exits 2",
          (cut["arms"]["pinned"]["others"], cut["exit"]), ([], 2))

    def stopped_observed(out, rc):
        pinned_arm(out, status="UNKNOWN", rc=rc, rc_unobserved=STOPPED,
                   survivors="pid 300 ppid 1 stat S comm chrome (present; launch continuity unknown)\n")
        # Deliberately leave valid old reports in the omitted runs: stop metadata must override them.
        runner_arm(out, g21_observed=True, rc=STOPPED, rc_unobserved=STOPPED)

    for rc in ("124", "137"):
        stopped, _ = scenario(lambda out: stopped_observed(out, rc))
        check(f"timeout-stop {rc}: partial observed cases and all omitted cases stay UNKNOWN, exit 2",
              ({a: set(verdicts(stopped, a).values()) for a in ARMS}, stopped["exit"]),
              ({"pinned": {"UNKNOWN"}, "runner": {"UNKNOWN"}}, 2))
        omitted = [stopped["arms"]["pinned"]["cases"]["G1.6"], *stopped["arms"]["runner"]["cases"].values()]
        check(f"timeout-stop {rc}: every omitted case names not run: stopped after a timeout",
              [(r["why"], r["outcome"]) for r in omitted], [(STOP_LABEL, STOP_LABEL)] * len(omitted))
        check(f"timeout-stop {rc}: omitted reports never read stale JUnit or observer records",
              (stopped["arms"]["pinned"]["reports"]["unobserved"]["junit"], stopped["arms"]["runner"]["launches"]), (None, []))
        partial = launch(stopped, "pinned", "t-g21")
        check(f"timeout-stop {rc}: partial launch records and their linked FATAL evidence survive",
              (partial["pid"], partial["sandbox"], len(partial["matched"]), stopped["arms"]["pinned"]["others"]),
              (300, "present", 1, []))
        markdown = render(stopped, CASES, "")
        check(f"timeout-stop {rc}: markdown labels role-ax and both omitted runner invocations",
              (f"the unobserved run (role-ax.junit.xml): {STOP_LABEL}" in markdown,
               f"the observed run (junit.xml): {STOP_LABEL}" in markdown, markdown.count(STOP_LABEL) >= 9),
              (True, True, True))
        check(f"timeout-stop {rc}: markdown reports the surviving launch-owned pid witness",
              "pid 300 ppid 1 stat S comm chrome" in markdown, True)
        check(f"timeout-stop {rc}: an omitted arm has unknown surviving-pid evidence",
              stopped["arms"]["runner"]["surviving_pids"], "unknown (not recorded)")

    ax_stopped, _ = scenario(lambda out: (
        pinned_arm(out, ax_status="UNKNOWN", rc_unobserved="137",
                   survivors="unknown: role-ax ownership is unobservable (no preload)\n"),
        runner_arm(out, rc=STOPPED, rc_unobserved=STOPPED)))
    check("timeout-stop in role-ax: completed observed cases remain read; role-ax and the runner stay UNKNOWN",
          (verdicts(ax_stopped, "pinned"), set(verdicts(ax_stopped, "runner").values()), ax_stopped["exit"]),
          ({"G1.1": "REPRODUCED", "G1.2": "REPRODUCED", "G1.6": "UNKNOWN", "G2.1": "REPRODUCED", "G2.2": "REPRODUCED"},
           {"UNKNOWN"}, 2))
    check("surviving-pid ownership unobservable: markdown explicitly reads unknown",
          "unknown: role-ax ownership is unobservable (no preload)" in render(ax_stopped, CASES, ""), True)

    def sampled_witness(out):
        from io import StringIO
        from unittest.mock import patch

        write_arm(out, "pinned", CFT,
                  launch_records("partial", CFT, [("test/a.test.ts", 12)], pid=300, exited=False),
                  [FATAL.format(pid=300)], [], None, status="UNKNOWN", rc="124", rc_unobserved=STOPPED)
        runner_arm(out, rc=STOPPED, rc_unobserved=STOPPED)
        real_open = open
        sampled = []

        def witness_open(path, *args, **kwargs):
            if str(path).startswith("/proc/"):
                sampled.append(str(path))
                if str(path) != "/proc/300/stat":
                    raise AssertionError(f"unexpected process read: {path}")
                return StringIO("300 (chrome (worker)) S 1 0 0\n")
            return real_open(path, *args, **kwargs)

        with patch("builtins.open", witness_open):
            cmd_survivors(out, "pinned", "observed")
        check("surviving-pid collection reads only the launch-recorded pid's stat, never argv/environment",
              sampled, ["/proc/300/stat"])

    sampled, _ = scenario(sampled_witness)
    check("surviving-pid collection reports pid/ppid/stat/comm and preserves parenthesized comm",
          "pid 300 ppid 1 stat S comm chrome (worker)" in render(sampled, CASES, ""), True)

    def no_ownership(out):
        write_arm(out, "pinned", CFT, [], [], [], None, status="UNKNOWN", rc="137", rc_unobserved=STOPPED)
        runner_arm(out, rc=STOPPED, rc_unobserved=STOPPED)
        os.unlink(os.path.join(out, "pinned", "observer.jsonl"))
        cmd_survivors(out, "pinned", "unobserved")

    unowned, _ = scenario(no_ownership)
    check("surviving-pid collection with missing observer ownership is unknown, not a clean-exit witness",
          ("unknown: no unambiguous launch-owned pids were recorded." in render(unowned, CASES, ""),
           "unknown: role-ax ownership is unobservable (no preload)" in render(unowned, CASES, "")), (True, True))

    def ax_missing(out):
        pinned_arm(out, ax=False)
        runner_arm(out, g21_observed=True)

    nax, _ = scenario(ax_missing)
    check("role-ax's report missing: G1.6 UNKNOWN, the other cases still read, exit 2",
          (verdicts(nax, "pinned"), nax["exit"]),
          ({"G1.1": "REPRODUCED", "G1.2": "REPRODUCED", "G1.6": "UNKNOWN", "G2.1": "REPRODUCED", "G2.2": "REPRODUCED"}, 2))
    ax_cut, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, g21_observed=True, ax_status="UNKNOWN")))
    check("role-ax's run not complete: G1.6 UNKNOWN in that arm", verdicts(ax_cut, "runner")["G1.6"], "UNKNOWN")

    def no_launched(out):
        pinned_arm(out)
        runner_arm(out, g21_observed=True)
        path = os.path.join(out, "pinned", "observer.jsonl")
        kept = [l for l in open(path) if '"Launched 400"' not in l]
        open(path, "w").writelines(kept)

    missing, _ = scenario(no_launched)
    check("a launch with no Launched message is unlinked: UNKNOWN, never REFUTES",
          (launch(missing, "pinned", "t-g22")["pid"], missing["hypothesis"]["G2.2"]), (None, "UNKNOWN"))

    def different(out):
        pinned_arm(out)
        runner_arm(out, g21_observed=True)
        path = os.path.join(out, "pinned", "junit.xml")
        open(path, "w").write(junit_xml([
            ("test/a.test.ts", "suite a", "launches", "fail", "Error", "Failed to launch the browser process: spawn ENOENT"),
            ("test/b.test.ts", "suite b", UNNAMED, "fail", "Error", SANDBOX_MESSAGE),
            ("test/a.test.ts", "suite a", "relay one", "fail", *CLOSED), ("test/a.test.ts", "suite a", "relay two", "pass", "", ""),
            ("test/a.test.ts", "suite a", "an unrelated test", "fail", "Error", "expect(received).toBe(expected)")]))

    other, _ = scenario(different)
    check("pinned: another failure is DIFFERENT, a pass NOT REPRODUCED",
          (verdicts(other, "pinned")["G1.1"], verdicts(other, "pinned")["G2.2"]), ("DIFFERENT", "NOT REPRODUCED"))
    check("another failing test of the files is listed for its own cause reading",
          [t["name"] for t in other["arms"]["pinned"]["others"]], ["an unrelated test"])
    check("exit 1 on a different failure", other["exit"], 1)

    def bad_junit(out):
        pinned_arm(out)
        runner_arm(out, g21_observed=True)
        with open(os.path.join(out, "runner", "junit.xml"), "wb") as fh:
            fh.write(b'<testsuites><testcase name="$w\xc3' + b'1" classname="x" file="test/a.test.ts"/></testsuites>')

    broken, _ = scenario(bad_junit)
    check("a JUnit report that does not parse strictly leaves its run's cases UNKNOWN",
          set(v for k, v in verdicts(broken, "runner").items() if k != "G1.6"), {"UNKNOWN"})

    def other_tree(out):
        pinned_arm(out, commit="c" * 40)
        runner_arm(out, g21_observed=True)

    tree, _ = scenario(other_tree)
    check("an arm of another tree reads UNKNOWN, and its sandbox readings unknown",
          (set(verdicts(tree, "pinned").values()), launch(tree, "pinned", "t-g22")["sandbox"]), ({"UNKNOWN"}, "unknown"))
    check("wrong tree: original failures are not unrelated failures and the reading exits 2",
          (tree["arms"]["pinned"]["others"], tree["exit"]), ([], 2))

    alone, _ = scenario(lambda out: pinned_arm(out))
    check("an arm that did not run reads UNKNOWN", (set(verdicts(alone, "runner").values()), alone["exit"]), ({"UNKNOWN"}, 2))

    two, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, g21_observed=True, run_id="78")))
    check("one dispatch: arms of two runs read UNKNOWN, every case, exit 2",
          (set(verdicts(two, "pinned").values()) | set(verdicts(two, "runner").values()), two["exit"],
           "different runs" in (two["guard"] or "")),
          ({"UNKNOWN"}, 2, True))
    again, _ = scenario(lambda out: (pinned_arm(out), runner_arm(out, g21_observed=True, attempt="2")))
    check("one dispatch: an arm of a re-run (attempt 2) reads UNKNOWN, every case, exit 2",
          (set(verdicts(again, "runner").values()), again["exit"], "re-run" in (again["guard"] or "")), ({"UNKNOWN"}, 2, True))

    def kernel(out, first="0.000000", denied=True, auditd="none", at="150.100000"):
        pinned_arm(out)
        runner_arm(out, g21_observed=True)
        lines = [f"[{first}] Linux version 6.8.0", "[150.000000] chrome[300]: segfault"]
        if denied:
            lines.append(f'[{at}] audit: type=1400 audit(1:2): apparmor="DENIED" operation="capable" '
                         'profile="unprivileged_userns" pid=300 comm="chrome" capability=21')
        open(os.path.join(out, "kmsg-after-pinned.txt"), "w").write("\n".join(lines) + "\n")
        open(os.path.join(out, "host-after-pinned.txt"), "w").write(f"@@ dmesg\n{len(lines)} lines\n@@ exit 0\n@@ auditd\n{auditd}\n@@ exit 0\n")

    k1, _ = scenario(lambda out: kernel(out))
    state, klines, _ = k1["arms"]["pinned"]["kernel"]
    check("an audit line in the window, linked by its pid=", (state, [k["linked"] for k in klines]), ("present", [True]))
    k5, _ = scenario(lambda out: kernel(out, at="190.000000"))
    check("an audit line in the unobserved run's window is never linked, whatever its pid=",
          [k["linked"] for k in k5["arms"]["pinned"]["kernel"][1]], [False])
    k2, _ = scenario(lambda out: kernel(out, denied=False))
    check("no audit line in a complete kernel log reads absent", k2["arms"]["pinned"]["kernel"][0], "absent")
    k3, _ = scenario(lambda out: kernel(out, first="120.000000", denied=False))
    check("a kernel log that starts after the arm began reads unknown, not absent", k3["arms"]["pinned"]["kernel"][0], "unknown")
    k4, _ = scenario(lambda out: kernel(out, denied=False, auditd="auditd 1234"))
    check("with auditd running, no line in the kernel log is unknown, not absent", k4["arms"]["pinned"]["kernel"][0], "unknown")
    check("with no kernel record the audit reading is unknown", both["arms"]["runner"]["kernel"][0], "unknown")

    k6, _ = scenario(lambda out: (kernel(out, denied=False), stopped_observed(out, STOPPED)))
    check("timeout-stop: a fully omitted arm ignores complete host/kernel evidence",
          k6["arms"]["pinned"]["kernel"], ("unknown", [], STOP_LABEL))

    print(f"{len(failures)} of the controls failed" if failures else "every control passed")
    sys.exit(1 if failures else 0)


def main(argv):
    if argv[:1] == ["files"] and len(argv) == 3 and argv[2] in ("observed", "unobserved"):
        cmd_files(argv[1], argv[2])
    elif argv[:1] == ["arm"] and len(argv) == 12:
        cmd_arm(*argv[1:])
    elif argv[:1] == ["read"] and len(argv) == 3:
        sys.exit(cmd_read(argv[1], argv[2]))
    elif argv[:1] == ["surviving-pids"] and len(argv) == 4 and argv[3] in RUNS:
        cmd_survivors(*argv[1:])
    elif argv[:1] == ["selftest"]:
        selftest()
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
