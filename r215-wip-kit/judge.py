"""Row 215's control (design row215-design-v3.3 §6): each mode's plan, and the reading of its cells.

    judge.py plan MODE             MODE's cells (leg1 or leg2), one per line, tab-separated:
                                   cell, form, tree, start, users, runs, names
    judge.py cell LOGS CELL MODE   one line per run of CELL, MATCH or MISMATCH
    judge.py final LOGS MODE       every cell again, then each file's verdict
    judge.py lint LOGS ADDED       the lint Job's four checks; ADDED holds the lines H adds, per file
Exit of final and lint: 0 every cell matched; 1 a cell did not; 3 a cell could not be read, or (leg2)
its state was not made.
"""
import json
import re
import sys
import xml.etree.ElementTree as ET
from collections import Counter

SHELL = [
    "sys::spawn::unix::tests::ordinary_spawn_sets_tool_oom_score",
    "sys::spawn::unix::tests::redirected_spawn_sets_tool_oom_score",
    "sys::spawn::unix::tests::a_low_open_files_limit_keeps_the_tool_oom_score",
]
REFUSED = "host::testing::a_tool_program_whose_score_write_is_refused_still_starts"
HOST = [
    "host::testing::child_env_sets_oom_score_without_changing_the_host",
    REFUSED,
    "host::testing::tool_programs_keep_their_spawn_errors_and_argv0",
    "host::testing::a_program_relative_to_the_working_directory_runs_there",
]
FILES = [
    ("crates/shell/src/sys/spawn/unix/tests.rs", SHELL),
    ("crates/builtins/src/host.rs", HOST),
    ("crates/builtins/src/locale/tests.rs", ["locale::tests::the_utility_and_its_child_get_the_tool_oom_score"]),
    ("crates/builtins/src/rg.rs", ["rg::tests::decompressor_and_its_child_inherit_tool_oom_score"]),
    ("crates/builtins/src/sed.rs", ["sed::tests::builtin_execute_substitution_sets_tool_oom_score"]),
    ("crates/builtins/src/watchexec/tests.rs", ["watchexec::tests::the_notifier_gets_the_tool_oom_score"]),
]
BUILTINS = [n for _, names in FILES[1:] for n in names]
CHANGED = [f for f, _ in FILES] + ["crates/shell/src/testkit/oom.rs"]
E, PLANTS = ["E0", "E1000"], ["S", "U"]
STATES = ["K-stuck-uid1000", "K-stuck-root", "K-control"]
SHELL_SKIP = "skipping: the baseline OOM adjustment"
BUILTINS_SKIP = "skipping: this process's OOM adjustment cannot go below 1000"
STAYS = "stays at 1000"
UNREADABLE = 'reading "/proc/self/oom_score_adj"'
ALONE_FAILED = "the test alone failed:"


def plan(mode):
    cells = []
    if mode == "leg1":
        for tree, starts in [("B", E), ("H", E), ("BP", PLANTS), ("HP", PLANTS), ("HPG", PLANTS),
                             ("BPM", E + PLANTS), ("HPM", E + PLANTS)]:
            for start in starts:
                cells.append((f"shell-{tree}-{start}", "shell", tree, start, "root,uid1000", 3, SHELL))
                for form in ("nextest", "libtest"):
                    cells.append((f"{form}-{tree}-{start}", form, tree, start, "root,uid1000", 3, BUILTINS))
        for form in ("nextest", "libtest"):
            cells.append((f"{form}-HMNF-E0", form, "HMNF", "E0", "root,uid1000", 3, HOST))
        for tree in ("BP", "HP"):
            for start in PLANTS:
                cells.append((f"body-{tree}-{start}", "body", tree, start, "root,uid1000", 1, SHELL + BUILTINS))
    elif mode == "leg2":
        for state in STATES:
            who = "uid1000" if state == "K-stuck-uid1000" else "root"
            for tree in ("B", "H", "BPM", "HPM"):
                cells.append((f"shell-{tree}-{state}", "shell", tree, state, who, 3, SHELL))
                for form in ("nextest", "libtest"):
                    cells.append((f"{form}-{tree}-{state}", form, tree, state, who, 3, BUILTINS))
    else:
        sys.exit(f"no plan for mode {mode}")
    return cells


def expect(mode, form, tree, start, name):
    """The design's cell for one test (§6.3's tables for leg1, §6.4's states for leg2)."""
    sensitive = name != REFUSED
    if mode == "leg1":
        if form == "body":
            return {("BP", "S"): "skip", ("BP", "U"): "silent", ("HP", "S"): "stays-body",
                    ("HP", "U"): "unreadable-body"}[(tree, start)]
        if tree == "HMNF":
            return "mnf" if name == REFUSED else "silent"
        if start in E:
            return "product" if tree in ("BPM", "HPM") and sensitive else "silent"
        if tree in ("HP", "HPM"):
            return "stays" if start == "S" else "unreadable"
        return "silent"
    if start == "K-control":
        return "product" if tree in ("BPM", "HPM") and sensitive else "silent"
    return "stays" if tree in ("H", "HPM") else "silent"


def text_of(case):
    return "".join(e.text or "" for e in case.iter() if e is not case) + "".join(e.get("message") or "" for e in case.iter())


def read_run(form, base):
    """(exit code, sc.py's reading, {test: [(event, output)]}, tests the jq filters name)."""
    rc = int(open(base + ".rc").read())
    res = json.load(open(base + ".json"))
    tests, rows = {}, set()
    if form == "nextest":
        for case in ET.parse(base + ".junit.xml").iter("testcase"):
            failed = case.find("failure") is not None or case.find("error") is not None
            event = "failed" if failed else "ignored" if case.find("skipped") is not None else "ok"
            tests.setdefault(case.get("name", ""), []).append((event, text_of(case)))
    else:
        for line in open(base + ".log", encoding="utf-8", errors="replace"):
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if isinstance(ev, dict) and ev.get("type") == "test" and ev.get("event") in ("ok", "failed", "ignored"):
                tests.setdefault(ev.get("name", ""), []).append((ev["event"], ev.get("stdout") or ""))
        for suffix in (".jq1", ".jq2"):
            for line in open(base + suffix, encoding="utf-8", errors="replace"):
                f = line.rstrip("\n").split("\t")
                if len(f) >= 2:
                    rows.add(f[1])
    return rc, res, tests, rows


def libtest_only(text, name):
    keep = ("running ", "test result:", "test " + name)
    return all(not line.strip() or line.strip().startswith(keep) for line in text.splitlines())


def named(names, name):
    return any(n == name or n.endswith("::" + name) for n in names)


def check(want, res, tests, rows, name):
    """(matches, what ran) for one test of one run against the design's word for it."""
    got = tests.get(name, [])
    if len(got) != 1:
        return False, f"ran{len(got)}"
    event, text = got[0]
    alone = ALONE_FAILED in text
    stays, unreadable = STAYS in text, UNREADABLE in text
    skipped = res.get("self_skipped") or []
    if want == "silent":
        ok = (event == "ok" and not skipped and not named(rows, name) and libtest_only(text, name)
              and "skipping" not in text)
    elif want == "skip":
        ok = (event == "ok" and named(skipped, name) and res.get("status") == "UNKNOWN"
              and (SHELL_SKIP in text and STAYS in text or BUILTINS_SKIP in text))
    elif want == "stays":
        ok = event == "failed" and alone and stays
    elif want == "unreadable":
        ok = event == "failed" and alone and unreadable
    elif want == "product":
        ok = event == "failed" and alone and "assertion" in text and not stays and not unreadable
    elif want == "mnf":
        ok = event == "failed" and alone and 'left: "1000\\n"' in text
    elif want == "stays-body":
        ok = event == "failed" and stays and not alone
    elif want == "unreadable-body":
        ok = event == "failed" and unreadable and not alone
    else:
        ok = False
    return ok, event


def probe_ok(start, path):
    """leg2: the probe shows the state the design names (§6.4), or None where there is no probe."""
    try:
        lines = [line.strip() for line in open(path, encoding="utf-8", errors="replace") if line.strip()]
    except OSError:
        return None
    vals = [line for line in lines if re.fullmatch(r"-?\d+", line)]
    write = next((line for line in lines if line.startswith("write=")), "")
    if start == "K-control":
        return vals[:2] == ["1000", "999"] and write == "write=0"
    return (vals[:2] == ["1000", "1000"] and write not in ("", "write=0")
            and any("Permission denied" in line for line in lines))


def runs_of(logs, cell):
    import glob
    import os
    out = []
    for rc_path in sorted(glob.glob(f"{logs}/{cell}/*.rc")):
        out.append(os.path.basename(rc_path)[:-3])
    return out


def judge_cell(logs, mode, row, out):
    """Reads one cell: prints its lines, and returns [(who, tag, name, want, ok, event, probe)]."""
    cell, form, tree, start, users, runs, names = row
    found = []
    tags = runs_of(logs, cell)
    want_tags = []
    for who in users.split(","):
        if form == "body":
            want_tags += [(f"{who}-{n.rsplit('::', 1)[-1]}", [n]) for n in names]
        else:
            want_tags += [(f"{who}-r{i}", names) for i in range(1, runs + 1)]
    for tag, ns in want_tags:
        who = tag.split("-", 1)[0]
        base = f"{logs}/{cell}/{tag}"
        run_form = form if form != "body" else ("shell" if ns[0] in SHELL else "nextest")
        if tag not in tags:
            out(f"R215 CELL {cell} {tag} MISSING MISMATCH")
            found += [(who, tag, n, expect(mode, form, tree, start, n), False, "missing", None) for n in ns]
            continue
        try:
            rc, res, tests, rows = read_run(run_form, base)
        except (OSError, ValueError, ET.ParseError) as e:
            out(f"R215 CELL {cell} {tag} UNREAD ({e!r}) MISMATCH")
            found += [(who, tag, n, expect(mode, form, tree, start, n), False, "unread", None) for n in ns]
            continue
        probe = probe_ok(start, base + ".probe") if mode == "leg2" else None
        bad, fails_expected = [], False
        for n in ns:
            want = expect(mode, form, tree, start, n)
            fails_expected |= want not in ("silent", "skip")
            ok, event = check(want, res, tests, rows, n)
            found.append((who, tag, n, want, ok, event, probe))
            if not ok:
                bad.append(f"{n.rsplit('::', 1)[-1]}: want {want}, got {event}")
        rc_ok = (rc == 0) != fails_expected
        if not rc_ok:
            bad.append(f"exit {rc} with failures {'expected' if fails_expected else 'unexpected'}")
            found.append((who, tag, "(exit)", "exit", False, str(rc), probe))
        probe_txt = "" if probe is None else f" probe={'MATCH' if probe else 'MISMATCH'}"
        out(f"R215 CELL {cell} {tag} rc={rc} status={res.get('status')} self_skipped={len(res.get('self_skipped') or [])} "
            f"tests={len(ns) - len([b for b in bad if not b.startswith('exit')])}/{len(ns)}{probe_txt} "
            f"{'MATCH' if not bad else 'MISMATCH: ' + '; '.join(bad)}")
    return found


def final(logs, mode):
    results = {}
    for row in plan(mode):
        for who, tag, n, want, ok, event, probe in judge_cell(logs, mode, row, lambda s: None):
            results[(row[0], row[1], row[2], row[3], who, tag, n)] = (want, ok, event, probe)
    bad = sum(1 for v in results.values() if not v[1])
    unknown_state = False
    if mode == "leg1":
        for path, names in FILES:
            mine = {k: v for k, v in results.items() if k[6] in names}
            reject = any(k[2] == "H" and not v[1] for k, v in mine.items()) or any(
                k[2] == "HP" and k[1] != "body" and v[2] == "ok" for k, v in mine.items())
            unknown = any(k[2] in ("BP", "HPG") and k[1] != "body" and not v[1] for k, v in mine.items()) or any(
                k[2] in ("BPM", "HPM") and k[3] in E and v[0] == "product" and v[2] == "ok" for k, v in mine.items())
            mismatch = any(not v[1] for v in mine.values())
            verdict = "REJECT" if reject else "UNKNOWN" if unknown else "MISMATCH" if mismatch else "ACCEPT"
            red = [v for k, v in mine.items() if k[2] == "BP" and k[1] != "body"]
            green = [v for k, v in mine.items() if k[2] == "HP" and k[1] != "body"]
            print(f"R215 RED-FIRST {path}: red before the fix, B'+P under S and U, {sum(v[1] for v in red)}/{len(red)} "
                  f"silent passes; green at H, H+P under S and U, {sum(v[1] for v in green)}/{len(green)} stays or unreadable "
                  f"{'MATCH' if red and green and all(v[1] for v in red + green) else 'MISMATCH'}")
            print(f"R215 FILE {path} {verdict}")
        c1 = [v for k, v in results.items() if k[6] == REFUSED and k[2] == "H" and k[3] in E]
        c2 = [v for k, v in results.items() if k[6] == REFUSED and k[2] == "HMNF"]
        print(f"R215 POINT5 cell1 H refused test E0/E1000, root and uid 1000, nextest and libtest: "
              f"{sum(v[1] for v in c1)}/{len(c1)} silent {'MATCH' if c1 and all(v[1] for v in c1) else 'MISMATCH'}")
        print(f"R215 POINT5 cell2 H+MNF refused test E0: {sum(v[1] for v in c2)}/{len(c2)} failed left 1000 "
              f"{'MATCH' if c2 and all(v[1] for v in c2) else 'MISMATCH'}")
    else:
        probes = [v[3] for v in results.values() if v[3] is not None or True]
        unknown_state = any(p is not True for p in probes)
        for path, names in FILES:
            mine = {k: v for k, v in results.items() if k[6] in names}
            red = [v for k, v in mine.items() if k[2] == "B" and k[3] != "K-control"]
            green = [v for k, v in mine.items() if k[2] == "H" and k[3] != "K-control"]
            print(f"R215 RED-FIRST {path}: red before the fix, B' under K-stuck, {sum(v[1] for v in red)}/{len(red)} "
                  f"silent passes; green at H, H under K-stuck, {sum(v[1] for v in green)}/{len(green)} stays "
                  f"{'MATCH' if red and green and all(v[1] for v in red + green) else 'MISMATCH'}")
            print(f"R215 FILE {path} {'MATCH' if all(v[1] for v in mine.values()) else 'MISMATCH'}")
        print(f"R215 STATE probes {sum(p is True for p in probes)}/{len(probes)} as the design's state "
              f"{'MATCH' if not unknown_state else 'UNKNOWN'}")
    print(f"R215 RESULT {'MATCH' if not bad and not unknown_state else 'UNKNOWN' if unknown_state else f'MISMATCH ({bad})'}")
    return 3 if unknown_state else 1 if bad else 0


def touches(added, f, a, b):
    return any(a <= hi and lo <= b for lo, hi in added.get(f, ()))


def changed_file(path):
    return next((f for f in CHANGED if path == f or path.endswith("/" + f)), None)


def clippy_findings(path):
    out = []
    for line in open(path, encoding="utf-8", errors="replace"):
        try:
            m = json.loads(line)
        except ValueError:
            continue
        if m.get("reason") != "compiler-message" or m["message"].get("level") not in ("warning", "error"):
            continue
        for s in m["message"].get("spans", []):
            f = changed_file(s.get("file_name", ""))
            if s.get("is_primary") and f:
                code = (m["message"].get("code") or {}).get("code")
                out.append((f, code, m["message"].get("message"), s["line_start"], s["line_end"]))
    return out


def rustfmt_diffs(path):
    """[(file, line, text)] for each changed line of each rustfmt diff in a changed file."""
    out, f, cur = [], None, None
    for line in open(path, encoding="utf-8", errors="replace").read().splitlines():
        m = re.search(r"Diff in (.+?):(\d+):\s*$", line)
        if m:
            f = changed_file(m.group(1))
            cur = int(m.group(2)) if f else None
            continue
        if cur is None:
            continue
        c = line[:1]
        if c not in (" ", "-", "+"):
            cur = None
            continue
        if c in ("-", "+"):
            out.append((f, cur, line[:100]))
        if c in (" ", "-"):
            cur += 1
    return out


def rc_of(path):
    try:
        return int(open(path).read())
    except (OSError, ValueError):
        return None


def lint(logs, added_path):
    added = {f: [tuple(r) for r in rs] for f, rs in json.load(open(added_path)).items()}
    bad = fault = 0

    def verdict(name, ok, detail):
        nonlocal bad
        bad += not ok
        print(f"R215 LINT {name} {detail} {'MATCH' if ok else 'MISMATCH'}")

    try:
        for crate in ("omp-shell", "omp-builtins"):
            rb, rh = rc_of(f"{logs}/lint1-B-{crate}.rc"), rc_of(f"{logs}/lint1-H-{crate}.rc")
            fb = Counter(x[:3] for x in clippy_findings(f"{logs}/lint1-B-{crate}.json"))
            fh = Counter(x[:3] for x in clippy_findings(f"{logs}/lint1-H-{crate}.json"))
            new = fh - fb
            if rb != 0:
                print(f"R215 LINT step1 clippy {crate} at B' exited {rb}: a setup fault")
                fault = 1
            verdict(f"step1 clippy {crate}", rh == 0 and not new,
                    f"B' rc={rb} findings={sum(fb.values())}; H rc={rh} findings={sum(fh.values())} new at H={sum(new.values())}")
            for k in new:
                print(f"R215 LINT step1 clippy {crate} new at H: {k}")
        rb, rh = rc_of(f"{logs}/lint2-B-clippy.rc"), rc_of(f"{logs}/lint2-H-clippy.rc")
        hits = [x for x in clippy_findings(f"{logs}/lint2-H-clippy.json") if touches(added, x[0], x[3], x[4])]
        if rb != 0:
            print(f"R215 LINT step2 builtins-lint clippy at B' exited {rb}: a setup fault")
            fault = 1
        verdict("step2 builtins-lint clippy", rh == 0 and not hits, f"B' rc={rb}; H rc={rh} on added lines={len(hits)}")
        for x in hits:
            print(f"R215 LINT step2 clippy finding {x}")
        for step, name in (("lint2", "step2 builtins-lint rustfmt"), ("lint3", "step3 rustfmt row")):
            rb, rh = rc_of(f"{logs}/{step}-B-fmt.rc"), rc_of(f"{logs}/{step}-H-fmt.rc")
            hits = [x for x in rustfmt_diffs(f"{logs}/{step}-H-fmt.log") if touches(added, x[0], x[1], x[1])]
            if rb not in (0, 1):
                print(f"R215 LINT {name} at B' exited {rb}: a setup fault")
                fault = 1
            verdict(name, rh in (0, 1) and not hits, f"B' rc={rb} diffs={len(rustfmt_diffs(f'{logs}/{step}-B-fmt.log'))}; "
                    f"H rc={rh} diffs={len(rustfmt_diffs(f'{logs}/{step}-H-fmt.log'))} on added lines={len(hits)}")
            for x in hits:
                print(f"R215 LINT {name} line {x}")
        rb, rh = rc_of(f"{logs}/lint4-B-bazel.rc"), rc_of(f"{logs}/lint4-H-bazel.rc")
        diffs_h = rustfmt_diffs(f"{logs}/lint4-H-bazel.log")
        hits = [x for x in diffs_h if touches(added, x[0], x[1], x[1])]
        ended = "Build completed successfully" in open(f"{logs}/lint4-H-bazel.log", errors="replace").read()
        if rh not in (0, 1) or (rh == 1 and not diffs_h and not ended):
            print(f"R215 LINT step4 Bazel rustfmt at H exited {rh} with no rustfmt diff to read: UNKNOWN")
            fault = 1
        verdict("step4 Bazel rustfmt", rh in (0, 1) and not hits,
                f"B' rc={rb} diffs={len(rustfmt_diffs(f'{logs}/lint4-B-bazel.log'))}; H rc={rh} diffs={len(diffs_h)} on added lines={len(hits)}")
        for x in hits:
            print(f"R215 LINT step4 line {x}")
    except (OSError, ValueError) as e:
        print(f"R215 LINT UNREAD ({e!r})")
        return 3
    print(f"R215 RESULT {'SETUP-FAULT' if fault else 'MATCH' if not bad else f'MISMATCH ({bad})'}")
    return 3 if fault else 1 if bad else 0


def main():
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "plan":
        for cell, form, tree, start, users, runs, names in plan(args[0]):
            print("\t".join([cell, form, tree, start, users, str(runs), " ".join(names)]))
    elif cmd == "cell":
        logs, cell, mode = args
        row = next(r for r in plan(mode) if r[0] == cell)
        judge_cell(logs, mode, row, print)
    elif cmd == "final":
        sys.exit(final(args[0], args[1]))
    elif cmd == "lint":
        sys.exit(lint(args[0], args[1]))
    else:
        sys.exit(f"unknown command {cmd}")


main()
