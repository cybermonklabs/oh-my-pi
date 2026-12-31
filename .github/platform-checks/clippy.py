#!/usr/bin/env python3
"""Clippy on the macOS and Windows head trees of the platform checks (the clippy input).

Code that only macOS or only Windows builds (`#[cfg(windows)]`, `#[cfg(target_os = "macos")]`) is
linted nowhere else: sami-checks' clippy row runs on Linux. The head build job of each of those
platforms lints each crate the clippy input names, before it builds the tests, by the rule of the
Linux row (.github/sami-checks/clippy.sh and sc.py parse_clippy), against the known-findings list of
that platform in the tested tree: .github/platform-checks/clippy-known-<platform>.txt, in the shape
of sami-checks' clippy-baseline.txt (crate<TAB>file<TAB>code<TAB>count<TAB>message, `#` comments).

  FAIL     a finding beyond the list (a key the list lacks, or more places than its count), or a
           compile error with no code (its target was never linted), each place named
  KNOWN    findings, each within the list
  PASS     no finding
  UNKNOWN  no list in the tree, a line of it that does not parse, or two lines of it that name
           one finding (named), no record or log, a record of another attempt than the head
           build's newest, a log line not read (one that is not a whole cargo message and holds
           a `{` or a `}`: a record cut short, behind other text, or missing its start), an exit
           other than 0 or 101 (the time bound named), exit 101 with no finding of the crate's
           own, a compiler message of the crate that gives no finding the reader can place, a
           unit of the crate that cargo did not lint (each named), or the control not caught

A listed finding with fewer places here is stale: it is reported with the line that replaces it
(or "delete its line"), never a failure. A platform reads FAIL when a crate fails, else UNKNOWN
when a crate is UNKNOWN, else KNOWN when a crate is KNOWN, else PASS.

Each crate is linted with `cargo clippy -p CRATE --all-targets --no-deps --keep-going
--message-format=json -- --cap-lints warn` (every lint a warning, so a finding stops no unit's
compile), its sources touched first so that cargo lints a crate it already built as another crate's
dependency. The control: then an unused import under `#[cfg(all(test, <this platform>))]` is
appended to each crate's library root and the library's test unit is linted again (`--lib
--profile test`); the import must read as `unused_imports` there, which shows that clippy linted
code this platform alone builds. The library roots are then restored byte for byte, before the
build. The control is a pass of its own so that it cannot change what the first pass finds.

  clippy.py plan                     check PC_CLIPPY and PC_PLATFORMS; exit 1 with the reason
  clippy.py lint PLATFORM TREE OUT   the head build job's step: lint, control, restore. Writes
                                     OUT/record.json, OUT/metadata.json, OUT/known.txt (the tree's
                                     list, when it has one) and the logs; CARGO_TARGET_DIR is the
                                     target directory. Exit 1 only when a library root could not
                                     be restored (the build must not build the control).
  clippy.py judge PLATFORM DIR       one platform's result from DIR (lint's OUT) as JSON
  clippy.py selftest                 the controls on hand-made logs; exit 1 on a miss

pc.py report calls report() for the section of its summary, pc-report/clippy.json (sami-checks
reads it; it names the run and the attempt that wrote it, so a reader can refuse one an older
attempt left) and pc-report/clippy-lines-<platform>.txt: every finding of the run as list lines,
the input to regenerate a list. With no list in the tree, or one that does not parse, the lines
are the findings against an empty list (the input for a first list), and each crate's row keeps
its exit and seconds, though every crate reads UNKNOWN.
"""

import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

PLATFORM_CFG = {"macos": 'target_os = "macos"', "windows": "windows"}
CRATES_OK = re.compile(r"^[A-Za-z0-9_-]+(,[A-Za-z0-9_-]+)*$")
CONTROL = "PcClippyControl"
KNOWN_IN_TREE = ".github/platform-checks/clippy-known-{}.txt"
# The key of a compile error with no lint code (rustc gives a syntax error none): no list line
# holds it, since its target was never linted.
UNCODED_ERROR = "error"
# Seconds: one crate's bound, and the bound of the whole step (lint and control).
CRATE_BOUND = 2700
STEP_BOUND = 3600
CLIPPY_ARGS = ["--no-deps", "--keep-going", "--message-format=json", "--", "--cap-lints", "warn"]


def norm(path):
    """A path as the list writes it: `/` between its parts (Windows' rustc writes `\\`)."""
    return str(path).replace("\\", "/")


def read_lines(path):
    if path is None:
        return None
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read().splitlines()
    except OSError:
        return None


def in_artifact(d, name):
    """D/NAME when NAME names a regular file inside D (links resolved), else None, which reads as
    missing. The record names its logs: a path out of the artifact is not the run's, and a named
    pipe or a device would block the report or never end."""
    if not isinstance(name, str):
        return None
    path = os.path.join(d, name)
    try:
        root = os.path.realpath(d)
        if os.path.commonpath([os.path.realpath(path), root]) != root or not stat.S_ISREG(os.stat(path).st_mode):
            return None
    except (OSError, ValueError):
        return None
    return path


# ---------------------------------------------------------------- reading a clippy log
# The reading of sami-checks' clippy row (sc.py cargo_messages, clippy_diagnostics, clippy_dropped,
# clippy_units, clippy_not_linted), with each path read as norm() writes it. This branch's tool has
# no sc.py to share, so the rules are written out again here.


def cargo_messages(path):
    """([message], [number of a line that is not read]); None when there is no log. A line is read
    as a cargo message only when it is one whole: a JSON object that starts with its `"reason"` and
    parses to the end of the line. Any other line that holds a `{` or a `}` is a line not read, and
    named, never skipped: a record cut at its end keeps its first byte, `{`, and one that lost its
    start keeps its last, `}`, whatever text stands in front of it. So a record cut short (even to
    `{"reason`), one behind other text (a status line written into it, even cut there to `{"rea`)
    and one that lost its first bytes (`ason":"compiler-message",...}`) each read UNKNOWN. cargo's
    own text lines hold no brace (none of the 3,702 in the real Windows and Linux logs does)."""
    lines = read_lines(path)
    if lines is None:
        return None
    out, unread = [], []
    for n, line in enumerate(lines, 1):
        m = None
        if line.startswith('{"reason":'):
            try:
                m = json.loads(line)
            except ValueError:
                m = None
        if isinstance(m, dict) and isinstance(m.get("reason"), str):
            out.append(m)
        elif "{" in line or "}" in line:
            unread.append(n)
    return out, unread


def diagnostics(path):
    """({(file, code, message): {(line, column)}}, [unread line]) of a clippy log: each compiler
    message with a primary span and a code (its lint or error code, or UNCODED_ERROR for an error
    with none). The same finding in two targets of a crate is one, by its place. None: no log."""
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
            out.setdefault((norm(span["file_name"]), code, m.get("message", "")), set()).add((span["line_start"], span["column_start"]))
    return out, unread


def dropped(path, manifest, crate_dir, own):
    """The crate's warnings and errors that give no finding OWN holds, each `place: code: message`:
    no code, no primary span, or a place outside CRATE_DIR. A message is the crate's when cargo names
    MANIFEST as its manifest_path (or, naming none, when a span is under CRATE_DIR)."""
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
        elif not any(norm(s.get("file_name", "")).startswith(pre) for s in spans):
            continue
        if m.get("level") not in ("warning", "error"):
            continue
        given = (m.get("code") or {}).get("code")
        if not given and not spans:
            continue
        code = given or (UNCODED_ERROR if m.get("level") == "error" else None)
        text = m.get("message", "")
        if any((s.get("line_start"), s.get("column_start")) in own.get((norm(s.get("file_name", "")), code, text), ()) for s in spans):
            continue
        at = next((s for s in spans if s.get("is_primary")), spans[0] if spans else {})
        place = f"{norm(at['file_name'])}:{at.get('line_start')}" if at.get("file_name") else "no span"
        out.append(f"{place}: {code or 'no code'}: {text[:120]}")
    return out


LIB_KINDS = ("lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro")


def target_name(kinds, name):
    """A cargo target in cargo's own words: `lib`, `build script`, or `<kind> "<name>"`."""
    if any(k in LIB_KINDS for k in kinds):
        return "lib"
    if "custom-build" in kinds:
        return "build script"
    return f'{kinds[0] if kinds else "?"} "{name}"'


def unit_name(kinds, name, test):
    """A unit in the words of cargo's `could not compile `crate` (<unit>)` line."""
    target = target_name(kinds, name)
    return target + " test" if test and not target.startswith(("test ", "bench ")) else target


def unit_target(unit):
    return unit[:-len(" test")] if unit.endswith(" test") and not unit.startswith(("test ", "bench ")) else unit


def units(metadata, crate):
    """(manifest path, [unit]) that `cargo clippy -p CRATE --all-targets` builds: the build script;
    the lib, each bin and each example as itself, and as a test when cargo tests it; each test
    target cargo tests; each bench. None when the metadata is unreadable or names no unit."""
    try:
        with open(metadata, encoding="utf-8") as f:
            pkg = next((p for p in json.load(f)["packages"] if p["name"] == crate), None)
        if pkg is None:
            return None
        out = []
        for t in pkg["targets"]:
            target = target_name(t["kind"], t["name"])
            if target == "build script" or target.startswith("bench "):
                out.append(target)
            elif target.startswith("test "):
                if t.get("test", True):
                    out.append(target)
            else:
                out.append(target)
                if t.get("test", target == "lib" or target.startswith("bin ")):
                    out.append(unit_name(t["kind"], t["name"], True))
        return (pkg["manifest_path"], out) if out else None
    except (OSError, ValueError, KeyError, IndexError, TypeError):
        return None


def not_linted(log, crate, metadata):
    """([[unit, why]], number linted) for the units of CRATE its log shows clippy did not lint
    (sc.py clippy_not_linted's rule); None when the metadata names no unit of the crate."""
    got = units(metadata, crate)
    if got is None:
        return None
    manifest, want = got
    built, failed, others, lint_errors, errors = set(), [], [], set(), {}
    for ev in (cargo_messages(log) or ([], []))[0]:
        if ev.get("manifest_path") != manifest or not isinstance(ev.get("target"), dict):
            continue
        kinds, name = ev["target"].get("kind") or [], ev["target"].get("name", "")
        if ev.get("reason") == "compiler-artifact":
            built.add(unit_name(kinds, name, (ev.get("profile") or {}).get("test")))
        elif ev.get("reason") == "compiler-message" and (ev.get("message") or {}).get("level") == "error":
            code = ((ev["message"].get("code") or {}).get("code")) or ""
            if re.fullmatch(r"E\d{4}|", code):
                errors.setdefault(target_name(kinds, name), ev["message"].get("message", ""))
            else:
                lint_errors.add(target_name(kinds, name))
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
    for u in dict.fromkeys(want + failed):
        target = unit_target(u)
        if u in built or (u in failed and target in lint_errors and target not in errors):
            continue
        if u in failed:
            why = f"error: {errors[target][:300]}" if target in errors else "no error message"
            out.append([u, f"it did not compile ({why}), so rustc did not run all its lints"])
        else:
            out.append([u, skipped])
    return out, len(dict.fromkeys(want + failed)) - len(out)


# ---------------------------------------------------------------- the known list


def read_known(path):
    """({(crate, file, code, message): count}, None), or (None, why) when the list is missing, a
    line does not parse, or two lines name the same finding (both named; neither count is taken):
    the platform then reads UNKNOWN, the list named."""
    lines = read_lines(path)
    if lines is None:
        return None, "no list"
    known, first = {}, {}
    for n, line in enumerate(lines, 1):
        if not line.strip() or line.startswith("#"):
            continue
        parts = line.split("\t", 4)
        if len(parts) != 5 or not parts[3].isdigit():
            return None, f"line {n} is not crate<TAB>file<TAB>code<TAB>count<TAB>message"
        crate, f, code, count, msg = parts
        if (crate, f, code, msg) in first:
            return None, f"lines {first[(crate, f, code, msg)]} and {n} name the same finding ({crate} {f} {code}: {msg[:120]})"
        first[(crate, f, code, msg)] = n
        known[(crate, f, code, msg)] = int(count)
    return known, None


# ---------------------------------------------------------------- the verdict


def judge_crate(crate, c, d, known, metadata):
    """One crate's result: {crate, verdict, exit, seconds, failures, known, stale, not_linted, note}.
    C is the crate's entry in record.json (None: the step did not lint it); D holds its logs."""
    base = {(f, code, msg): n for (k, f, code, msg), n in known.items() if k == crate and code != UNCODED_ERROR}
    unlinted = []

    def r(verdict, failures=(), note="", stale=(), within=0):
        return {"crate": crate, "verdict": verdict, "exit": str(c.get("exit", "-")) if c else "-",
                "seconds": c.get("seconds", 0) if c else 0, "failures": list(failures), "known": within,
                "stale": list(stale), "not_linted": list(unlinted), "note": note}

    if c is None:
        return r("UNKNOWN", note="not linted: the clippy step did not reach it (its time bound, or the step stopped)")
    if c.get("dir", "-") == "-":
        return r("UNKNOWN", note=f"the tree has no package {crate}")
    log = in_artifact(d, c.get("log"))
    got = diagnostics(log)
    if got is None:
        return r("UNKNOWN", note="no log")
    diags, unread = got
    pre = c["dir"].rstrip("/") + "/"
    own = {k: v for k, v in diags.items() if k[0].startswith(pre)}
    seen = not_linted(log, crate, metadata)
    if seen is None:
        return r("UNKNOWN", note=f"the cargo metadata names no units of {crate}, so what clippy linted is not known")
    unlinted[:] = seen[0]
    gap = f"{len(unlinted)} of {len(unlinted) + seen[1]} unit(s) of {crate} were not linted, each named UNKNOWN" if unlinted else ""
    code = c.get("exit")
    if code not in (0, 101):
        why = f"the time bound ({c.get('bound', '?')} s) ended it" if code == "timeout" else "clippy did not finish"
        return r("UNKNOWN", note=f"exit {code}: {why}")
    if code == 101 and not own and not unread:
        first = next((l for l in read_lines(log) or () if l.startswith("error")), "no error line")
        return r("UNKNOWN", note=f"exit 101 and no finding under {pre}, so it was not linted: {first[:300]}")
    beyond, within = [], 0
    for (f, lint, msg), places in sorted(own.items()):
        b = base.get((f, lint, msg), 0)
        if len(places) > b:
            more = f" ({len(places)} here, {b} in the list)" if b else ""
            beyond += [f"{f}:{line}: {lint}: {msg}{more}" for line, _ in sorted(places)]
        else:
            within += len(places)
    stale = []
    for (f, lint, msg), b in sorted(base.items()):
        n = len(own.get((f, lint, msg), ()))
        if n < b:
            fix = "delete its line" if n == 0 else f"its line becomes `{crate}\t{f}\t{lint}\t{n}\t{msg}` (tab-separated)"
            stale.append(f"{f}: {lint}: {msg} ({n} here, {b} in the list): {fix}")
    if unlinted and stale:
        gap += f"; {len(stale)} list line(s) with fewer places here are not called stale, as a unit not linted may hold them"
        stale = []
    if unread:
        held = f"; {len(stale)} list line(s) with fewer places here are not called stale, as a line not read may hold them" if stale else ""
        return r("UNKNOWN", beyond, f"log line(s) {', '.join(map(str, unread[:12]))} are not whole cargo messages (cut short, "
                                    f"behind other text, or missing their start), so their findings are unread{held}", (), within)
    lost = dropped(log, units(metadata, crate)[0], c["dir"], own)
    if lost:
        return r("UNKNOWN", beyond, f"{len(lost)} compiler message(s) of {crate} give no finding the reader can place, "
                                    f"so a finding may be unread: {lost[0]}", stale, within)
    ctl = diagnostics(in_artifact(d, c["control_log"])) if c.get("control_log") else None
    caught = ctl is not None and any(f == c["lib"] and lint == "unused_imports" and CONTROL in msg for f, lint, msg in ctl[0])
    said = ("the control (an unused import only this platform's test build has) read as a finding" if caught else
            "the control left no log" if ctl is None else f"the control's unused import in {c['lib']} was not read as a finding")
    if beyond:
        return r("FAIL", beyond, f"{len(beyond)} finding(s) beyond the list; {within} within it; {said}" + (f"; {gap}" if gap else ""), stale, within)
    if unlinted:
        return r("UNKNOWN", note=f"{gap}; in the units it linted, {within} finding(s), each within the list; {said}", within=within)
    if not caught:
        return r("UNKNOWN", note=f"{said}, so a clean result proves nothing", stale=stale, within=within)
    if within:
        return r("KNOWN", note=f"{within} finding(s), each within the list; {said}", stale=stale, within=within)
    return r("PASS", note=said, stale=stale)


def list_lines(crate, c, d, known, metadata):
    """The list lines of one crate's findings in its log (the input to regenerate a list). A crate
    not linted whole keeps the list's lines unchanged, after a comment naming why; a compile error
    with no code and a log line that did not parse are named in comments, never taken in."""
    log = in_artifact(d, c.get("log")) if c else None
    seen = not_linted(log, crate, metadata) if c and c.get("dir", "-") != "-" and log else None
    if c is None or seen is None or seen[0] or c.get("exit") not in (0, 101):
        why = ("it was not linted" if c is None or seen is None else
               f"exit {c.get('exit')}" if c.get("exit") not in (0, 101) else
               f"{len(seen[0])} unit(s) were not linted: " + ", ".join(u for u, _ in seen[0][:12]))
        out = [f"# {crate}: not linted whole ({why}), so its lines are the list's, unchanged"]
        return out + [f"{k}\t{f}\t{code}\t{n}\t{msg}" for (k, f, code, msg), n in sorted(known.items()) if k == crate]
    diags, unread = diagnostics(log) or ({}, ["(no log)"])
    out = []
    for (f, code, msg), locs in sorted(diags.items()):
        if not f.startswith(c["dir"].rstrip("/") + "/"):
            continue
        if code == UNCODED_ERROR:
            out.append(f"# {crate}: a compile error, not a list line: {f}:{min(locs)[0]}: {msg}")
        else:
            out.append(f"{crate}\t{f}\t{code}\t{len(locs)}\t{msg}")
    if unread:
        out.append(f"# {crate}: log lines not read (not whole cargo messages), so their findings are missing here: {', '.join(map(str, unread[:12]))}")
    return out


RANK = {"FAIL": 0, "UNKNOWN": 1, "KNOWN": 2, "PASS": 3}


def unlinted_features(metadata, crate):
    """The features of CRATE that cargo does not turn on by default, sorted: `cargo clippy` lints
    the default features alone, on every platform and in sami-checks' clippy row, so code under
    them is linted nowhere. None when the metadata cannot be read or names no such package."""
    try:
        with open(metadata, encoding="utf-8") as f:
            pkg = next((p for p in json.load(f)["packages"] if p["name"] == crate), None)
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if pkg is None:
        return None
    feats = pkg.get("features") or {}
    on, todo = set(), list(feats.get("default", ()))
    while todo:
        x = todo.pop()
        if x in feats and x not in on:
            on.add(x)
            todo += feats[x]
    return sorted(set(feats) - on - {"default"})


def judge(platform, d, crates, head, attempt=None):
    """One platform's result: {platform, verdict, note, crates: [crate result], lines: [list line]}.
    D is the folder lint wrote (OUT); CRATES the clippy input's; HEAD the commit the run tests;
    ATTEMPT, when given, the run attempt whose record alone counts (the newest of the head build)."""
    def whole(note):
        return {"platform": platform, "verdict": "UNKNOWN", "note": note, "lines": [],
                "crates": [dict(judge_crate(c, None, d, {}, ""), note=note) for c in crates]}

    try:
        path = in_artifact(d, "record.json")
        if path is None:
            raise OSError("no record.json, or not a regular file in the artifact")
        with open(path, encoding="utf-8") as f:
            rec = json.load(f)
    except (OSError, ValueError):
        return whole("no clippy record" + (f" from attempt {attempt}" if attempt is not None else "")
                     + ": the head build job did not run its clippy step, or the scan refused its logs")
    if rec.get("sha") != head:
        return whole(f"the clippy record is of {rec.get('sha') or '(no commit)'}, not the head {head}")
    if rec.get("platform") != platform:
        return whole(f"the clippy record is of the platform {rec.get('platform')}, not {platform}")
    if attempt is not None and str(rec.get("attempt")) != str(attempt):
        return whole(f"the clippy record is of attempt {rec.get('attempt') or '(none named)'}, not attempt {attempt}, "
                     "the newest of the head build, so it is not the newest result")
    listed = KNOWN_IN_TREE.format(platform)
    known, why = read_known(in_artifact(d, "known.txt")) if rec.get("known") == "present" else (None, "no list")
    if known is None:
        # Nothing is judged, but the crates were linted: each crate's row keeps its exit and seconds,
        # and the lines are the run's findings against an empty list, the input for a first list (or
        # a new one in place of a list that does not parse).
        g = whole(f"{listed} in the tree: {why}, so no finding can be judged against it")
        if rec.get("metadata_exit") == 0:
            metadata = in_artifact(d, "metadata.json")
            entries = rec.get("crates") if isinstance(rec.get("crates"), dict) else {}
            for x in g["crates"]:
                c = entries.get(x["crate"])
                if isinstance(c, dict):
                    # Only the plain values lint() writes: anything else would reach clippy.json.
                    ex, sec = c.get("exit", "-"), c.get("seconds", 0)
                    x["exit"] = str(ex) if isinstance(ex, (int, str)) and not isinstance(ex, bool) else "-"
                    x["seconds"] = sec if isinstance(sec, int) and not isinstance(sec, bool) else 0
            for c in crates:
                e = entries.get(c)
                if e is not None and not (isinstance(e, dict) and isinstance(e.get("log"), str) and isinstance(e.get("dir", "-"), str)):
                    g["lines"].append(f"# {c}: the clippy record names no log or directory for it, so its findings are not read")
                    continue
                # The lines are an aid only (every crate reads UNKNOWN here), so a record or metadata
                # the reader cannot take costs the crate its lines, never the report its files.
                try:
                    rows = list_lines(c, e, d, {}, metadata)
                    "".join(rows).encode("utf-8")  # a lone surrogate from a JSON escape fails the write below
                    g["lines"] += rows
                except Exception as x:  # noqa: BLE001
                    g["lines"].append(f"# {c}: its findings could not be read as list lines: {x!r}"[:400].encode("utf-8", "replace").decode("utf-8"))
            g["note"] += f"; pc-report/clippy-lines-{platform}.txt gives the run's findings as list lines, against an empty list"
        return g
    if rec.get("metadata_exit") != 0:
        return whole(f"cargo metadata failed (exit {rec.get('metadata_exit')}), so no crate was linted")
    metadata = in_artifact(d, "metadata.json")
    results = [judge_crate(c, rec.get("crates", {}).get(c), d, known, metadata) for c in crates]
    for x in results:
        x["features_not_linted"] = unlinted_features(metadata, x["crate"]) or []
    lines = []
    for c in crates:
        lines += list_lines(c, rec.get("crates", {}).get(c), d, known, metadata)
    verdict = min((x["verdict"] for x in results), key=RANK.get) if results else "UNKNOWN"
    return {"platform": platform, "verdict": verdict, "note": "" if results else "the clippy input names no crate",
            "crates": results, "lines": lines, "rustc": rec.get("rustc", "?"), "clippy": rec.get("clippy", "?")}


def report(builds_dir, out_dir, env, head_dirs=None):
    """The summary's clippy section (markdown lines) and whether it passed; writes
    OUT_DIR/clippy.json and OUT_DIR/clippy-lines-<platform>.txt. A platform the run asks for whose
    result is not PASS or KNOWN fails the run.

    Only the newest attempt of each head build counts. HEAD_DIRS, {platform: (folder, attempt,
    note)}, is the build folder (pc-build-<platform>-head-a<N>) of the attempt the caller found the
    build job last ran in, and a note when it could not tell (the platform then reads no better
    than UNKNOWN). Without it the folder is pc-build-<platform>-head, whose name holds no attempt:
    its record must then be of this report's own attempt (GITHUB_RUN_ATTEMPT), since a record of
    an older one may be the newest or may be one a newer attempt left no record beside.

    clippy.json names the run and the attempt of this report (GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT):
    a re-run whose report job did not run again keeps the older attempt's file, and its reader
    (sami-checks, sc.py platform_clippy_results) takes the file of its own attempt alone."""
    crates = [c for c in env.get("PC_CLIPPY", "").split(",") if c]
    platforms = [p for p in env.get("PC_PLATFORMS", "").split(",") if p in PLATFORM_CFG]
    head = env.get("PC_HEAD", "")
    got = []
    for p in platforms:
        if head_dirs is None:
            folder, attempt, why = os.path.join(str(builds_dir), f"pc-build-{p}-head"), env.get("GITHUB_RUN_ATTEMPT") or "1", ""
        else:
            folder, attempt, why = head_dirs[p]
        g = dict(judge(p, os.path.join(str(folder), "clippy"), crates, head, attempt), artifact=os.path.basename(str(folder)))
        if why:
            g["note"] = "; ".join(x for x in (why, g["note"]) if x)
            g["verdict"] = min((g["verdict"], "UNKNOWN"), key=RANK.get)
        got.append(g)
    md = ["## Clippy on the macOS and Windows head trees", "",
          f"crates `{','.join(crates)}`, each linted with `cargo clippy --all-targets` on the head tree before its build and "
          "judged against the platform's list in the tree (`.github/platform-checks/clippy-known-<platform>.txt`): a finding "
          "beyond it fails, one within it is KNOWN, and a listed finding with fewer places here is stale (named, never a "
          "failure). The list lines of every finding are in pc-report/clippy-lines-<platform>.txt.", "",
          "| platform | crate | verdict | beyond the list | within it | stale lines | units not linted | seconds |",
          "|---|---|---|---|---|---|---|---|"]
    ok = bool(got)
    if not got:
        md.append("| - | - | UNKNOWN (the run asks for no macOS or Windows platform) | | | | | |")
    for g in got:
        ok = ok and g["verdict"] in ("PASS", "KNOWN")
        for x in g["crates"]:
            md.append(f"| {g['platform']} | {x['crate']} | {x['verdict']} | {len(x['failures'])} | {x['known']} | "
                      f"{len(x['stale'])} | {len(x['not_linted'])} | {x['seconds']} |")
    md.append("")
    for g in got:
        md.append(f"- {g['platform']}: **{g['verdict']}**" + (f" ({g['note']})" if g["note"] else "")
                  + (f"; {g.get('rustc')}, {g.get('clippy')}" if g.get("rustc") else "") + f"; read from {g['artifact']}")
        for x in g["crates"]:
            if x["verdict"] != "PASS" or x["stale"]:
                md.append(f"  - {x['crate']}: {x['verdict']}: {x['note']}")
            for f in x["failures"][:60]:
                md.append(f"    - FAILED `{f}`")
            if len(x["failures"]) > 60:
                md.append(f"    - {len(x['failures']) - 60} more in clippy.json")
            for u, why in x["not_linted"][:20]:
                md.append(f"    - NOT LINTED `{u}`: {why}")
            for s in x["stale"][:40]:
                md.append(f"    - STALE `{s}`")
            for f in x.get("features_not_linted", []):
                md.append(f"  - {x['crate']}: feature `{f}` is linted on no platform (clippy lints the default features)")
    md.append("")
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(str(out_dir), "clippy.json"), "w", encoding="utf-8") as f:
        json.dump({"head": head, "run_id": env.get("GITHUB_RUN_ID", ""), "attempt": env.get("GITHUB_RUN_ATTEMPT", ""), "crates": crates,
                   "platforms": {g["platform"]: {k: v for k, v in g.items() if k != "lines"} for g in got}}, f, indent=1)
    for g in got:
        with open(os.path.join(str(out_dir), f"clippy-lines-{g['platform']}.txt"), "w", encoding="utf-8") as f:
            f.write("".join(l + "\n" for l in g["lines"]))
    return md, ok


# ---------------------------------------------------------------- the inputs


def plan(env):
    """None when PC_CLIPPY is empty or a list of packages the run can lint, else the reason."""
    want = env.get("PC_CLIPPY", "")
    if want == "":
        return None
    if not CRATES_OK.match(want):
        return f"clippy {want!r}: want packages, comma-separated, no spaces"
    if not any(p in PLATFORM_CFG for p in env.get("PC_PLATFORMS", "").split(",")):
        return f"clippy runs on the macOS and Windows head trees, and platforms {env.get('PC_PLATFORMS', '')!r} names neither"
    return None


# ---------------------------------------------------------------- the step


def run_bounded(args, cwd, log, bound):
    """(exit code or "timeout" or "not started: why", seconds) of ARGS, its stdout and stderr in
    LOG; the whole process tree is killed at BOUND seconds."""
    start = time.time()
    with open(log, "wb") as f:
        kw = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
        try:
            p = subprocess.Popen(args, cwd=cwd, stdout=f, stderr=subprocess.STDOUT, **kw)
        except OSError as e:
            return f"not started: {e}", 0
        try:
            rc = p.wait(timeout=max(bound, 1))
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except OSError:
                    p.kill()
            p.wait()
            rc = "timeout"
    return rc, round(time.time() - start)


def say(cmd, cwd):
    try:
        return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=600).stdout.strip() or "?"
    except (OSError, subprocess.SubprocessError):
        return "?"


def lint(platform, tree, out):
    crates = [c for c in os.environ.get("PC_CLIPPY", "").split(",") if c]
    os.makedirs(out, exist_ok=True)
    rec = {"platform": platform, "sha": say(["git", "rev-parse", "HEAD"], tree), "rustc": say(["rustc", "-V"], tree),
           "clippy": say(["cargo", "clippy", "-V"], tree), "target_dir": os.environ.get("CARGO_TARGET_DIR", ""),
           "attempt": os.environ.get("GITHUB_RUN_ATTEMPT", ""), "run_id": os.environ.get("GITHUB_RUN_ID", ""), "crates": {}}

    def save():
        with open(os.path.join(out, "record.json"), "w", encoding="utf-8") as f:
            json.dump(rec, f, indent=1)

    listed = os.path.join(tree, KNOWN_IN_TREE.format(platform))
    rec["known"] = "present" if os.path.isfile(listed) else "absent"
    if rec["known"] == "present":
        shutil.copyfile(listed, os.path.join(out, "known.txt"))
    meta = os.path.join(out, "metadata.json")
    with open(meta, "wb") as f:
        try:
            rec["metadata_exit"] = subprocess.run(["cargo", "metadata", "--no-deps", "--format-version", "1"], cwd=tree,
                                                  stdout=f, stderr=subprocess.DEVNULL, timeout=600).returncode
        except (OSError, subprocess.SubprocessError) as e:
            rec["metadata_exit"] = f"not run: {e}"
    if rec["metadata_exit"] != 0:
        save()
        print(f"CLIPPY cargo metadata: {rec['metadata_exit']}")
        return 0
    with open(meta, encoding="utf-8") as f:
        m = json.load(f)
    root = m["workspace_root"]
    pkgs = {p["name"]: p for p in m["packages"]}
    for c in crates:
        p = pkgs.get(c)
        lib = next((t["src_path"] for t in p["targets"] if any(k in LIB_KINDS for k in t["kind"])), None) if p else None
        rec["crates"][c] = {"dir": norm(os.path.relpath(os.path.dirname(p["manifest_path"]), root)) if p else "-",
                            "lib": norm(os.path.relpath(lib, root)) if lib else "-", "log": f"clippy-{c}.log"}
    save()
    deadline = time.time() + STEP_BOUND
    for c in crates:
        e = rec["crates"][c]
        if e["dir"] == "-":
            continue
        for dirpath, _, names in os.walk(os.path.join(tree, e["dir"])):
            for n in names:
                if n.endswith(".rs"):
                    os.utime(os.path.join(dirpath, n), None)
        bound = min(CRATE_BOUND, int(deadline - time.time()))
        if bound <= 0:
            e.update(exit="timeout", seconds=0, bound=0)
            continue
        e["exit"], e["seconds"] = run_bounded(["cargo", "clippy", "-p", c, "--all-targets"] + CLIPPY_ARGS, tree,
                                              os.path.join(out, e["log"]), bound)
        e["bound"] = bound
        save()
        print(f"CLIPPY {platform} {c}: exit {e['exit']} in {e['seconds']} s")
    # The control: an import only this platform's test build has, appended to each library root.
    text = f"\n#[cfg(all(test, {PLATFORM_CFG[platform]}))]\nuse std::collections::BTreeMap as {CONTROL};\n".encode()
    kept = {}
    try:
        for c in crates:
            e = rec["crates"][c]
            if e["lib"] == "-" or e["lib"] in kept:
                continue
            path = os.path.join(tree, e["lib"])
            with open(path, "rb") as f:
                kept[e["lib"]] = f.read()
            with open(path, "wb") as f:
                f.write(kept[e["lib"]] + text)
        for c in crates:
            e = rec["crates"][c]
            if e["lib"] == "-":
                continue
            e["control_log"] = f"clippy-{c}.control.log"
            bound = min(CRATE_BOUND, int(deadline - time.time()))
            e["control_exit"], e["control_seconds"] = run_bounded(
                ["cargo", "clippy", "-p", c, "--lib", "--profile", "test"] + CLIPPY_ARGS, tree, os.path.join(out, e["control_log"]), bound)
            print(f"CLIPPY {platform} {c} control: exit {e['control_exit']} in {e['control_seconds']} s")
    finally:
        bad = []
        for lib, data in kept.items():
            path = os.path.join(tree, lib)
            try:
                with open(path, "wb") as f:
                    f.write(data)
                with open(path, "rb") as f:
                    if f.read() != data:
                        bad.append(lib)
            except OSError:
                bad.append(lib)
        rec["restored"] = not bad
        save()
    if bad:
        print(f"::error::clippy could not restore the library root(s) {', '.join(bad)}: the tree holds the control", file=sys.stderr)
        return 1
    return 0


# ---------------------------------------------------------------- selftest


def selftest():
    misses = []

    def check(what, got, want):
        if got != want:
            misses.append(f"{what}: got {got!r}, want {want!r}")

    d = tempfile.mkdtemp(prefix="pc-clippy-")
    try:
        def write(name, text):
            p = os.path.join(d, name)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w", encoding="utf-8") as f:
                f.write(text)
            return p

        manifest = "C:\\t\\crates\\pi-shell\\Cargo.toml"

        def tgt(kind, name, test):
            return {"kind": [kind], "name": name, "src_path": f"C:\\t\\crates\\pi-shell\\{name}.rs", "test": test}

        # Features: `utils` is on by default (and with it `util.cat`); `alloc-stats` and
        # `no-safepoint-check` are not, so no platform lints their code.
        write("metadata.json", json.dumps({"workspace_root": "C:\\t", "packages": [{
            "name": "pi-shell", "manifest_path": manifest, "features": {
                "default": ["utils"], "utils": ["util.cat", "dep:x"], "util.cat": [], "alloc-stats": [], "no-safepoint-check": []},
            "targets": [
                tgt("lib", "pi_shell", True), tgt("bin", "obash", True), tgt("test", "ta", True),
                tgt("bench", "bb", False), tgt("example", "ex", False), tgt("custom-build", "build-script-build", False)]}]}))

        def art(kind, name, test, man=manifest):
            return json.dumps({"reason": "compiler-artifact", "manifest_path": man, "target": {"kind": [kind], "name": name},
                               "profile": {"test": test}, "fresh": False}) + "\n"

        whole = "".join(art(k, n, t) for k, n, t in (
            ("custom-build", "build-script-build", False), ("lib", "pi_shell", False), ("lib", "pi_shell", True),
            ("bin", "obash", False), ("bin", "obash", True), ("test", "ta", True), ("bench", "bb", True), ("example", "ex", False)))

        def msg(f, line, code, text, level="warning", kind="lib", name="pi_shell", man=manifest):
            return json.dumps({"reason": "compiler-message", "manifest_path": man, "target": {"kind": [kind], "name": name},
                               "message": {"message": text, "level": level, "code": {"code": code} if code else None,
                                           "spans": [{"file_name": f, "line_start": line, "column_start": 5, "is_primary": True}]}}) + "\n"

        win = "crates\\pi-shell\\src\\sys\\spawn\\windows\\mod.rs"
        cast = msg(win, 40, "function_casts_as_integer", "direct cast of function item into an integer")
        hashes = msg("crates\\pi-shell\\src\\a.rs", 3, "clippy::needless_raw_string_hashes", "unnecessary hashes around raw string literal")
        ctl = msg("crates\\pi-shell\\src\\lib.rs", 90, "unused_imports", f"unused import: `std::collections::BTreeMap as {CONTROL}`")
        write("known-0.txt", "# none\n")
        listed = ("# a comment\n"
                  "pi-shell\tcrates/pi-shell/src/sys/spawn/windows/mod.rs\tfunction_casts_as_integer\t1\tdirect cast of function item into an integer\n"
                  "pi-shell\tcrates/pi-shell/src/c.rs\tclippy::doc_markdown\t2\titem in documentation is missing backticks\n")
        write("known-1.txt", listed)
        meta = os.path.join(d, "metadata.json")
        entry = {"dir": "crates/pi-shell", "lib": "crates/pi-shell/src/lib.rs", "log": "c.log", "control_log": "ctl.log", "exit": 0, "seconds": 9}
        write("ctl.log", ctl)
        write("noctl.log", "    Checking pi-shell\n")

        def jc(text, known_file="known-1.txt", exit_code=0, ctl_log="ctl.log", arts=whole):
            write("c.log", arts + text)
            known, _ = read_known(os.path.join(d, known_file))
            return judge_crate("pi-shell", dict(entry, exit=exit_code, control_log=ctl_log), d, known, meta)

        r = jc(cast)
        check("a listed finding in Windows-only code, its path in Windows' form: KNOWN, the stale line named",
              (r["verdict"], r["known"], r["failures"], r["stale"]),
              ("KNOWN", 1, [], ["crates/pi-shell/src/c.rs: clippy::doc_markdown: item in documentation is missing backticks "
                                "(0 here, 2 in the list): delete its line"]))
        r = jc(cast, known_file="known-0.txt")
        check("the same finding with the list empty: FAIL, the place named (the list-ignored mutant's reading)",
              (r["verdict"], r["failures"]), ("FAIL", ["crates/pi-shell/src/sys/spawn/windows/mod.rs:40: function_casts_as_integer: "
                                                      "direct cast of function item into an integer"]))
        r = jc(cast + msg(win, 77, "function_casts_as_integer", "direct cast of function item into an integer"))
        check("a listed key with more places than its count: FAIL, each place named",
              (r["verdict"], len(r["failures"]), r["failures"][0].endswith("(2 here, 1 in the list)")), ("FAIL", 2, True))
        r = jc(cast + hashes)
        check("a finding the list lacks beside a listed one: FAIL", (r["verdict"], r["known"], len(r["failures"])), ("FAIL", 1, 1))
        r = jc("", known_file="known-0.txt")
        check("no finding, the control caught: PASS", (r["verdict"], r["not_linted"]), ("PASS", []))
        r = jc("", known_file="known-0.txt", ctl_log="noctl.log")
        check("no finding, the control not caught: UNKNOWN", (r["verdict"], "so a clean result proves nothing" in r["note"]), ("UNKNOWN", True))
        r = jc("", known_file="known-0.txt", ctl_log="absent.log")
        check("no control log: UNKNOWN", (r["verdict"], r["note"].startswith("the control left no log")), ("UNKNOWN", True))
        wrong = msg("crates\\pi-shell\\src\\lib.rs", 90, "unused_imports", "unused import: `std::collections::BTreeMap as Other`")
        write("wrong.log", wrong)
        check("a control read in another name is not the control", jc("", "known-0.txt", ctl_log="wrong.log")["verdict"], "UNKNOWN")
        r = jc(cast, exit_code="timeout")
        check("the time bound: UNKNOWN, named", (r["verdict"], "the time bound" in r["note"]), ("UNKNOWN", True))
        check("an exit other than 0 or 101: UNKNOWN", jc(cast, exit_code=1)["verdict"], "UNKNOWN")
        r = jc("error: no such command: `clippy`\n", known_file="known-0.txt", exit_code=101, arts="")
        check("no clippy (exit 101, no finding): UNKNOWN", (r["verdict"], "error: no such command" in r["note"]), ("UNKNOWN", True))
        check("a finding at exit 101 still fails", jc(cast, known_file="known-0.txt", exit_code=101)["verdict"], "FAIL")
        broken = msg("crates\\pi-shell\\tests\\ta.rs", 3, None, "expected expression, found `;`", level="error", kind="test", name="ta")
        write("known-err.txt", "pi-shell\tcrates/pi-shell/tests/ta.rs\terror\t1\texpected expression, found `;`\n")
        r = jc(broken + "error: could not compile `pi-shell` (test \"ta\") due to 1 previous error\n", known_file="known-err.txt", exit_code=101,
               arts=whole.replace(art("test", "ta", True), ""))
        check("a compile error with no code fails even when a list line names it, and its unit is named not linted",
              (r["verdict"], r["failures"], [u for u, _ in r["not_linted"]]),
              ("FAIL", ["crates/pi-shell/tests/ta.rs:3: error: expected expression, found `;`"], ['test "ta"']))
        r = jc("", known_file="known-0.txt", arts=whole.replace(art("bench", "bb", True), ""))
        check("a bench cargo neither built nor reported: UNKNOWN, named",
              (r["verdict"], r["not_linted"]), ("UNKNOWN", [['bench "bb"', "cargo neither built it nor said that it failed"]]))
        r = jc("", known_file="known-0.txt", arts=whole.replace(art("example", "ex", False), ""))
        check("an example cargo neither built nor reported: UNKNOWN, named", [u for u, _ in r["not_linted"]], ['example "ex"'])
        r = jc(cast, arts=whole.replace(art("test", "ta", True), "") + "error: could not compile `pi-vfs` (lib) due to 1 previous error\n")
        check("listed findings beside a unit not linted: UNKNOWN, no stale line",
              (r["verdict"], r["stale"], r["not_linted"]), ("UNKNOWN", [], [['test "ta"', "cargo did not build it: `pi-vfs` (lib) did not compile"]]))
        r = jc(cast, arts="error: could not compile `pi-vfs` (lib) due to 1 previous error\n")
        check("a dependency that did not compile: every unit named, no stale line",
              (r["verdict"], len(r["not_linted"]), r["stale"]), ("UNKNOWN", 8, []))
        r = jc(cast + cast[:50] + "\n")
        check("a cargo message line that does not parse: UNKNOWN", (r["verdict"], "are not whole cargo messages" in r["note"]), ("UNKNOWN", True))
        # A record cut short (a log line that ends inside its reason) is a line not read: a finding
        # beyond the list cut to 8 bytes reads UNKNOWN, never PASS; cut beside a listed finding,
        # UNKNOWN, never KNOWN, and the list line it may hold is not called stale.
        for cut in ('{"reason', "{", '  {"reason":"compiler-mess'):
            r = jc(cut + "\n", known_file="known-0.txt")
            check(f"a record cut to {cut!r} alone: UNKNOWN, its line named", (r["verdict"], r["note"].startswith("log line(s) 9 ")),
                  ("UNKNOWN", True))
        r = jc(cast + hashes[:8] + "\n")
        check("a record cut to 8 bytes beside a listed finding: UNKNOWN, no stale line", (r["verdict"], r["known"], r["stale"]),
              ("UNKNOWN", 1, []))
        # A cargo message behind other text on its line is not read: it is named, not skipped.
        r = jc(cast + "    Checking pi-shell v0.1.0 " + hashes)
        check("a cargo message behind a status line: UNKNOWN, its line named", (r["verdict"], r["note"].startswith("log line(s) 10 ")),
              ("UNKNOWN", True))
        # Any line that is not one whole cargo message and holds a brace is not read: a record behind
        # a status line and cut inside its reason (it keeps its `{`), and one that lost its start (it
        # keeps its `}`). The finding the list lacks, whole, fails (above): damaged, UNKNOWN, never
        # PASS or KNOWN.
        for bad in ('    Checking pi-shell v0.1.0 {"reason', '    Checking pi-shell v0.1.0 {"rea', "    Checking pi-shell v0.1.0 {",
                    hashes[10:-1], hashes[len(hashes) // 2:-1], hashes[hashes.rindex("{") + 1:-1], "}"):
            r = jc(cast + bad + "\n")
            check(f"a line not one whole record ({bad[:40]!r}) beside a listed finding: UNKNOWN, its line named, no stale line",
                  (r["verdict"], r["note"].startswith("log line(s) 10 "), r["stale"]), ("UNKNOWN", True, []))
            r = jc(bad + "\n", known_file="known-0.txt")
            check(f"the same line ({bad[:40]!r}) alone: UNKNOWN, never PASS", (r["verdict"], r["note"].startswith("log line(s) 9 ")),
                  ("UNKNOWN", True))
        # The control: cargo's own text lines (no brace) are not cargo messages, and are skipped.
        r = jc(cast + "   Compiling pi-shell v0.1.0 (C:\\t\\crates\\pi-shell)\nwarning: build failed, waiting for other jobs to finish...\n"
                      "  --> crates\\pi-shell\\src\\lib.rs:1:1 (not json) \"quoted\" [1, 2]\n")
        check("cargo's text lines beside a listed finding: KNOWN", r["verdict"], "KNOWN")
        r = jc(cast + "warning: a text line {with a brace}\n")
        check("a text line that holds a brace is not read, and named (a record's piece holds one)",
              (r["verdict"], r["note"].startswith("log line(s) 10 ")), ("UNKNOWN", True))
        r = jc(msg("C:\\t\\target\\debug\\build\\pi-shell-0\\out\\gen.rs", 7, "clippy::doc_markdown", "x"), known_file="known-0.txt")
        check("a message of the crate the reader cannot place (outside its directory): UNKNOWN",
              (r["verdict"], "give no finding the reader can place" in r["note"]), ("UNKNOWN", True))
        r = jc(msg("crates\\pi-vfs\\src\\x.rs", 7, "clippy::doc_markdown", "x", man="C:\\t\\crates\\pi-vfs\\Cargo.toml"), known_file="known-0.txt")
        check("another crate's finding, by its manifest, is not the crate's", r["verdict"], "PASS")
        check("no log", judge_crate("pi-shell", dict(entry, log="absent.log"), d, {}, meta)["verdict"], "UNKNOWN")
        check("a crate the step did not reach", judge_crate("pi-shell", None, d, {}, meta)["verdict"], "UNKNOWN")
        check("a crate the tree lacks", judge_crate("pi-x", dict(entry, dir="-"), d, {}, meta)["verdict"], "UNKNOWN")
        check("the units of --all-targets, in cargo's words", units(meta, "pi-shell"),
              (manifest, ["lib", "lib test", 'bin "obash"', 'bin "obash" test', 'test "ta"', 'bench "bb"', 'example "ex"', "build script"]))
        check("a malformed list line is named", read_known(write("bad.txt", "pi-shell\tx\tcode\tmany\tmsg\n")),
              (None, "line 1 is not crate<TAB>file<TAB>code<TAB>count<TAB>message"))
        check("a missing list", read_known(os.path.join(d, "absent.txt")), (None, "no list"))
        dup = ("pi-shell\tcrates/pi-shell/src/c.rs\tclippy::doc_markdown\t1\titem in documentation is missing backticks\n# between\n"
               "pi-shell\tcrates/pi-shell/src/c.rs\tclippy::doc_markdown\t5\titem in documentation is missing backticks\n")
        check("a list that names one finding twice is refused, both lines named", read_known(write("dup.txt", dup)),
              (None, "lines 1 and 3 name the same finding (pi-shell crates/pi-shell/src/c.rs clippy::doc_markdown: "
                     "item in documentation is missing backticks)"))
        check("the same file, code and message under another crate is another finding",
              read_known(write("two.txt", dup.replace("pi-shell\t", "pi-vfs\t", 1)))[1], None)
        write("c.log", whole + cast + hashes + broken)
        known, _ = read_known(os.path.join(d, "known-1.txt"))
        lines = list_lines("pi-shell", entry, d, known, meta)
        check("the list lines of a run", lines,
              ["pi-shell\tcrates/pi-shell/src/a.rs\tclippy::needless_raw_string_hashes\t1\tunnecessary hashes around raw string literal",
               "pi-shell\tcrates/pi-shell/src/sys/spawn/windows/mod.rs\tfunction_casts_as_integer\t1\tdirect cast of function item into an integer",
               "# pi-shell: a compile error, not a list line: crates/pi-shell/tests/ta.rs:3: expected expression, found `;`"])
        write("c.log", "error: could not compile `pi-vfs` (lib) due to 1 previous error\n")
        check("a crate not linted whole keeps the list's lines", list_lines("pi-shell", entry, d, known, meta)[1:],
              sorted(l for l in listed.splitlines() if l.startswith("pi-shell")))

        # A platform: the record, the list and the head commit.
        head = "a" * 40
        pdir = os.path.join(d, "builds", "pc-build-windows-head", "clippy")
        os.makedirs(pdir)
        for n in ("metadata.json", "ctl.log"):
            shutil.copyfile(os.path.join(d, n), os.path.join(pdir, n))
        with open(os.path.join(pdir, "clippy-pi-shell.log"), "w", encoding="utf-8") as f:
            f.write(whole + cast)
        shutil.copyfile(os.path.join(d, "known-1.txt"), os.path.join(pdir, "known.txt"))
        rec = {"platform": "windows", "sha": head, "known": "present", "metadata_exit": 0, "attempt": "1",
               "crates": {"pi-shell": dict(entry, log="clippy-pi-shell.log")}}

        def platform(r=rec, crates=("pi-shell",)):
            with open(os.path.join(pdir, "record.json"), "w", encoding="utf-8") as f:
                json.dump(r, f)
            return judge("windows", pdir, list(crates), head)

        g = platform()
        check("a platform whose crates are KNOWN reads KNOWN, and names the features no platform lints",
              (g["verdict"], g["crates"][0]["features_not_linted"]), ("KNOWN", ["alloc-stats", "no-safepoint-check"]))
        check("the features of a crate the metadata lacks are not known", unlinted_features(meta, "pi-x"), None)
        shutil.copyfile(os.path.join(d, "dup.txt"), os.path.join(pdir, "known.txt"))
        g = platform()
        check("a list in the tree that names one finding twice: UNKNOWN, both lines named",
              (g["verdict"], "lines 1 and 3 name the same finding" in g["note"]), ("UNKNOWN", True))
        shutil.copyfile(os.path.join(d, "known-1.txt"), os.path.join(pdir, "known.txt"))
        check("a crate of the input the record lacks: UNKNOWN", platform(crates=("pi-shell", "pi-vcs"))["verdict"], "UNKNOWN")
        check("a record of another commit", platform(dict(rec, sha="b" * 40))["verdict"], "UNKNOWN")
        g = platform(dict(rec, known="absent"))
        check("no list in the tree: UNKNOWN, the list named", (g["verdict"], g["note"].startswith(".github/platform-checks/clippy-known-windows.txt")),
              ("UNKNOWN", True))
        cast_line = "pi-shell\tcrates/pi-shell/src/sys/spawn/windows/mod.rs\tfunction_casts_as_integer\t1\tdirect cast of function item into an integer"
        check("no list in the tree: each finding still a list line (against an empty list), each crate's exit and seconds kept",
              (cast_line in g["lines"], g["lines"] == list_lines("pi-shell", rec["crates"]["pi-shell"], pdir, {}, os.path.join(pdir, "metadata.json")),
               [(x["verdict"], x["exit"], x["seconds"]) for x in g["crates"]], "clippy-lines-windows.txt gives" in g["note"]),
              (True, True, [("UNKNOWN", "0", 9)], True))
        g = platform(dict(rec, known="absent"), crates=("pi-shell", "pi-vcs"))
        check("no list, and a crate of the input the record lacks: a comment names it, no line for it",
              ([x["seconds"] for x in g["crates"]], g["lines"][-1:] == [l for l in g["lines"] if l.startswith("# pi-vcs: not linted whole (it was not linted)")]
               and bool(g["lines"])), ([9, 0], True))
        g = platform(dict(rec, known="absent", metadata_exit=101))
        check("no list and cargo metadata failed: UNKNOWN, no lines", (g["verdict"], g["lines"]), ("UNKNOWN", []))
        nolog = "# pi-shell: the clippy record names no log or directory for it, so its findings are not read"
        for what, bad, want in (("a crate entry with no log", {"pi-shell": {k: v for k, v in entry.items() if k != "log"}}, nolog),
                                ("a crate entry whose directory is not a string", {"pi-shell": dict(rec["crates"]["pi-shell"], dir=None)}, nolog),
                                ("crates that are not a map", None,
                                 "# pi-shell: not linted whole (it was not linted), so its lines are the list's, unchanged")):
            try:
                g = platform(dict(rec, known="absent", crates=bad))
                got = (g["verdict"], g["lines"][:1])
            except Exception as e:  # noqa: BLE001 (a control: any exception is the miss)
                got = ("raised", repr(e))
            check(f"no list and {what}: UNKNOWN, a comment and no line, nothing raised", got, ("UNKNOWN", [want]))
        # A whole cargo message whose spans are no list (the reader raises on it), and one whose
        # message is a lone surrogate (the lines file's UTF-8 write would raise on it). With no list
        # in the tree, either costs the crate its lines, not the report its files.
        log = os.path.join(pdir, "clippy-pi-shell.log")
        for what, bad in (("a log record the reader raises on",
                           '{"reason":"compiler-message","message":{"code":{"code":"x"},"level":"warning","spans":5}}\n'),
                          ("a finding whose message is no UTF-8", msg(win, 41, "clippy::x", "bad \ud800"))):
            with open(log, "w", encoding="utf-8") as f:
                f.write(whole + cast + bad)
            try:
                platform(dict(rec, known="absent"))
                md, ok = report(os.path.join(d, "builds"), os.path.join(d, "out-bad"),
                                {"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "windows", "PC_HEAD": head, "GITHUB_RUN_ATTEMPT": "1"})
                with open(os.path.join(d, "out-bad", "clippy-lines-windows.txt"), encoding="utf-8") as f:
                    rows = f.read().splitlines()
                got = ([l.split(":")[0] for l in rows], "could not be read as list lines" in "".join(rows))
            except Exception as e:  # noqa: BLE001 (a control: any exception is the miss)
                got = ("raised", repr(e))
            check(f"no list and {what}: the report writes its files, the crate's lines lost to a comment", got, (["# pi-shell"], True))
        with open(log, "w", encoding="utf-8") as f:
            f.write(whole + cast)
        deep = "[" * 992 + "0" + "]" * 992
        try:
            text = json.dumps(dict(rec, known="absent", crates={"pi-shell": dict(rec["crates"]["pi-shell"], seconds="DEEP", exit="DEEPX")}))
            with open(os.path.join(pdir, "record.json"), "w", encoding="utf-8") as f:
                f.write(text.replace('"DEEPX"', '{"x": ' + deep + "}").replace('"DEEP"', deep))
            md, ok = report(os.path.join(d, "builds"), os.path.join(d, "out-deep"),
                            {"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "windows", "PC_HEAD": head, "GITHUB_RUN_ATTEMPT": "1"})
            with open(os.path.join(d, "out-deep", "clippy.json"), encoding="utf-8") as f:
                row = json.load(f)["platforms"]["windows"]["crates"][0]
            with open(os.path.join(d, "out-deep", "clippy-lines-windows.txt"), encoding="utf-8") as f:
                got = (row["exit"], row["seconds"], f.read().startswith("# pi-shell: not linted whole (exit "))
        except Exception as e:  # noqa: BLE001 (a control: any exception is the miss)
            got = ("raised", repr(e)[:200])
        check("no list and an exit and seconds that are no plain values: '-' and 0, both files written (the crate not linted whole)",
              got, ("-", 0, True))
        # A log the record names out of the artifact or as a named pipe, and a metadata file linked
        # to a named pipe: each reads as missing (the crate not linted), never read, so nothing
        # blocks and both files are written. A bound of 5 s turns a blocked read into a miss; its
        # signal raises no Exception (TimeoutError is an OSError, which the readers take as "missing").
        class Blocked(BaseException):
            pass

        def bounded(fn):
            if not hasattr(signal, "SIGALRM"):
                return fn()

            def stop(*_):
                raise Blocked()
            old = signal.signal(signal.SIGALRM, stop)
            signal.alarm(5)
            try:
                return fn()
            except Blocked:
                return ("blocked for 5 s",)
            finally:
                signal.alarm(0)
                signal.signal(signal.SIGALRM, old)

        outside = os.path.join(d, "outside.log")
        shutil.copyfile(os.path.join(pdir, "clippy-pi-shell.log"), outside)
        cases = [("a log path out of the artifact (absolute)", outside, None),
                 ("a log path out of the artifact (relative)", os.path.join("..", "..", "..", "outside.log"), None)]
        if hasattr(os, "mkfifo"):
            os.mkfifo(os.path.join(pdir, "pipe.log"))
            os.mkfifo(os.path.join(d, "pipe.json"))
            cases += [("a log that is a named pipe", "pipe.log", None),
                      ("a metadata file linked to a named pipe", "clippy-pi-shell.log", os.path.join(d, "pipe.json"))]
        else:
            print("SELFTEST NOTE: no os.mkfifo here, so the named-pipe cases are not run")
        meta_path = os.path.join(pdir, "metadata.json")
        for what, log_name, meta_link in cases:
            if meta_link:
                os.replace(meta_path, meta_path + ".real")
                os.symlink(meta_link, meta_path)

            def run():
                shutil.rmtree(os.path.join(d, "out-path"), ignore_errors=True)
                platform(dict(rec, known="absent", crates={"pi-shell": dict(rec["crates"]["pi-shell"], log=log_name)}))
                report(os.path.join(d, "builds"), os.path.join(d, "out-path"),
                       {"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "windows", "PC_HEAD": head, "GITHUB_RUN_ATTEMPT": "1"})
                with open(os.path.join(d, "out-path", "clippy.json"), encoding="utf-8") as f:
                    verdict = json.load(f)["platforms"]["windows"]["verdict"]
                with open(os.path.join(d, "out-path", "clippy-lines-windows.txt"), encoding="utf-8") as f:
                    return verdict, f.read().splitlines()
            try:
                got = bounded(run)
            except Exception as e:  # noqa: BLE001 (a control: any exception is the miss)
                got = ("raised", repr(e)[:200])
            finally:
                if meta_link:
                    os.remove(meta_path)
                    os.replace(meta_path + ".real", meta_path)
            check(f"no list and {what}: read as missing, nothing blocks, both files written", got,
                  ("UNKNOWN", ["# pi-shell: not linted whole (it was not linted), so its lines are the list's, unchanged"]))
        if hasattr(os, "mkfifo"):
            try:
                g = bounded(lambda: platform(dict(rec, crates={"pi-shell": dict(rec["crates"]["pi-shell"], log="pipe.log")})))
                got = (g["verdict"], g["crates"][0]["note"])
            except Exception as e:  # noqa: BLE001 (a control: any exception is the miss)
                got = ("raised", repr(e)[:200])
            check("with the list, a log that is a named pipe: UNKNOWN, no log, nothing blocks", got, ("UNKNOWN", "no log"))
            os.remove(os.path.join(pdir, "pipe.log"))
        platform(dict(rec, known="absent"))
        md, ok = report(os.path.join(d, "builds"), os.path.join(d, "out-nolist"),
                        {"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "windows", "PC_HEAD": head, "GITHUB_RUN_ATTEMPT": "1"})
        with open(os.path.join(d, "out-nolist", "clippy-lines-windows.txt"), encoding="utf-8") as f:
            nolist_lines = f.read().splitlines()
        check("the report with no list: the run fails, its lines file holds the findings, and the table shows the seconds",
              (ok, cast_line in nolist_lines, any(l.startswith("| windows | pi-shell | UNKNOWN |") and l.endswith("| 9 |") for l in md)),
              (False, True, True))
        check("cargo metadata failed", platform(dict(rec, metadata_exit=101))["verdict"], "UNKNOWN")
        os.remove(os.path.join(pdir, "record.json"))
        check("no record", judge("windows", pdir, ["pi-shell"], head)["verdict"], "UNKNOWN")
        platform()
        env = {"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "windows,ubuntu", "PC_HEAD": head, "GITHUB_RUN_ID": "7", "GITHUB_RUN_ATTEMPT": "1"}
        md, ok = report(os.path.join(d, "builds"), os.path.join(d, "out"), env)
        with open(os.path.join(d, "out", "clippy.json"), encoding="utf-8") as f:
            back = json.load(f)
        check("the report: a KNOWN platform passes, and clippy.json gives its verdict, and the run and attempt that wrote it",
              (ok, back["head"], back["platforms"]["windows"]["verdict"], back.get("run_id"), back.get("attempt")), (True, head, "KNOWN", "7", "1"))
        check("the report names the stale line", any("STALE `crates/pi-shell/src/c.rs" in l for l in md), True)
        check("the report and clippy.json name each feature no platform lints",
              ([l for l in md if "is linted on no platform" in l], back["platforms"]["windows"]["crates"][0]["features_not_linted"]),
              (["  - pi-shell: feature `alloc-stats` is linted on no platform (clippy lints the default features)",
                "  - pi-shell: feature `no-safepoint-check` is linted on no platform (clippy lints the default features)"],
               ["alloc-stats", "no-safepoint-check"]))
        shutil.copyfile(os.path.join(d, "known-0.txt"), os.path.join(pdir, "known.txt"))
        md, ok = report(os.path.join(d, "builds"), os.path.join(d, "out"), env)
        check("the report: a finding beyond the list fails the run, named",
              (ok, any("FAILED `crates/pi-shell/src/sys/spawn/windows/mod.rs:40" in l for l in md)), (False, True))
        md, ok = report(os.path.join(d, "builds"), os.path.join(d, "out"), dict(env, PC_PLATFORMS="windows,macos"))
        check("the report: a platform with no record fails the run", ok, False)
        # Only the newest attempt of the head build counts. An artifact name with no attempt
        # (pc-build-<platform>-head): the record must be of this report's own attempt.
        builds, out = os.path.join(d, "builds"), os.path.join(d, "out")
        plain, a1, a2 = (os.path.join(builds, f"pc-build-windows-head{s}") for s in ("", "-a1", "-a2"))

        def put(folder, r):
            with open(os.path.join(folder, "clippy", "record.json"), "w", encoding="utf-8") as f:
                json.dump(r, f)

        shutil.copyfile(os.path.join(d, "known-1.txt"), os.path.join(pdir, "known.txt"))
        md, ok = report(builds, out, dict(env, GITHUB_RUN_ATTEMPT="2"))
        check("a re-run whose record is of an older attempt: UNKNOWN, both attempts named",
              (ok, any("the clippy record is of attempt 1, not attempt 2" in l for l in md)), (False, True))
        put(plain, dict(rec, attempt=""))
        md, ok = report(builds, out, env)
        check("a record that names no attempt: UNKNOWN", (ok, any("attempt (none named), not attempt 1" in l for l in md)), (False, True))
        put(plain, dict(rec, attempt="2"))
        md, ok = report(builds, out, dict(env, GITHUB_RUN_ATTEMPT="2"))
        check("a re-run in which the build ran again: its record is read", ok, True)
        # Artifact names that carry the attempt (pc-build-<platform>-head-a<N>): the caller names
        # the attempt the build job last ran in (pc.py: the run's job list).
        os.rename(plain, a1)
        put(a1, rec)
        os.makedirs(a2)
        md, ok = report(builds, out, env, {"windows": (a2, 2, "")})
        check("the build ran again in attempt 2 and left no clippy record: UNKNOWN, not attempt 1's KNOWN",
              (ok, any("no clippy record from attempt 2" in l for l in md), any("read from pc-build-windows-head-a2" in l for l in md)),
              (False, True, True))
        md, ok = report(builds, out, env, {"windows": (a1, 1, "")})
        check("the build last ran in attempt 1: attempt 1's record is read", (ok, any("read from pc-build-windows-head-a1" in l for l in md)),
              (True, True))
        shutil.rmtree(a2)
        shutil.copytree(a1, a2)
        md, ok = report(builds, out, env, {"windows": (a2, 2, "")})
        check("a record in attempt 2's folder that is of attempt 1: UNKNOWN",
              (ok, any("the clippy record is of attempt 1, not attempt 2" in l for l in md)), (False, True))
        put(a2, dict(rec, attempt="2"))
        md, ok = report(builds, out, env, {"windows": (a2, 2, "")})
        check("attempt 2's own record is read", (ok, any("read from pc-build-windows-head-a2" in l for l in md)), (True, True))
        why = "the attempt it last ran in is UNKNOWN (the run's job list is incomplete); read attempt 2, its newest artifact"
        md, ok = report(builds, out, env, {"windows": (a2, 2, why)})
        check("a build whose last attempt the caller could not tell: no better than UNKNOWN, the reason named",
              (ok, any(l.startswith(f"- windows: **UNKNOWN** ({why}") for l in md)), (False, True))
        shutil.copyfile(os.path.join(d, "known-0.txt"), os.path.join(a2, "clippy", "known.txt"))
        md, ok = report(builds, out, env, {"windows": (a2, 2, why)})
        check("... and a finding beyond the list there still fails", (ok, any(l.startswith("- windows: **FAIL**") for l in md)), (False, True))

        check("plan: empty", plan({"PC_CLIPPY": "", "PC_PLATFORMS": "ubuntu"}), None)
        check("plan: a list and a platform", plan({"PC_CLIPPY": "pi-shell,pi-vcs", "PC_PLATFORMS": "macos"}), None)
        check("plan: a space", plan({"PC_CLIPPY": "pi-shell, pi-vcs", "PC_PLATFORMS": "macos"}) is not None, True)
        check("plan: no macOS or Windows", plan({"PC_CLIPPY": "pi-shell", "PC_PLATFORMS": "ubuntu"}) is not None, True)
    finally:
        shutil.rmtree(d, ignore_errors=True)
    for m in misses:
        print(f"SELFTEST FAIL {m}")
    if misses:
        return 1
    print("SELFTEST OK: clippy's reading of findings, units and the control, log lines that are not one whole record (cut "
          "short, behind other text, missing their start), the "
          "known list (listed, new, stale, missing, malformed, a finding named twice), the features no platform lints, the "
          "platform's record, its attempt and the report")
    return 0


def main(argv):
    if argv[:1] == ["plan"]:
        why = plan(os.environ)
        if why:
            print(f"::error::{why}")
            return 1
        print(f"CLIPPY {os.environ.get('PC_CLIPPY') or 'none'}")
        return 0
    if argv[:1] == ["lint"] and len(argv) == 4 and argv[1] in PLATFORM_CFG:
        return lint(*argv[1:])
    if argv[:1] == ["judge"] and len(argv) == 3:
        print(json.dumps(judge(argv[1], argv[2], [c for c in os.environ.get("PC_CLIPPY", "").split(",") if c],
                               os.environ.get("PC_HEAD", "")), indent=1))
        return 0
    if argv[:1] == ["selftest"]:
        return selftest()
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
