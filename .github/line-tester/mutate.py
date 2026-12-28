#!/usr/bin/env python3
"""mutate.py <plan.json>: runs a commit's tests as they are, then with one part of the repair taken out at a time.

Each entry of the plan: name, edits ([file, old text, new text] or [file, "@<commit>", ""] for the file as of a commit),
file, filter (bun test -t), as (user or root), expect (names that must turn red; empty: all must pass). An edit whose old
text is not in the file exactly once stops that entry as UNKNOWN.
"""
import json
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

TREE = Path(os.environ["SC_TREE"])
SC = Path(os.environ["SC"])
RES = SC / "res"
(RES / "logs").mkdir(parents=True, exist_ok=True)
BUN = subprocess.run(["bash", "-c", "command -v bun"], capture_output=True, text=True, check=True).stdout.strip()


def git(*a):
    return subprocess.run(["git", "-C", str(TREE), *a], capture_output=True, text=True, check=True).stdout


def report(path):
    """[(pass | fail | skip, "describe > test")] of bun's JUnit report."""
    if not path.exists() or not path.stat().st_size:
        return []
    got = []
    for t in ET.parse(path).iter("testcase"):
        name = " > ".join(x for x in (t.get("classname"), t.get("name")) if x)
        kind = "fail" if t.find("failure") is not None or t.find("error") is not None else "skip" if t.find("skipped") is not None else "pass"
        got.append((kind, name))
    return got


def run(entry, n):
    cwd = TREE / entry.get("dir", "packages/coding-agent")
    who = entry.get("as", "user")
    home = SC / f"home-{n}"
    home.mkdir()
    env = {"HOME": str(home), "PATH": f"{os.path.dirname(BUN)}:/usr/bin:/bin", "OMP_TEST_TIMEOUT": "120", **entry.get("env", {})}
    if os.environ.get("PUPPETEER_EXECUTABLE_PATH"):
        env["PUPPETEER_EXECUTABLE_PATH"] = os.environ["PUPPETEER_EXECUTABLE_PATH"]
    argv = [*(["sudo", "-n"] if who == "root" else []), "env", "-i", *[f"{k}={v}" for k, v in env.items()],
            BUN, "test", "--timeout=120000", *entry.get("args", [])]
    if entry.get("filter"):
        argv += ["-t", entry["filter"]]
    argv.append(f"./{entry['file']}")
    log = RES / "logs" / f"{Path(sys.argv[1]).stem}-{n:02d}-{re.sub('[^a-z0-9]+', '-', entry['name'].lower())[:60]}-{who}.log"
    junit = SC / f"junit-{n}.xml"
    argv[argv.index("test") + 1:argv.index("test") + 1] = ["--reporter=junit", f"--reporter-outfile={junit}"]
    try:
        p = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=1500)
        out, rc = p.stdout, p.returncode
    except subprocess.TimeoutExpired as e:
        out, rc = (e.stdout or b"").decode(errors="replace"), "timeout"
    log.write_text(out)
    if who == "root":
        subprocess.run(["sudo", "-n", "chown", "-R", f"{os.getuid()}:{os.getgid()}", str(TREE), str(home)], check=True)
    return report(junit), rc, out


def main():
    plan = json.loads(Path(sys.argv[1]).read_text())
    table = []
    for n, entry in enumerate(plan):
        saved = {}
        problem = None
        for file, old, new in entry.get("edits", []):
            path = TREE / file
            saved.setdefault(path, path.read_text())
            if old.startswith("@"):
                path.write_text(git("show", f"{old[1:]}:{file}"))
                continue
            text = path.read_text()
            if text.count(old) != 1:
                problem = f"UNKNOWN: the text to change is in {file} {text.count(old)} times: {old[:60]!r}"
                break
            path.write_text(text.replace(old, new))
        if problem:
            got, rc, out = [], "-", ""
        else:
            got, rc, out = run(entry, n)
        for path, text in saved.items():
            path.write_text(text)
        by = {k: [name for s, name in got if s == k] for k in ("pass", "fail", "skip")}
        # With a filter bun marks what it filtered out as skipped: only a skip that the filter selects counts.
        want = re.compile(entry.get("filter") or "")
        skipped = [s for s in by["skip"] if want.search(s.replace(" > ", " "))]
        expect = entry.get("expect", [])
        if problem:
            verdict = problem
        elif not got:
            verdict = f"UNKNOWN: no test ran (exit {rc}): {out[-300:]!r}"
        elif expect:
            missing = [e for e in expect if not any(e in f for f in by["fail"])]
            verdict = "caught" if not missing else f"NOT CAUGHT by {missing}"
        else:
            verdict = "all pass" if not by["fail"] and rc == 0 else "FAILS"
        row = {"name": entry["name"], "as": entry.get("as", "user"), "file": entry["file"], "verdict": verdict, "exit": rc,
               "pass": len(by["pass"]), "fail": by["fail"], "skip": skipped}
        table.append(row)
        print("\nMUT", json.dumps({k: v for k, v in row.items()}), flush=True)
        for name in entry.get("show", []):
            print("   ", [(s, t) for s, t in got if name in t] or f"UNKNOWN: no result for {name!r}", flush=True)
        if by["fail"]:
            for m in list(re.finditer(r"^error: .*(?:\n.*){0,6}", out, re.M))[:4]:
                print("    | " + m.group(0).replace("\n", "\n    | ")[:900], flush=True)
    dirty = git("status", "--porcelain", "--untracked-files=no")
    print("\ntree after the last run:", dirty or "unchanged")
    (RES / f"{Path(sys.argv[1]).stem}.json").write_text(json.dumps(table, indent=1))
    with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
        f.write(f"### {Path(sys.argv[1]).stem}\n\n| part taken out | as | verdict | pass | fail | skip |\n| --- | --- | --- | --- | --- | --- |\n")
        for r in table:
            f.write(f"| {r['name']} | {r['as']} | {r['verdict']} | {r['pass']} | {len(r['fail'])}: {'; '.join(x.split(' > ')[-1] for x in r['fail'][:4])} | {len(r['skip'])} |\n")
    sys.exit(0 if table and not dirty else 1)


main()
