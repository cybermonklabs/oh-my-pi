"""One job of the scratch run on the stall cases of packages/ai/test/openai-codex-stream.test.ts.

usage: python3 -I run.py JOB   (cause-headers, cause-compression, before, after, faults)

Each step says what it must show. A step that ran another number of tests than it names is UNKNOWN, never PASS.
"""
import json, os, re, shutil, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
TREE, RES, JOB = os.environ["TREE"], os.environ["RES"], sys.argv[1]
AI = TREE + "/packages/ai"
TEST = "test/openai-codex-stream.test.ts"
PRODUCT = "src/providers/openai-codex-responses.ts"
BUN = shutil.which("bun")
NEW = os.environ["NEW"] == "file"  # the new test is this branch's file; otherwise it is the tree's own
OLD = os.environ["OLD"]
EXHAUSTS = "exhausts the provider retry budget on repeated empty SSE stalls"
RECOVERS = "recovers an empty SSE watchdog timeout without inheriting the aborted transport"
CANCELS = "honors caller cancellation during backoff after an empty SSE stall"
STALLS = [EXHAUSTS, RECOVERS, CANCELS]
REPEAT = 200
os.makedirs(RES, exist_ok=True)
rows = []


def sh(*a, cwd=TREE):
    return subprocess.run(a, cwd=cwd, check=True, capture_output=True, text=True).stdout


def reset(which=None):
    sh("git", "reset", "-q", "--hard", "HEAD")
    if which == "old":
        open(f"{AI}/{TEST}", "w").write(sh("git", "show", f"{OLD}:packages/ai/{TEST}"))
    elif which == "new" and NEW:
        shutil.copyfile(f"{HERE}/new.test.ts", f"{AI}/{TEST}")


def test(name, args, want, env=None, load=0, bound=1500):
    """want: {"pass": n, "fail": n, "failed": [names]}; None for fail means any number (reported)."""
    e = {"PATH": os.path.dirname(BUN) + ":/usr/bin:/bin", "HOME": tempfile.mkdtemp(dir=RES + "/..", prefix="home."),
         "OMP_TEST_TIMEOUT": "120", **(env or {})}
    busy = [subprocess.Popen(["sh", "-c", "while :; do :; done"]) for _ in range(load)]
    t = time.time()
    log = f"{RES}/{re.sub(r'[^A-Za-z0-9_.-]+', '_', name)}.log"
    try:
        with open(log, "w") as f:
            try:
                rc = subprocess.run([BUN, "test", *args], cwd=AI, env=e, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, timeout=bound).returncode
            except subprocess.TimeoutExpired:
                rc = 124
    finally:
        for p in busy:
            p.kill()
            p.wait()
    text = open(log, errors="replace").read()
    count = lambda k: int(m[-1]) if (m := re.findall(rf"^ *(\d+) {k}$", text, re.M)) else 0
    names = [re.sub(r" \[[\d.]+m?s\]$", "", x) for x in re.findall(r"^\(fail\) (.*)$", text, re.M)]
    failed = {n: names.count(n) for n in sorted(set(names))}
    got = {"pass": count("pass"), "fail": count("fail")}
    notes = re.findall(r"^(?:MEASURE|TALLY|BUDGET|DELAY) .*$", text, re.M)
    received = re.findall(r"^\s*(?:Received length|Received): .*$", text, re.M)
    if received:
        notes.append("received: " + json.dumps({r.strip(): received.count(r) for r in sorted(set(received))}))
    total = want["n"]
    if got["pass"] + got["fail"] != total and (total is not None or not got["pass"]):
        res = "UNKNOWN"
    elif want["fail"] is None:
        res = "REPORT"
    elif want["fail"] == 0:
        res = "PASS" if rc == 0 and got["fail"] == 0 else "FAIL"
    else:  # exactly these cases must fail
        res = "PASS" if rc and all(any(w in f for f in failed) for w in want["fail"]) and all(any(w in f for w in want["fail"]) for f in failed) else "FAIL"
    rows.append({"step": name, "result": res, "exit": rc, **got, "of": total, "secs": round(time.time() - t), "failed": failed, "notes": notes})
    print(f"::group::{name}: {res} exit={rc} {got} of {total}\n{text[-15000:]}\n::endgroup::", flush=True)
    for n in notes:
        print(n, flush=True)


def repeat(name, which, load):
    reset(which)
    for case in STALLS:
        test(f"{name}: {case[:8]}", [f"--rerun-each={REPEAT}", "--timeout=60000", "-t", case, "./" + TEST],
             {"n": REPEAT, "fail": None if which == "old" else 0}, load=load)


def fault(name, old, new, red):
    for which in ("old", "new"):
        reset(which)
        s = open(f"{AI}/{PRODUCT}").read()
        if s.count(old) != 1:
            sys.exit(f"::error::{name}: the text to change is there {s.count(old)} times")
        open(f"{AI}/{PRODUCT}", "w").write(s.replace(old, new))
        test(f"fault {name}, {which} test", ["--timeout=20000", "-t", "|".join(STALLS), "./" + TEST], {"n": 3, "fail": red})


head = sh("git", "rev-parse", "HEAD").strip()
load = 6 * os.cpu_count()
if JOB.startswith("cause-"):
    reset()
    shutil.copyfile(f"{HERE}/cause.test.ts", f"{AI}/test/stall-cause.test.ts")
    test(JOB, ["--timeout=600000", "./test/stall-cause.test.ts"], {"n": 9, "fail": 0}, env={"SITE": JOB[6:], "ROUNDS": "50"}, bound=2400)
elif JOB == "before":
    for n, l in (("idle", 0), (f"{load} busy processes", load)):
        reset("old")
        shutil.copyfile(f"{HERE}/delay.test.ts", f"{AI}/test/stall-delay.test.ts")
        test(f"time before the fetch, {n}", ["--timeout=600000", "./test/stall-delay.test.ts"], {"n": 1, "fail": 0}, load=l)
        repeat(f"old test, {n}", "old", l)
elif JOB == "after":
    for n, l in (("idle", 0), (f"{load} busy processes", load)):
        repeat(f"new test, {n}", "new", l)
    for which in ("old", "new"):
        reset(which)
        n = rows[-1]["pass"] + rows[-1]["fail"] if which == "new" else None  # the new file has as many cases as the old one
        test(f"whole file, {which}", ["--timeout=120000", "./" + TEST], {"n": n, "fail": 0})
    reset("new")
    node = sorted(os.listdir("/opt/hostedtoolcache/node"), key=lambda v: [int(x) for x in v.split(".")])[-1]
    env = {**os.environ, "PATH": f"/opt/hostedtoolcache/node/{node}/x64/bin:" + os.environ["PATH"]}
    r = subprocess.run([BUN, "run", "check"], cwd=AI, env=env, capture_output=True, text=True)
    print(r.stdout[-6000:], r.stderr[-6000:])
    rows.append({"step": "bun run check in packages/ai (lint, format, types)", "result": "PASS" if r.returncode == 0 else "FAIL", "exit": r.returncode, "failed": {}, "notes": []})
elif JOB == "faults":
    fault("one retry fewer", "const CODEX_MAX_RETRIES = 5;", "const CODEX_MAX_RETRIES = 4;", [EXHAUSTS])
    fault("one retry more", "const CODEX_MAX_RETRIES = 5;", "const CODEX_MAX_RETRIES = 6;", [EXHAUSTS])
    fault("the retry keeps the aborted request", "if (this.requestSetup.requestAbortController.signal.aborted) {\n\t\t\tthis.requestSetup = createRequestSetup(this.options);",
          "if (false as boolean) {\n\t\t\tthis.requestSetup = createRequestSetup(this.options);", [EXHAUSTS, RECOVERS])
    fault("the caller's cancel does not reach the request", "\t\t? AbortSignal.any([options.signal, requestAbortController.signal])\n\t\t: requestAbortController.signal;",
          "\t\t? requestAbortController.signal\n\t\t: requestAbortController.signal;", [CANCELS])
else:
    sys.exit(f"no job {JOB}")

json.dump({"job": JOB, "head": head, "new": "file" if NEW else "tree", "rows": rows}, open(f"{RES}/{JOB}.json", "w"), indent=1)
out = [f"### {JOB} at {head}", "", "| step | result | exit | passed | failed | of | s | failed cases | notes |", "|---|---|---|---|---|---|---|---|---|"]
for r in rows:
    out.append("| " + " | ".join(str(x).replace("|", "/") for x in (r["step"], r["result"], r["exit"], r.get("pass", ""), r.get("fail", ""), r.get("of", ""), r.get("secs", ""), "; ".join(f"{n[-60:]} x{c}" for n, c in r["failed"].items()), "<br>".join(r["notes"]))) + " |")
print("RESULT " + "\n".join(out))
open(os.environ["GITHUB_STEP_SUMMARY"], "a").write("\n".join(out) + "\n")
sys.exit(any(r["result"] in ("FAIL", "UNKNOWN") for r in rows))
