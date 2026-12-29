#!/usr/bin/env python3
"""Can the author's tests fail without the change they come with? (scratch branch infra-8609/two-ports-tester,
INFRA-8609)

In the tree under test ($SC_TREE), for each case of $MUT_CASES (JSON: [{"label", "swaps": {path: commit}}]): put back
the tree as checked out, replace each path by its content at that commit (fetched at depth 1), and run `bun test` on
$MUT_FILE with the name filter $MUT_FILTER in packages/coding-agent. Each test's pass or fail goes to
$TP_RES/mut-<variant>.json, its output to $TP_RES/logs.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

TREE = Path(os.environ["SC_TREE"])
RES = Path(os.environ["TP_RES"])
VARIANT = os.environ["TP_VARIANT"]
FILE = os.environ["MUT_FILE"]
FILTER = os.environ["MUT_FILTER"]
CASES = json.loads(os.environ["MUT_CASES"])
BUN = str(Path.home() / ".bun" / "bin" / "bun")
(RES / "logs").mkdir(parents=True, exist_ok=True)


def git(*a, **k):
    return subprocess.run(["git", "-C", str(TREE), *a], capture_output=True, text=True, **k)


rows = []
for case in CASES:
    git("checkout", "--", ".")
    swapped = {}
    for path, commit in case.get("swaps", {}).items():
        if git("cat-file", "-e", f"{commit}^{{commit}}").returncode != 0:
            git("fetch", "--quiet", "--depth=1", "origin", commit)
        got = git("show", f"{commit}:{path}")
        if got.returncode != 0:
            swapped[path] = f"UNKNOWN: {got.stderr.strip()[:200]}"
            continue
        (TREE / path).write_text(got.stdout)
        swapped[path] = commit
    diff = git("diff", "--stat").stdout.strip()
    p = subprocess.run([BUN, "test", FILE, "-t", FILTER], cwd=TREE / "packages" / "coding-agent",
                       capture_output=True, text=True, timeout=1800)
    out = p.stdout + p.stderr
    (RES / "logs" / f"mut-{VARIANT}-{case['label']}.log").write_text(out)
    tests = []
    for line in out.splitlines():
        m = re.match(r"^\s*\((pass|fail)\)\s+(.*?)(?:\s+\[[\d.]+m?s\])?\s*$", line)
        if m:
            tests.append({"result": m.group(1), "name": m.group(2)})
    row = {"variant": VARIANT, "label": case["label"], "swaps": swapped, "diffStat": diff, "exit": p.returncode,
           "pass": sum(t["result"] == "pass" for t in tests), "fail": sum(t["result"] == "fail" for t in tests),
           "tests": tests, "tail": out[-1500:] if not tests else ""}
    print("ROW", json.dumps(row)[:3000], flush=True)
    rows.append(row)
    (RES / f"mut-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
git("checkout", "--", ".")
with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
    f.write(f"### Author's tests without their change ({VARIANT})\n\n")
    for r in rows:
        f.write(f"- **{r['label']}**: exit {r['exit']}, pass {r['pass']}, fail {r['fail']}\n")
        for t in r["tests"]:
            f.write(f"  - {t['result']}: {t['name']}\n")
sys.exit(0)
