"""Runs one job of plan.json: each step is one `bun test` (or another command) in the tree, with what it must show.

usage: python3 -I check.py ID

A step may take files from another commit first ("from": [commit, path, ...]); a path that commit does not have is
removed. "files" then puts files of this branch's files/ in place. Before each step the tree is put back to its own commit. "expect" is "pass" (exit 0, at least one test passed,
none failed), {"fail": [name, ...]} (exactly these tests failed, and no other), or "report" (never decides).
A step that ran no test is UNKNOWN, never PASS. Exit: 0 when every step showed what it must.
"""
import json, os, re, shutil, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
ID = sys.argv[1]
JOB = next(j for j in json.load(open(HERE + "/plan.json"))["jobs"] if j["id"] == ID)
TREE, SC = os.environ["SC_TREE"], os.environ["SC"]
RES = SC + "/res"
os.makedirs(RES, exist_ok=True)
BUN = shutil.which("bun")


def git(*a):
    return subprocess.run(["git", *a], cwd=TREE, check=True, capture_output=True, text=True).stdout


def swap(commit, *paths):
    git("fetch", "-q", "--depth=1", "origin", commit)
    for p in paths:
        if subprocess.run(["git", "cat-file", "-e", f"{commit}:{p}"], cwd=TREE, stderr=subprocess.DEVNULL).returncode == 0:
            git("checkout", "-q", commit, "--", p)
        else:
            os.remove(f"{TREE}/{p}")


def run(step):
    git("reset", "-q", "--hard", "HEAD")
    if "from" in step:
        swap(*step["from"])
    for path, name in step.get("files", {}).items():  # a file of this branch in place of the tree's
        shutil.copyfile(f"{HERE}/files/{name}", f"{TREE}/{path}")
    env = {"PATH": os.path.dirname(BUN) + ":/usr/bin:/bin", "HOME": tempfile.mkdtemp(dir=SC, prefix="home."), "OMP_TEST_TIMEOUT": "120"}
    if "tmp" in step:
        env["TMPDIR"] = tempfile.mkdtemp(dir=SC, prefix="tmp.")
    env.update(step.get("env", {}))
    cmd = [BUN if w == "bun" else w.replace("{here}", HERE) for w in step["cmd"]]
    log = f"{RES}/{re.sub(r'[^A-Za-z0-9_.-]', '_', step['name'])}.log"
    t = time.time()
    print(f"::group::{step['name']}: {' '.join(step['cmd'])}", flush=True)
    with open(log, "w") as f:
        try:
            rc = subprocess.run(cmd, cwd=TREE + "/" + step.get("cwd", "."), env=env, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, timeout=step.get("bound", 1500)).returncode
        except subprocess.TimeoutExpired:
            rc = 124
    text = open(log, errors="replace").read()
    print(text[-60000:])
    print("::endgroup::", flush=True)
    count = lambda k: int(m[-1]) if (m := re.findall(rf"^ *(\d+) {k}$", text, re.M)) else 0
    failed = sorted({re.sub(r" \[[\d.]+m?s\]$", "", x) for x in re.findall(r"^\(fail\) (.*)$", text, re.M)})
    r = {"step": step["name"], "exit": rc, "secs": round(time.time() - t), "pass": count("pass"), "fail": count("fail"), "skip": count("skip"), "failed": failed}
    want = step["expect"]
    if want == "report":
        r["result"] = "REPORT"
    elif want == "exit0":
        r["result"] = "PASS" if rc == 0 else "FAIL"
    elif not r["pass"] and not r["fail"]:
        r["result"] = "UNKNOWN"
    elif want == "pass":
        r["result"] = "PASS" if rc == 0 and not r["fail"] else "FAIL"
    else:
        # Every named test failed, and no test failed that no name covers.
        names = want["fail"]
        missing = [n for n in names if not any(n in f for f in failed)]
        other = [f for f in failed if not any(n in f for n in names)]
        r["result"] = "PASS" if rc and not missing and not other else "FAIL"
        r["note"] = f"must fail and did not: {missing}; failed too: {other}"
    if "tmp" in step:
        r["left"] = sorted(n for n in os.listdir(env["TMPDIR"]) if n.startswith("omp-test-"))
    return r


head = git("rev-parse", "HEAD").strip()
if head != JOB["commit"]:
    sys.exit(f"::error::the tree is {head}, not {JOB['commit']}")
out = [run(s) for s in JOB["steps"]]
json.dump({"id": ID, "head": head, "steps": out}, open(f"{RES}/{ID}.json", "w"), indent=1)
lines = ["| step | result | exit | passed | failed | skipped | seconds | tests that failed | note |", "|---|---|---|---|---|---|---|---|---|"]
for r in out:
    note = "; ".join(x for x in (r.get("note", ""), f"left in its temp dir: {r['left']}" if "left" in r else "") if x)
    lines.append("| " + " | ".join(str(x).replace("|", "/") for x in (r["step"], r["result"], r["exit"], r["pass"], r["fail"], r["skip"], r["secs"], "; ".join(r["failed"]), note)) + " |")
print(f"\nRESULT {ID} at {head}\n" + "\n".join(lines))
open(os.environ["GITHUB_STEP_SUMMARY"], "a").write(f"### {ID} at {head}\n\n" + "\n".join(lines) + "\n")
sys.exit(any(r["result"] not in ("PASS", "REPORT") for r in out))
