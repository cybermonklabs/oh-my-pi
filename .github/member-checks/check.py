"""Runs what one head of the release still needs, and says what came out.

usage: python3 -I check.py ID linux|mac      runs plan.json's entry ID in the tree $SC_TREE, writes $SC/res/ID-OS.json
       python3 -I check.py summary DIR       one table from all results; ends 1 unless every line is PASS
A unit that ran no test is UNKNOWN, never PASS. Exit: 0 all PASS, 1 a FAIL or UNKNOWN.
"""
import glob, json, os, re, shutil, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
PLAN = json.load(open(HERE + "/plan.json"))


def summary(d):
    got = {}
    for f in sorted(glob.glob(d + "/**/*.json", recursive=True)):
        r = json.load(open(f))
        got[(r["id"], r["os"])] = r
    want = [(k, o) for k, p in PLAN.items() for o in ("linux", "mac") if (o == "mac" and "mac" in p) or (o == "linux" and (p["types"] or p["tests"] or p["py"] or "rust" in p))]
    bad, out = 0, ["| head | machine | result | part | unit | passed | failed | skipped | seconds | note |", "|---|---|---|---|---|---|---|---|---|---|"]
    for k, o in want:
        r = got.get((k, o))
        rows = r["units"] if r else [{"part": "-", "unit": "-", "result": "UNKNOWN", "note": "the job wrote no result"}]
        for u in rows or [{"part": "-", "unit": "-", "result": "UNKNOWN", "note": "nothing ran"}]:
            bad += u["result"] != "PASS"
            line = [k, o, u["result"], u["part"], u["unit"], u.get("pass", ""), u.get("fail", ""), u.get("skip", ""), u.get("secs", ""), u.get("note", "").replace("|", "/")[:200]]
            out.append("| " + " | ".join(str(x) for x in line) + " |")
    print("\n".join(out))
    print(f"\n{len(want)} jobs, {len(out) - 2} units, {bad} not PASS")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        open(os.environ["GITHUB_STEP_SUMMARY"], "a").write("\n".join(out) + f"\n\n{len(want)} jobs, {len(out) - 2} units, {bad} not PASS\n")
    sys.exit(bad > 0)


if sys.argv[1] == "summary":
    summary(sys.argv[2])

ID, OS = sys.argv[1], sys.argv[2]
P, TREE, SC = PLAN[ID], os.environ["SC_TREE"], os.environ["SC"]
LOGS = f"{SC}/res/logs"
os.makedirs(LOGS, exist_ok=True)
units = []


def run(cmd, name, cwd=TREE, env=None, bound=3600):
    log = f"{LOGS}/{re.sub(r'[^A-Za-z0-9_.-]', '_', name)}.log"
    t = time.time()
    print(f"::group::{name}: {' '.join(cmd)[:300]}", flush=True)
    with open(log, "w") as f:
        try:
            rc = subprocess.run(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT, timeout=bound).returncode
        except subprocess.TimeoutExpired:
            rc = 124
    text = open(log, errors="replace").read()
    print(text[-6000:] if rc else text[-1500:])
    print(f"::endgroup::\nexit {rc}, {time.time() - t:.0f} s: {name}", flush=True)
    return rc, text, round(time.time() - t)


def add(part, unit, rc, secs, passed=None, failed=None, skipped=None, note="", tests=True):
    if tests and not (passed or failed):
        result, note = "UNKNOWN", note or f"exit {rc}, no test ran"
    else:
        result = "PASS" if rc == 0 and not failed else "FAIL"
    u = {"part": part, "unit": unit, "result": result, "secs": secs, "note": note or ("" if rc == 0 else f"exit {rc}")}
    u.update({k: v for k, v in (("pass", passed), ("fail", failed), ("skip", skipped)) if v is not None})
    units.append(u)
    print(json.dumps(u), flush=True)


def bun_env():
    bun = shutil.which("bun")
    ci = open(TREE + "/.github/workflows/ci.yml").read()
    m = re.search(r'^ *OMP_TEST_TIMEOUT: *"?(\d+)"? *$', ci, re.M)
    e = {"PATH": os.path.dirname(bun) + ":/usr/bin:/bin", "HOME": tempfile.mkdtemp(dir=SC, prefix="home."), "OMP_TEST_TIMEOUT": m[1] if m else "30"}
    e.update({k: v for k, v in os.environ.items() if k.startswith(("OMP_TEST_SQL_", "OMP_TEST_REDIS_", "OMP_TEST_POSTGRES_", "PUPPETEER_EXECUTABLE_PATH"))})
    return bun, e


def ts():
    for t in P["tests"]:
        pkg, rest = re.match(r"(packages/[^/]+)/(.*)", t).groups()
        bun, e = bun_env()
        if t.endswith("postgres-left-settings.test.ts") and "OMP_TEST_SQL_POSTGRES_URL" in e:
            e["OMP_TEST_SQL_POSTGRES_URL"] = e["OMP_TEST_SQL_POSTGRES_URL"].replace("//postgres@", "//omp_store@")
        rc, x, s = run([bun, "test", f"--timeout={int(e['OMP_TEST_TIMEOUT']) * 1000}", "--isolate", "./" + rest], t, TREE + "/" + pkg, e, 1500)
        n = {k: int(m[-1]) if (m := re.findall(rf"^ *(\d+) {k}$", x, re.M)) else 0 for k in ("pass", "fail", "skip")}
        fails = re.findall(r"^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$", x, re.M)
        errs = re.findall(r"^error: .*", x, re.M) if rc and not fails else []
        add("tests", t, rc, s, n["pass"], n["fail"], n["skip"], "; ".join((fails or errs)[:6]))
        units[-1]["fails"] = fails


def rust(R):
    pk = [x for p in R["pkgs"] for x in ("-p", p)]
    if not R.get("nolint"):
        rc, x, s = run(["cargo", "fmt", *pk, "--", "--check"], "cargo-fmt")
        add("types", "cargo fmt " + " ".join(R["pkgs"]), rc, s, tests=False)
        rc, x, s = run(["cargo", "clippy", "--locked", *pk, "--no-deps", "--", "-D", "warnings"], "cargo-clippy", bound=5400)
        add("types", "cargo clippy " + " ".join(R["pkgs"]), rc, s, tests=False)
        for f in R.get("features", []):
            rc, x, s = run(["cargo", "clippy", "--locked", "-p", "omp-builtins", "--no-default-features", "--features", f, "--no-deps", "--", "-D", "warnings"], "cargo-clippy-" + f)
            add("types", "cargo clippy omp-builtins with only " + f, rc, s, tests=False)
    if not R["filter"]:
        return
    e = dict(os.environ)
    if OS == "linux":  # as .github/sami-checks/nextest.sh runs them: host.sh made these places
        e.update(TMPDIR="/mnt/sc/tmp-runner", PATH=os.environ["SC_TEST_PATH"] + ":" + os.environ["PATH"], RSYNC_REFERENCE_REQUIRED="1", PI_TEST_STICKY_FIFO=os.environ["SC_STICKY_FIFO"], PI_VFS_TEST_KERNEL="linux")
    e["RUST_BACKTRACE"] = "1"
    rc, x, s = run(["cargo", "nextest", "run", "--locked", *pk, "--no-tests=fail", "--retries=0", "--no-fail-fast", "--status-level=pass", "--final-status-level=fail", "-E", R["filter"]], "cargo-nextest", env=e, bound=6000)
    m = re.findall(r"Summary \[.*?\] +(\d+) tests? run: (\d+) passed.*", x)
    line = (re.findall(r"Summary \[.*", x) or [""])[-1]
    num = lambda w: int(q[1]) if (q := re.search(rf"(\d+) {w}", line)) else 0
    fails = sorted(set(re.findall(r"^\s+(?:FAIL|TIMEOUT|SIG\w+|ABORT) \[.*?\] +(?:\([ \d/]+\) +)?(.*)$", x, re.M)))
    add("tests", "nextest " + " ".join(R["pkgs"]), rc, s, num("passed") if m else 0, num("failed") + num("timed out"), None, "; ".join(fails[:8]))
    units[-1]["fails"] = fails


def py():
    v = SC + "/venv"
    subprocess.run([sys.executable, "-m", "venv", v], check=True)
    rc, x, s = run([v + "/bin/pip", "install", "-q", "-e", "sdk/python/omp-rpc", "-e", "python/robomp[dev]"], "pip-install")
    for d in ("python/robomp", "sdk/python/omp-rpc"):
        for a in (["check"], ["format", "--check"]):
            rc, x, s = run([v + "/bin/ruff", *a, "."], f"ruff-{a[0]}-{d}", TREE + "/" + d)
            add("types", f"ruff {' '.join(a)} {d}", rc, s, tests=False)
        rc, x, s = run([v + "/bin/python", "-m", "pytest", "-q", "-rs", "tests"], f"pytest-{d}", TREE + "/" + d, bound=2400)
        num = lambda w: int(q[-1]) if (q := re.findall(rf"(\d+) {w}", x)) else 0
        fails = re.findall(r"^(?:FAILED|ERROR) (\S+)", x, re.M)
        add("tests", f"pytest {d}", rc, s, num("passed"), num("failed") + num("errors?"), num("skipped"), "; ".join(fails[:8]))
        units[-1]["fails"] = fails


head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=TREE, capture_output=True, text=True).stdout.strip()
if head != P["head"]:
    sys.exit(f"::error::the tree is {head}, not {P['head']}")
if "swap" in P:
    f, a, b = P["swap"]
    t = open(f"{TREE}/{f}").read()
    assert t.count(a) == 1, "the repair to take out is not there once"
    open(f"{TREE}/{f}", "w").write(t.replace(a, b))
if "from" in P:
    subprocess.run(["git", "fetch", "-q", "--depth=1", "origin", P["from"]], cwd=TREE, check=True)
    subprocess.run(["git", "checkout", "-q", P["from"], "--", *P["paths"]], cwd=TREE, check=True)
try:
    if OS == "mac":
        rust(P["mac"])
    else:
        if P["types"]:
            rc, x, s = run(["bun", "run", "check:ts"], "check-ts", bound=3000)
            add("types", "bun run check:ts", rc, s, note="; ".join(re.findall(r".*error TS\d+.*", x)[:3]), tests=False)
        if P["py"]:
            py()
        if "rust" in P:
            rust(P["rust"])
        ts()
finally:
    if "must_fail" in P:  # a control: its own test must fail, for the behaviour and not for a build error
        t = [u for u in units if u["part"] == "tests"]
        ok = len(t) == 1 and t[0].get("fail", 0) > 0 and any(P["must_fail"] in f for f in t[0].get("fails", []))
        units[:] = [{"part": "control", "unit": "without the repair its own test fails", "result": "PASS" if ok else "FAIL", "secs": 0, "note": f"failed: {t[0].get('fail', 0) if t else '-'}, passed: {t[0].get('pass', 0) if t else '-'}; " + "; ".join(t[0].get("fails", [])[:4] if t else [])}]
    json.dump({"id": ID, "os": OS, "head": head, "units": units}, open(f"{SC}/res/{ID}-{OS}.json", "w"), indent=1)
    print("\nRESULT", ID, OS)
    for u in units:
        print(" ", u["result"], u["part"], u["unit"], {k: u[k] for k in ("pass", "fail", "skip") if k in u}, u["note"][:300])
sys.exit(not units or any(u["result"] != "PASS" for u in units))
