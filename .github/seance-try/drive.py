"""One try of a consult from outside. usage: python3 -I drive.py WORKDIR (new, empty)"""
import glob, hashlib, json, os, subprocess, sys, time

W = os.path.abspath(sys.argv[1])
HERE = os.path.dirname(os.path.abspath(__file__))
NEW = json.loads(os.environ.get("TRY_NEW", '["/work/infra-8609/line-tester/subject9/line-bin/omp-v19.4.8-sami.20261229-002634-linux-x64/bin/omp"]'))
OLD = [os.environ.get("TRY_OLD", "/work/.tmp/rel.11UY/x/omp-v18.18.6-sami.20261226-233647-linux-x64/bin/omp")]
for d in ("home/.omp/agent", "tmp", "proj", "log", "src-old", "src-new", "consults"):
    os.makedirs(f"{W}/{d}")
server = subprocess.Popen(["python3", "-I", f"{HERE}/server.py", f"{W}/port", f"{W}/log"])
while not os.path.exists(f"{W}/port"):
    time.sleep(0.1)
PORT = open(f"{W}/port").read()
open(f"{W}/home/.omp/agent/models.yml", "w").write(f"""providers:
  fake:
    baseUrl: http://127.0.0.1:{PORT}/v1
    apiKey: none-needed
    api: openai-completions
    models:
      - id: scripted
        name: Scripted
        contextWindow: 200000
        maxTokens: 8000
""")
ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": f"{W}/home", "TMPDIR": f"{W}/tmp", "TERM": "dumb", "OMP_SKIP_SETUP": "1"}


def omp(binary, *args):
    before = len(os.listdir(f"{W}/log"))
    r = subprocess.run([*binary, *args], cwd=f"{W}/proj", env=ENV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
    asked = sorted(os.listdir(f"{W}/log"))[before:]
    return r, [json.load(open(f"{W}/log/{a}")) for a in asked]


def snap(d):
    out = {}
    for p in sorted(glob.glob(f"{d}/**", recursive=True)):
        st = os.stat(p)
        out[os.path.relpath(p, d)] = "dir" if os.path.isdir(p) else (st.st_size, hashlib.sha256(open(p, "rb").read()).hexdigest()[:16], st.st_mtime_ns)
    return out


def show(title, r, reqs):
    print(f"\n### {title}: exit {r.returncode}, {len(reqs)} request(s)")
    print("  stdout:", r.stdout.strip()[-400:].replace("\n", "\n          "))
    if r.stderr.strip():
        print("  stderr:", r.stderr.strip()[-500:].replace("\n", "\n          "))


def header(p):
    for line in open(p):
        e = json.loads(line)
        if e.get("type") == "session":
            return e


MODEL = ["--model", "fake/scripted"]
READONLY = ["--no-tools", "--tools", "read,grep,glob", "--no-skills", "--no-rules", "--no-context-files", "--no-title"]
BIG = '[[CALL bash {"command":"seq 1 60000","i":"big output"}]]'
try:
    for name, binary in (("old", OLD), ("new", NEW)):
        src = f"{W}/src-{name}"
        r, q = omp(binary, *MODEL, "--session-dir", src, "--auto-approve", "-p", f"REMEMBER the code word. {BIG}")
        show(f"make the source with the {name} program", r, q)
        files = glob.glob(f"{src}/*.jsonl")
        assert len(files) == 1, files
        source = files[0]
        first = snap(src)
        print("  source files:", {k: v if v == "dir" else v[0] for k, v in first.items()})
        ask = (f'ASK what was the code word? [[CALL read {{"path":"artifact://0:1-3","i":"artifact"}}]] '
               f'[[CALL bash {{"command":"echo x >> {source}","i":"forbidden"}}]] [[CALL write {{"path":"{source}","content":"x","i":"forbidden"}}]]')
        out = f"{W}/consults/{name}"
        r, q = omp(NEW, *MODEL, "--fork", source, "--session-dir", out, *READONLY, "-p", ask)
        show(f"consult of the {name} source: new program, --fork", r, q)
        if q:
            print("  tools offered:", [t["function"]["name"] for t in q[0].get("tools", [])])
            print("  roles sent:", [m["role"] for m in q[0]["messages"]])
            for m in q[-1]["messages"]:
                if m["role"] == "tool":
                    t = m["content"] if isinstance(m["content"], str) else json.dumps(m["content"])
                    print("  tool result:", t[:170].replace("\n", " / "))
        made = glob.glob(f"{out}/*.jsonl")
        print("  copy:", [os.path.basename(p) for p in made], "id", [header(p)["id"] for p in made], "source id", header(source)["id"])
        print("  copy's files:", {k: v if v == "dir" else v[0] for k, v in snap(out).items()})
        print("  SOURCE UNCHANGED (names, sizes, sha256, times):", snap(src) == first)
        # The control: the comparison must see a change where one happens.
        r, q = omp(NEW, *MODEL, "--resume", source, "--session-dir", src, *READONLY, "-p", "ASK again")
        show(f"control, --resume of the {name} source", r, q)
        print("  source unchanged:", snap(src) == first)
    r, q = omp(NEW, *MODEL, "--fork", source, "--no-session", *READONLY, "-p", "ASK")
    show("--fork with --no-session", r, q)
    missing = f"{W}/src-new/nothing.jsonl"
    r, q = omp(NEW, *MODEL, "--fork", missing, "--session-dir", f"{W}/consults/x", *READONLY, "-p", "ASK")
    show("--fork of a file that is not there", r, q)
    r, q = omp(NEW, "--fork", source, "--session-dir", f"{W}/consults/m", *READONLY, "-p", "ASK which model")
    show("--fork without --model", r, q)
    print("  model asked:", [x.get("model") for x in q])
finally:
    server.kill()
    server.wait()
