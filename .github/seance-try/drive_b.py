"""Way (b): an extension gives a subagent the old conversation; beside it the published consult.
usage: python3 -I drive_b.py WORKDIR (new, empty)"""
import glob, hashlib, json, os, subprocess, sys, time

W = os.path.abspath(sys.argv[1])
HERE = os.path.dirname(os.path.abspath(__file__))
NEW = json.loads(os.environ.get("TRY_NEW", '["/work/infra-8609/line-tester/subject9/line-bin/omp-v19.4.8-sami.20261229-002634-linux-x64/bin/omp"]'))
OLD = [os.environ.get("TRY_OLD", "/work/.tmp/rel.11UY/x/omp-v18.18.6-sami.20261226-233647-linux-x64/bin/omp")]
for d in ("home/.omp/agent", "tmp", "proj", "log", "source", "source-new"):
    os.makedirs(f"{W}/{d}")
server = subprocess.Popen(["python3", "-I", f"{HERE}/server.py", f"{W}/port", f"{W}/log"])
while not os.path.exists(f"{W}/port"):
    time.sleep(0.1)
PORT = open(f"{W}/port").read()
model = lambda i: f"      - id: {i}\n        name: {i}\n        contextWindow: 200000\n        maxTokens: 8000\n"
open(f"{W}/home/.omp/agent/models.yml", "w").write(f"""providers:
  fake:
    baseUrl: http://127.0.0.1:{PORT}/v1
    apiKey: none-needed
    api: openai-completions
    models:
{model("source-model")}{model("caller-model")}""")
ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": f"{W}/home", "TMPDIR": f"{W}/tmp", "TERM": "dumb", "OMP_SKIP_SETUP": "1"}


def omp(binary, *args):
    before = len(os.listdir(f"{W}/log"))
    r = subprocess.run([*binary, *args], cwd=f"{W}/proj", env=ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=150)
    asked = sorted(os.listdir(f"{W}/log"))[before:]
    print(f"\n### exit {r.returncode}, {len(asked)} request(s); stdout: {r.stdout.strip()[-300:]!r}; stderr: {r.stderr.strip()[-400:]!r}")
    return [json.load(open(f"{W}/log/{a}")) for a in asked]


def text(m):
    c = m.get("content")
    return c if isinstance(c, str) else "".join(p.get("text", "") for p in c or [] if isinstance(p, dict))


def snap():
    return {p: (os.stat(p).st_size, os.stat(p).st_mtime_ns, os.path.isfile(p) and hashlib.sha256(open(p, "rb").read()).hexdigest()) for p in sorted(glob.glob(f"{W}/source*/**", recursive=True))}


def brief(m):
    calls = [c["function"]["name"] + " " + c["function"]["arguments"][:60] for c in m.get("tool_calls") or []]
    return f"{m['role']:9} {text(m)[:110]!r} {calls or ''}"


try:
    omp(OLD, "--model", "fake/source-model", "--session-dir", f"{W}/source", "--auto-approve", "-p",
        'REMEMBER the code word. [[CALL bash {"command":"seq 1 60000","i":"big output"}]]')
    source = glob.glob(f"{W}/source/*.jsonl")[0]
    omp(NEW, "--model", "fake/source-model", "--session-dir", f"{W}/source-new", "--auto-approve", "-p",
        'REMEMBER the code word. [[CALL bash {"command":"seq 1 60000","i":"big output"}]]')
    source_new = glob.glob(f"{W}/source-new/*.jsonl")[0]
    spill = os.path.basename(glob.glob(f"{source_new[:-6]}/local/*.log")[0])
    first = snap()
    kids = {}
    ext = ["-e", f"{HERE}/ext"]
    for name, binary, extra, source, link in (("published", OLD, [], source, "artifact://0"), ("extension", NEW, ext, source, "artifact://0"), ("extension-newsource", NEW, ext, source_new, f"local://{spill}")):
        inner = f'<<CALL read {{"path":"{link}:1-3","i":"stored output"}}>> <<CALL bash {{"command":"echo x","i":"forbidden"}}>>'
        item = {"agent": "seance", "task": f"ASK what was the code word? {inner}", "solutionSpace": "one fact"}
        if name == "published":
            item["sourceSession"] = source
        else:
            item["task"] = f"sourceSession: {source}\n" + item["task"]
        call = json.dumps({"context": "consult", "tasks": [item], "i": "ask"})
        print(f"\n================ {name}")
        q = omp(binary, *extra, "--model", "fake/caller-model", "--session-dir", f"{W}/caller-{name}", "--auto-approve", "-p", f'[[CALL task {call}]] [[CALL wait {{"i":"wait for it"}}]]')
        kid = [x for x in q if any("ASK what was" in text(m) and "[[CALL task" not in text(m) for m in x["messages"] if m["role"] == "user")]
        for x in q:
            print("  request:", x["model"], [t["function"]["name"] for t in x.get("tools", [])][:12], len(x["messages"]), "messages", "(child)" if x in kid else "")
        if kid:
            kids[name] = kid[0]
            for m in kid[0]["messages"]:
                print("    ", brief(m))
            for m in kid[-1]["messages"][len(kid[0]["messages"]):]:
                print("     +", brief(m))
        for m in q[-1]["messages"]:
            if m["role"] == "tool":
                print("  what the caller got:", text(m)[:700].replace("\n", " / "))
        print("  SOURCE UNCHANGED:", snap() == first)
        for p in glob.glob(f"{W}/caller-{name}/**", recursive=True):
            if os.path.isfile(p):
                print("  file:", os.path.relpath(p, W), os.path.getsize(p))
    if "published" in kids and "extension" in kids:
        old = {n: [(m["role"], text(m), json.dumps(m.get("tool_calls"))) for m in k["messages"] if m["role"] != "system"] for n, k in kids.items()}
        n = 0
        for a, b in zip(old["published"], old["extension"]):
            if a != b:
                break
            n += 1
        for name in kids:
            print(name, "system prompt", sum(len(text(m)) for m in kids[name]["messages"] if m["role"] == "system"), "characters; effort", kids[name].get("reasoning_effort"))
        print(f"\nleading messages that are the same in both children: {n} of {len(old['published'])} (published), {len(old['extension'])} (extension)")
    # A missing source must be refused, not answered.
    call = json.dumps({"context": "c", "tasks": [{"agent": "seance", "task": "sourceSession: /nowhere/x.jsonl\nASK what", "solutionSpace": "x"}], "i": "ask"})
    print("\n================ extension, source that is not there")
    q = omp(NEW, "-e", f"{HERE}/ext", "--model", "fake/caller-model", "--session-dir", f"{W}/caller-missing", "--auto-approve", "-p", f"[[CALL task {call}]]")
    for m in q[-1]["messages"]:
        if m["role"] == "tool":
            print("  what the caller got:", text(m)[:400].replace("\n", " / "))
finally:
    server.kill()
    server.wait()
