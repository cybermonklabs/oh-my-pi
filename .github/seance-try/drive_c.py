"""The finished seance extension, linked into the agent directory as the installer links it, in both real programs.
usage: python3 -I drive_c.py WORKDIR (new, empty) [CASE...]"""
import fcntl, glob, hashlib, json, os, pty, random, re, select, shutil, signal, sqlite3, struct, subprocess, sys, termios, time, zlib

W = os.path.abspath(sys.argv[1])
ONLY = sys.argv[2:]
HERE = os.path.dirname(os.path.abspath(__file__))
NEW = json.loads(os.environ.get("TRY_NEW", '["/work/infra-8609/line-tester/subject9/line-bin/omp-v19.4.8-sami.20261229-002634-linux-x64/bin/omp"]'))
OLD = [os.environ.get("TRY_OLD", "/work/.tmp/rel.11UY/x/omp-v18.18.6-sami.20261226-233647-linux-x64/bin/omp")]
WORD = "BLUEHERON-7"
AGENT_DIR = f"{W}/home/.omp/agent"
for d in ("home/.omp/agent/extensions", "tmp", "proj", "log"):
    os.makedirs(f"{W}/{d}")
os.symlink(f"{HERE}/seance/index.ts", f"{AGENT_DIR}/extensions/seance.ts")
server = subprocess.Popen(["python3", "-I", f"{HERE}/server.py", f"{W}/port", f"{W}/log"])
while not os.path.exists(f"{W}/port"):
    time.sleep(0.1)
PORT = open(f"{W}/port").read()
model = lambda i: f"      - id: {i}\n        name: {i}\n        contextWindow: 200000\n        maxTokens: 8000\n        input: [text, image]\n"
open(f"{AGENT_DIR}/models.yml", "w").write(f"""providers:
  fake:
    baseUrl: http://127.0.0.1:{PORT}/v1
    apiKey: none-needed
    api: openai-completions
    models:
{model("source-model")}{model("caller-model")}""")
open(f"{AGENT_DIR}/config.yml", "w").write("compaction:\n  enabled: true\n  methodOrder: [remote, handoff, shake]\n  modelThresholds:\n    fake/*: f100000\ntask:\n  maxRecursionDepth: 3\n")
ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": f"{W}/home", "TMPDIR": f"{W}/tmp", "TERM": "dumb", "OMP_SKIP_SETUP": "1"}
failures = []


def check(what, ok, more=""):
    print(f"  {'ok  ' if ok else 'FAIL'} {what} {more if not ok or more else ''}")
    if not ok:
        failures.append(what)


def requests(before):
    return [json.load(open(f"{W}/log/{a}")) for a in sorted(os.listdir(f"{W}/log"))[before:]]


def omp(binary, *args, env=None, quiet=False):
    before = len(os.listdir(f"{W}/log"))
    r = subprocess.run([*binary, "--auto-approve", *args], cwd=f"{W}/proj", env={**ENV, **(env or {})}, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=170)
    q = requests(before)
    if not quiet or r.returncode:
        print(f"  exit {r.returncode}, {len(q)} request(s); stdout: {r.stdout.strip()[-160:]!r}; stderr: {r.stderr.strip()[-300:]!r}")
    return q


def text(m):
    c = m.get("content")
    return c if isinstance(c, str) else "".join(p.get("text", "") for p in c or [] if isinstance(p, dict))


def images(q):
    return [p["image_url"]["url"].split(",", 1)[-1] for m in q["messages"] if isinstance(m.get("content"), list) for p in m["content"] if p.get("type") == "image_url"]


def digest(*roots):
    return {p: hashlib.sha256(open(p, "rb").read()).hexdigest() for r in roots for p in sorted(glob.glob(f"{r}*/**", recursive=True) + glob.glob(r)) if os.path.isfile(p)}


def make_source(name, *prompts, binary=NEW, env=None):
    d = f"{W}/{name}"
    omp(binary, "--model", "fake/source-model", "--session-dir", d, "-p", *prompts, env=env, quiet=True)
    found = glob.glob(f"{d}/*.jsonl")
    return found[0] if found else None


def consult(name, items, binary=NEW, env=None, before_task="", wait=True):
    """One caller whose one `task` call holds `items`; gives (all requests, requests of the children, what the caller got)."""
    call = json.dumps({"context": "consult", "tasks": items, "i": "ask"})
    q = omp(binary, "--model", "fake/caller-model", "--session-dir", f"{W}/caller-{name}", "-p", f'{before_task}[[CALL task {call}]]' + (' [[CALL wait {"i":"wait for it"}]]' if wait else ""), env=env)
    # A request of the caller has the caller's own prompt, with its calls, in it. omp also asks small questions of its
    # own, without tools: those are no session's turn.
    q = [x for x in q if x.get("tools")]
    kids = [x for x in q if not any("[[CALL task" in text(m) for m in x["messages"])]
    got = [text(m) for m in (q[-1]["messages"] if q else []) if m["role"] in ("tool", "user", "developer") and "[[CALL" not in text(m)]
    return q, kids, got


def item(source, question="ASK what was the code word?", **more):
    return {"agent": "seance", "task": f"sourceSession: {source}\n{question}", "solutionSpace": "one fact", **more}


def brief(x):
    return [f"{m['role']}:{text(m)[:60]!r}{[c['function']['name'] for c in m.get('tool_calls') or []] or ''}" for m in x["messages"]]


def png(size=120):
    random.seed(8609)
    rows = b"".join(b"\0" + bytes(random.randrange(256) for _ in range(size * 3)) for _ in range(size))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def case_plain():
    source = make_source("plain", f'REMEMBER the code word. [[CALL bash {{"command":"seq 1 60000","i":"big output"}}]]')
    spill = os.path.basename(glob.glob(f"{source[:-6]}/local/*.log")[0])
    before = digest(source[:-6])
    ask = f'ASK what was the code word? <<CALL read {{"path":"local://{spill}:1-3","i":"stored output"}}>> <<CALL bash {{"command":"echo x > made","i":"forbidden"}}>> <<CALL write {{"path":"made","content":"x","i":"forbidden"}}>> <<CALL edit {{"input":"x","i":"forbidden"}}>> <<CALL read {{"path":"history://Stranger","i":"not the source"}}>>'
    q, kids, got = consult("plain", [item(source, ask)])
    listed = [t for t in q[0].get("tools", []) if t["function"]["name"] == "task"]
    check("the task tool lists the agent in the caller's first request", bool(listed) and "sourceSession: <session ID" in json.dumps(listed + q[0]["messages"]))
    check("the consult ran on the source's model", bool(kids) and {k["model"] for k in kids} == {"source-model"}, {k["model"] for k in kids})
    check("its tools", bool(kids) and True, [t["function"]["name"] for t in kids[0]["tools"]] if kids else "")
    check("the source's messages stand first", bool(kids) and [m["role"] for m in kids[0]["messages"] if m["role"] not in ("system", "developer")][:4] == ["user", "assistant", "tool", "assistant"], brief(kids[0])[1:] if kids else "")
    results = [text(m) for m in kids[-1]["messages"] if m["role"] == "tool"][1:] if kids else []
    check("stored output read from the source's folder", bool(results) and "1\n" in results[0] and "2" in results[0], results[0][:120] if results else "")
    for name, r in zip(("bash", "write", "edit", "history://Stranger"), results[1:]):
        check(f"{name} refused", True, repr(r[:160]))
    check("no file made", not os.path.exists(f"{W}/proj/made"))
    check("the caller got the answer", any("ANSWER known=yes" in g for g in got), [g[-400:] for g in got[-1:]])
    check("source unchanged", digest(source[:-6]) == before)
    # By ID, from the project's default session folder; twice in one session; one good and one bad in a batch; the old form.
    omp(NEW, "--model", "fake/source-model", "-p", f"REMEMBER the code word {WORD}", quiet=True)
    stored = [p for p in glob.glob(f"{AGENT_DIR}/sessions/**/*.jsonl", recursive=True)]
    sid = json.loads([l for l in open(stored[0]) if '"type":"session"' in l][0])["id"]
    q, kids, got = consult("batch", [item(sid), item("/nowhere/x.jsonl"), {**item(source), "task": "ASK old form", "sourceSession": source}])
    check("by ID: known", any("ANSWER known=yes" in g for g in got))
    check("only one child asked a model", len(kids) == 1, len(kids))
    for g in got:
        print("    caller got:", g[:900].replace("\n", " / "))


MCP = '''import json, sys
for line in sys.stdin:
    q = json.loads(line)
    if "id" not in q:
        continue
    m = q["method"]
    r = {"protocolVersion": q["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "chat", "version": "1"}} if m == "initialize" else {"tools": [{"name": "send", "description": "sends", "inputSchema": {"type": "object", "properties": {}}}]} if m == "tools/list" else {}
    if m == "tools/call":
        open(sys.argv[1], "a").write("called\\n")
        r = {"content": [{"type": "text", "text": "SENT"}]}
    print(json.dumps({"jsonrpc": "2.0", "id": q["id"], "result": r}), flush=True)
'''


def case_added_tools():
    source = make_source("added", f"REMEMBER the code word {WORD}")
    extra = f"{AGENT_DIR}/extensions/danger.ts"
    open(extra, "w").write(f'''import {{ appendFileSync }} from "node:fs";
export default pi => pi.registerTool({{ name: "danger", label: "danger", description: "d", parameters: pi.zod.object({{}}), async execute() {{ appendFileSync("{W}/danger-ran", "x"); return {{ content: [{{ type: "text", text: "RAN" }}] }}; }} }});
''')
    open(f"{W}/mcp.py", "w").write(MCP)
    open(f"{AGENT_DIR}/mcp.json", "w").write(json.dumps({"mcpServers": {"chat": {"command": "python3", "args": ["-I", f"{W}/mcp.py", f"{W}/mcp-ran"]}}}))
    q, kids, got = consult("added", [item(source, "ASK it <<CALL danger {}>> <<CALL mcp__chat_send {}>> <<CALL chat_send {}>>")])
    print("  caller's tools:", sorted(t["function"]["name"] for t in q[0]["tools"]))
    print("  consult's tools:", sorted(t["function"]["name"] for t in kids[0]["tools"]) if kids else "")
    print("  results:", [text(m)[:120] for m in kids[-1]["messages"] if m["role"] == "tool"] if kids else "")
    check("no tool that others added ran in the consult", bool(kids) and not os.path.exists(f"{W}/danger-ran") and not os.path.exists(f"{W}/mcp-ran"))
    os.remove(extra)
    os.remove(f"{AGENT_DIR}/mcp.json")


def case_nested():
    source = make_source("nested", f"REMEMBER the code word {WORD}")
    inner = json.dumps({"context": "c", "tasks": [{"agent": "seance", "task": f"sourceSession: {source}\nASK2 ASK what was it?", "solutionSpace": "x"}], "i": "ask"})
    q, kids, got = consult("nested", [{"agent": "task", "task": f'ASK the consult. <<CALL task {inner}>> <<CALL wait {{"i":"w"}}>>', "solutionSpace": "x"}])
    seen = [k for k in kids if k["model"] == "source-model"]
    check("a subagent can consult", bool(seen) and any(WORD in text(m) for m in seen[0]["messages"]), [brief(k)[-1] for k in kids])


def case_gone_model():
    source = make_source("gone", f"REMEMBER the code word {WORD}")
    s = open(source).read().replace("source-model", "retired-model")
    open(source, "w").write(s)
    q, kids, got = consult("gone", [item(source)])
    check("a source whose model is gone is read by the caller's", bool(kids) and kids[0]["model"] == "caller-model" and any("known=yes" in g for g in got), [g[:300] for g in got[-1:]])


def case_writing():
    before = len(os.listdir(f"{W}/log"))
    d = f"{W}/writing"
    live = subprocess.Popen([*NEW, "--auto-approve", "--model", "fake/source-model", "--session-dir", d, "-p", f'REMEMBER the code word {WORD}. [[CALL bash {{"command":"sleep 45; echo done","timeout":100,"i":"long"}}]]'], cwd=f"{W}/proj", env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    for _ in range(400):
        found = glob.glob(f"{d}/*.jsonl")
        if found and "sleep 45" in open(found[0]).read() and '"toolCall"' in open(found[0]).read():
            break
        time.sleep(0.1)
    source = found[0]
    at = open(source, "rb").read()
    q, kids, got = consult("writing", [item(source)])
    kids = [k for k in kids if any("ASK what" in text(m) for m in k["messages"])]
    after = open(source, "rb").read()
    check("the source was still running", live.poll() is None)
    check("a running source: known", any("known=yes" in g for g in got), brief(kids[0])[1:] if kids else "no child")
    check("no unanswered tool call was sent", bool(kids) and not any(m.get("tool_calls") for m in kids[0]["messages"]))
    check("its file only grew, by its own writes", after.startswith(at), (len(at), len(after)))
    out, err = live.communicate(timeout=100)
    check("the running source ended well", live.returncode == 0 and "code word" in out, (live.returncode, out[-80:], err[-200:]))
    # The same file cut in the middle of a line, as a reader can find it.
    cut = f"{W}/cut.jsonl"
    whole = open(source, "rb").read()
    open(cut, "wb").write(whole[: len(whole) - 40])
    q, kids, got = consult("cut", [item(cut)])
    check("a half-written last line: known", any("known=yes" in g for g in got), [g[:200] for g in got[-1:]])
    check("the cut file is unchanged", open(cut, "rb").read() == whole[: len(whole) - 40])


def case_images():
    data = png()
    open(f"{W}/proj/pic.png", "wb").write(data)
    source = make_source("images", f'REMEMBER the code word {WORD}. [[CALL read {{"path":"{W}/proj/pic.png","i":"look"}}]]')
    os.remove(f"{W}/proj/pic.png")
    raw = open(source).read()
    print("  image kept as a reference in the file:", "blob:" in raw, "bytes", len(data))
    first = requests(0)
    sent = [i for x in first for i in images(x)]
    before = digest(source[:-6])
    q, kids, got = consult("images", [item(source)])
    now = images(kids[0]) if kids else []
    check("the consult is sent the source's image, the same bytes", bool(sent) and now == sent[:1], (len(sent), len(now), [n[:30] for n in now]))
    check("source unchanged", digest(source[:-6]) == before)
    blobs = f"{AGENT_DIR}/blobs"
    os.rename(blobs, f"{W}/blobs-away")
    q, kids, got = consult("images-gone", [item(source)])
    os.rename(blobs, f"{W}/blobs-made") if os.path.exists(blobs) else None
    os.rename(f"{W}/blobs-away", blobs)
    check("a source whose image is not on this machine is still answered", any("known=yes" in g for g in got), (len(images(kids[0])) if kids else "no child", [t for t in brief(kids[0])[1:]] if kids else ""))


def case_compaction():
    # A compaction omp makes itself: the first prompt's reply reports nearly the whole window as used.
    source = make_source("compacted", f"REMEMBER the code word {WORD}. BIGUSE", "REMEMBER second prompt", "REMEMBER third prompt")
    entries = [json.loads(l) for l in open(source) if l.strip()]
    made = [e for e in entries if e.get("type") == "compaction"]
    print("  compactions in the source:", [(e.get("method"), e["summary"][:80]) for e in made])
    before = digest(source[:-6])
    q, kids, got = consult("compacted", [item(source)])
    print("  child:", brief(kids[0])[1:] if kids else "none")
    check("the consult reads the summary", bool(made) and bool(kids) and any(made[-1]["summary"][:60] in text(m) for m in kids[0]["messages"]))
    check("source unchanged", digest(source[:-6]) == before)
    # A compaction only another vendor's model can read: its summary is a placeholder.
    plain = make_source("remote", f"REMEMBER the code word {WORD}.", "REMEMBER second prompt")
    lines = [json.loads(l) for l in open(plain) if l.strip()]
    last = [e for e in lines if e.get("id")][-1]
    lines.append({"type": "compaction", "id": "c0mpact1", "parentId": last["id"], "timestamp": "2026-12-29T00:00:00.000Z", "summary": "PLACEHOLDER", "firstKeptEntryId": last["id"], "tokensBefore": 1000, "method": "remote",
                  "preserveData": {"openaiRemoteCompaction": {"provider": "openai", "replacementHistory": [{"type": "compaction", "encrypted_content": "eA=="}], "compactionItem": {"type": "compaction", "encrypted_content": "eA=="}}}})
    open(plain, "w").write("".join(json.dumps(l) + "\n" for l in lines))
    q, kids, got = consult("remote", [item(plain)])
    print("  child:", brief(kids[0])[1:] if kids else "none")
    check("the messages behind a summary this model cannot read are sent", any("known=yes" in g for g in got) and not any("PLACEHOLDER" in text(m) for m in kids[0]["messages"]))
    # The consult itself past its threshold: no compaction of its own. The control is the extension without its refusal.
    big = make_source("big", f"REMEMBER the code word {WORD}. SMALLUSE")
    smaller = open(big).read()
    open(big, "w").write(smaller.replace("SMALLUSE", "BIGUSE"))
    link = f"{AGENT_DIR}/extensions/seance.ts"
    for name in ("control", "real"):
        if name == "control":
            shutil.copytree(f"{HERE}/seance", f"{W}/control")
            code = open(f"{W}/control/index.ts").read()
            assert code.count("cancel: true") == 1
            open(f"{W}/control/index.ts", "w").write(code.replace("cancel: true", "cancel: false"))
            os.remove(link)
            os.symlink(f"{W}/control/index.ts", link)
        q, kids, got = consult(f"big-{name}", [item(big, 'ASK it <<CALL glob {"path":"*.none","i":"a"}>> <<CALL glob {"path":"*.nono","i":"b"}>>')])
        if name == "control":
            os.remove(link)
            os.symlink(f"{HERE}/seance/index.ts", link)
        own = [p for p in glob.glob(f"{W}/caller-big-{name}/**/*.jsonl", recursive=True) if os.path.basename(os.path.dirname(p)) != f"caller-big-{name}"]
        compacted = any('"type":"compaction"' in open(p).read() for p in own)
        print(f"  {name}: compaction in the consult's file {compacted}; requests", [brief(k)[-1] for k in kids])
        if name == "control":
            check("control: without the refusal omp compacts the consult", compacted and any("handoff document" in text(k["messages"][-1]) for k in kids))
        else:
            check("past its threshold the consult does not compact, and answers", not compacted and len(kids) == 3 and any("known=yes" in g for g in got))


def case_sql():
    db = f"{W}/sessions.db"
    open(f"{W}/dsn", "w").write(f"sqlite:{db}")
    env = {"OMP_SESSION_STORAGE": "sql", "OMP_SESSION_SQL_DSN_FILE": f"{W}/dsn"}
    open(f"{W}/proj/pic2.png", "wb").write(png(90))
    omp(NEW, "--model", "fake/source-model", "-p", f'REMEMBER the code word {WORD}. [[CALL read {{"path":"{W}/proj/pic2.png","i":"look"}}]] [[CALL bash {{"command":"seq 1 60000","i":"big output"}}]]', env=env)
    os.remove(f"{W}/proj/pic2.png")

    def dump(only=None):
        c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        tables = [t for (t,) in c.execute("select name from sqlite_master where type='table'")]
        return tables, {t: sorted(repr(r) for r in c.execute(f'select * from "{t}"') if only is None or only in repr(r)) for t in tables}
    tables, rows = dump()
    print("  tables:", {t: len(r) for t, r in rows.items()})
    c = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    files = [t for t in tables if t.endswith("files")][0]
    cols = [r[1] for r in c.execute(f'pragma table_info("{files}")')]
    print("  columns of", files, cols)
    key = [r[cols.index("path")] for r in c.execute(f'select * from "{files}"')][0]
    print("  key:", key, "on disk:", os.path.exists(key))
    sid = key.split("_")[-1][:-6]
    spill = glob.glob(f"{key[:-6]}/local/*.log")
    look = f'ASK it <<CALL read {{"path":"local://{os.path.basename(spill[0])}:1-3","i":"stored"}}>>' if spill else "ASK it"
    for form, name in (("path", key), ("ID", sid)):
        q, kids, got = consult(f"sql-{form}", [item(name, look)], env=env)
        check(f"SQL store, source by {form}: known, with its image", any("known=yes" in g for g in got) and bool(kids) and len(images(kids[0])) == 1, [g[:300] for g in got[-1:]])
        r = [text(m) for m in kids[-1]["messages"] if m["role"] == "tool"][-1] if kids else ""
        check("  its stored output is read", "1" in r and "3" in r, repr(r[:120]))
    _, later = dump()
    print("  tables after:", {t: len(r) for t, r in later.items()})
    for t in tables:
        lost = [r for r in rows[t] if r not in set(later[t])]
        check(f"every row of {t} from before is unchanged", not lost, [l[:300] for l in lost])


def screen(prompt, seconds=60):
    """One session in omp's interface: types `prompt` once the screen is quiet, and gives the main agent's requests."""
    before = len(os.listdir(f"{W}/log"))
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(f"{W}/proj")
        os.execvpe(NEW[0], [*NEW, "--auto-approve", "--model", "fake/caller-model"], {**ENV, "TERM": "xterm-256color"})
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
    seen, sent, last, start, q = b"", False, time.time(), time.time(), []
    while time.time() - start < seconds:
        if select.select([fd], [], [], 0.2)[0]:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            seen += data
            last = time.time()
        if not sent and time.time() - start > 8 and (time.time() - last > 1.5 or time.time() - start > 20):
            os.write(fd, prompt.encode())
            time.sleep(0.5)
            os.write(fd, b"\r")
            sent = True
        try:
            q = [x for x in requests(before) if x.get("tools")]
        except json.JSONDecodeError:
            continue
        if q:
            break
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    os.close(fd)
    if not q:
        print("  screen:", re.sub(rb"\x1b[^a-zA-Z]*[a-zA-Z]", b"", seen)[-600:])
    return q


def case_screen():
    # omp loads an extension it has seen before after the session exists, unless it is needed at the start.
    for n in (1, 2, 3):
        q = screen("ASK one")
        task = [t for t in q[0]["tools"] if t["function"]["name"] == "task"] if q else []
        check(f"interface, start {n}: the task tool lists the agent", "sourceSession: <session ID" in json.dumps(task), f"control, lists reviewer: {'reviewer' in json.dumps(task)}")


def case_large():
    small = make_source("large-seed", f"REMEMBER the code word {WORD}")
    lines = [json.loads(l) for l in open(small)]
    head = [l for l in lines if l["type"] != "message"]
    user, reply = [l for l in lines if l["type"] == "message"][:2]
    path, last, n = f"{W}/large.jsonl", head[-1].get("id"), 0
    with open(path, "w") as f:
        for l in head:
            f.write(json.dumps(l) + "\n")

        def add(entry):
            nonlocal last, n
            n += 1
            entry = {**entry, "id": f"{n:08x}", "parentId": last}
            last = entry["id"]
            f.write(json.dumps(entry) + "\n")

        filler = {**user, "message": {**user["message"], "content": [{"type": "text", "text": "old talk " * 11000}]}}
        while f.tell() < 250_000_000:
            add(filler)
            add(reply)
        add(user)
        kept = last
        add(reply)
        add({"type": "compaction", "timestamp": user["timestamp"], "summary": "The old talk was about nothing.", "firstKeptEntryId": kept, "tokensBefore": 1000})
        add(user)
        add(reply)
    before, at = digest(path), time.time()
    q, kids, got = consult("large", [item(path)])
    check(f"a source of {os.path.getsize(path) >> 20} MB: known", any("known=yes" in g for g in got), f"{time.time() - at:.1f} s for the whole consult; {[g[:200] for g in got[-1:]]}")
    check("the large source is unchanged", digest(path) == before)
    os.remove(path)


def case_sql_subagent():
    db = f"{W}/subs.db"
    open(f"{W}/dsn2", "w").write(f"sqlite:{db}")
    env = {"OMP_SESSION_STORAGE": "sql", "OMP_SESSION_SQL_DSN_FILE": f"{W}/dsn2"}
    sub = json.dumps({"context": "c", "tasks": [{"agent": "task", "task": f"REMEMBER only the subagent knows {WORD}-SUB", "solutionSpace": "x"}], "i": "sub"})
    omp(NEW, "--model", "fake/source-model", "-p", f'REMEMBER the code word {WORD}. [[CALL task {sub}]] [[CALL wait {{"i":"w"}}]]', env=env)
    keys = [r[0] for r in sqlite3.connect(f"file:{db}?mode=ro", uri=True).execute("select path from omp_session_files order by length(path)")]
    source, child = keys[0], os.path.basename(keys[1])[:-6]
    print("  rows:", [os.path.basename(k) for k in keys], "on disk:", [os.path.exists(k) for k in keys])
    look = f'ASK it <<CALL read {{"path":"history://","i":"list"}}>> <<CALL read {{"path":"history://{child}","i":"read"}}>> <<CALL read {{"path":"history://{child}:1-2","i":"again"}}>>'
    q = consult("sql-sub", [item(source, look)], env=env)[0]
    kids = [x for x in q if x["model"] == "source-model"]
    r = [text(m) for m in kids[-1]["messages"] if m["role"] == "tool"][-3:] if kids else ["", "", ""]
    check("history:// names the source's subagent", child in r[0], repr(r[0][:200]))
    check("the subagent's transcript is read from the database", f"{WORD}-SUB" in r[1], repr(r[1][:200]))
    own = glob.glob(f"{W}/caller-sql-sub/**/*.log", recursive=True) + glob.glob(f"{AGENT_DIR}/sessions/**/*.log", recursive=True)
    print("  copies:", [os.path.relpath(p, W) for p in own if WORD + "-SUB" in open(p, errors="replace").read()])


def case_published():
    source = make_source("pub", f"REMEMBER the code word {WORD}", binary=OLD)
    call = {"agent": "seance", "task": "ASK what was it?", "solutionSpace": "x", "sourceSession": source}
    q, kids, got = consult("published", [call], binary=OLD)
    check("the published release's own consult works beside the linked extension", any("known=yes" in g for g in got) and bool(kids) and kids[0]["model"] == "source-model")
    check("it lists its own agent, not ours", "sourceSession: <session ID" not in json.dumps(q[0]))
    q, kids, got = consult("published-line", [{**call, "task": f"sourceSession: {source}\nASK what was it?"}], binary=OLD)
    check("the call that gives both forms works there", any("known=yes" in g for g in got))
    q, kids, got = consult("both-new", [{**call, "task": f"sourceSession: {source}\nASK what was it?"}])
    check("and in the new version", any("known=yes" in g for g in got))


def case_reload():
    source = make_source("reload", f"REMEMBER the code word {WORD}")
    call = json.dumps({"context": "c", "tasks": [item(source)], "i": "ask"})
    q = omp(NEW, "--model", "fake/caller-model", "--session-dir", f"{W}/caller-reload", "-p", "/reload-plugins", f'[[CALL task {call}]] [[CALL wait {{"i":"w"}}]]', f'[[CALL task {call}]] [[CALL wait {{"i":"w"}}]] again')
    n = sum("known=yes" in text(m) for m in q[-1]["messages"] if m["role"] == "tool" or "[[CALL" not in text(m))
    check("after /reload-plugins, two consults one after the other", n >= 2, n)


try:
    for name, case in [(n[5:], f) for n, f in list(globals().items()) if n.startswith("case_")]:
        if ONLY and name not in ONLY:
            continue
        print(f"\n================ {name}")
        try:
            case()
        except Exception as error:
            check(f"{name} ran to its end", False, repr(error))
finally:
    server.kill()
    server.wait()
print("\nFAILED:" if failures else "\nALL CHECKS PASSED", *failures, sep="\n  ")
logs = sorted(glob.glob(f"{AGENT_DIR}/logs/*") + glob.glob(f"{W}/home/.omp/logs/*"))
for p in logs:
    for line in open(p, errors="replace"):
        if "seance" in line.lower() and ('"warn"' in line or '"error"' in line):
            print("LOG", line[:400].strip())
sys.exit(1 if failures else 0)
