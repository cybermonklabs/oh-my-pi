#!/usr/bin/env python3
"""Subject C of the scratch branch infra-8609/two-ports-tester: /todo and /share in a resumed session that is read from
its newest compaction on (branch infra-8609/todo-partial-resume: 7d4e3e87db27, 1200b2a8110a, d6cf64aec1ca).

A real omp over RPC (`--mode rpc --resume <id>`) and ACP (`omp acp`, session/load), a session larger than 3 MB with a
to-do list before one compaction near its end, and a local share server that keeps each upload. No model is called.
Cases (TP_CASES picks some, comma-separated; default all):

  todo   /todo in every form that shows or changes the list answers, and the list is the same after another resume
         and a third one (RPC and ACP, each from a fresh copy of the session)
  share  /share uploads every entry of the session: the blob, opened with the key of its link, holds each entry id of
         the session file (RPC, ACP, and the command line's `omp share` beside them)
  race   RPC: /share, then new_session while /share reads the older entries; no upload may hold the new session
"""
import gzip
import http.server
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("tp", HERE.parent / "tp.py")
tp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tp)
say, Home = tp.say, tp.Home
rows = tp.Rows("c")
CASES = [c for c in os.environ.get("TP_CASES", "").split(",") if c] or ["todo", "share", "race"]
PUBLISHED = tp.VARIANT == "published"


# ---------------------------------------------------------------- sessions


def generate(name, rounds):
    """A session written by this tree's own SessionManager (published: the one the branch's author wrote with the
    published release's source, 3,095,795 bytes, in this directory). Returns (file, session id)."""
    d = tp.BASE / "gen" / name
    d.mkdir(parents=True, exist_ok=True)
    if PUBLISHED:
        src = next(HERE.glob("published-*.jsonl.gz"))
        dst = d / src.name[len("published-"):-len(".gz")]
        with gzip.open(src, "rb") as f, open(dst, "wb") as g:
            shutil.copyfileobj(f, g)
        return dst, dst.stem.split("_")[-1]
    (tp.BASE / "GEN-CWD").mkdir(parents=True, exist_ok=True)
    p = subprocess.run([tp.BUN, str(HERE / "make_session.ts"), str(tp.TREE), str(tp.BASE / "GEN-CWD"), str(d), str(rounds)],
                       capture_output=True, text=True, timeout=900, cwd=tp.TREE)
    if p.returncode != 0:
        raise RuntimeError(f"make_session exit {p.returncode}: {p.stderr[-1500:]}")
    info = json.loads(p.stdout.strip().splitlines()[-1])
    return Path(info["file"]), info["id"]


def entry_ids(file):
    """Each entry id of a session file (not its title or header line)."""
    out = []
    for line in Path(file).read_text().splitlines():
        try:
            o = json.loads(line)
        except ValueError:
            continue
        if o.get("type") not in ("title", "session") and o.get("id"):
            out.append(o["id"])
    return out


def new_home(name, share_url):
    home = Home(name, "http://127.0.0.1:9/v1", {"share": {"serverUrl": share_url}})
    (home.agent / "models.yml").write_text(json.dumps({"providers": {
        "fake": {"baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions", "auth": "none",
                 "models": [{"id": "m", "name": "M", "reasoning": False, "input": ["text"], "contextWindow": 200000, "maxTokens": 4096}]},
        "anthropic": {"baseUrl": "http://127.0.0.1:9", "api": "anthropic-messages", "auth": "apiKey", "apiKey": "test-key",
                      "models": [{"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "reasoning": True, "input": ["text"],
                                  "contextWindow": 1000000, "maxTokens": 128000}]}}}))
    return home


def place(home, template):
    """A copy of `template` in the session directory of the home's work directory, its header's cwd set to it."""
    d = home.home / ".omp" / "agent" / "sessions" / ("--" + str(home.work).lstrip("/").replace("/", "-") + "--")
    d.mkdir(parents=True, exist_ok=True)
    dst = d / template.name
    with open(template) as f, open(dst, "w") as g:
        for i, line in enumerate(f):
            if i < 3 and '"type":"session"' in line:
                h = json.loads(line)
                h["cwd"] = str(home.work)
                line = json.dumps(h, separators=(",", ":")) + "\n"
            g.write(line)
    return dst


def keep_logs(home, label):
    src = home.home / ".omp" / "logs"
    if src.exists():
        shutil.copytree(src, tp.RES / "homes" / label / "logs", dirs_exist_ok=True)


# ---------------------------------------------------------------- the share server


class ShareServer:
    """POST <url> keeps the body as upload-<n>.bin and answers {"id": "blobshareid<n>"}, as the share server does."""

    def __init__(self, d):
        self.dir, self.n, self.log, self.lock = d, 0, [], threading.Lock()
        d.mkdir(parents=True, exist_ok=True)
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                    body = b""
                    while True:
                        size = int(self.rfile.readline().strip().split(b";")[0], 16)
                        if size == 0:
                            self.rfile.readline()
                            break
                        body += self.rfile.read(size)
                        self.rfile.readline()
                else:
                    body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                with outer.lock:
                    outer.n += 1
                    n = outer.n
                    f = outer.dir / f"upload-{n:03d}.bin"
                    f.write_bytes(body)
                    outer.log.append({"n": n, "t": time.time(), "bytes": len(body), "file": str(f)})
                out = json.dumps({"id": f"blobshareid{n:03d}"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def do_GET(self):
                self.send_response(404)
                self.end_headers()

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def since(self, n0):
        with self.lock:
            return [u for u in self.log if u["n"] > n0]


def unseal(upload, url):
    """What an upload holds, opened with the key of the link `url` (None when the link has no key)."""
    if not url or "#" not in url:
        return {"error": "UNKNOWN: no key: no share link for this upload"}
    out = Path(upload["file"] + ".json")
    p = subprocess.run([tp.BUN, str(HERE / "unseal.ts"), upload["file"], url.split("#", 1)[1], str(out)],
                       capture_output=True, text=True, timeout=300)
    if p.returncode != 0:
        return {"error": f"unseal exit {p.returncode}: {p.stderr[-600:]}"}
    return json.loads(out.read_text())


def share_url(text):
    m = re.search(r"Share URL: (\S+)", text or "")
    return m.group(1) if m else None


# ---------------------------------------------------------------- RPC and ACP


class Proc:
    def __init__(self, home, args):
        self.p = subprocess.Popen([*tp.OMP, *args], env=home.env, cwd=home.work, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1,
                                  start_new_session=True)
        self.msgs, self.err, self.closed, self.cv, self.next = [], [], False, threading.Condition(), 0
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=lambda: self.err.extend(self.p.stderr), daemon=True).start()

    def _read(self):
        for line in self.p.stdout:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            self.on(obj)
            with self.cv:
                self.msgs.append((time.time(), obj))
                self.cv.notify_all()
        with self.cv:
            self.closed = True
            self.cv.notify_all()

    def on(self, obj):
        pass

    def send(self, obj):
        self.p.stdin.write(json.dumps(obj) + "\n")
        self.p.stdin.flush()

    def wait_for(self, pred, timeout, start=0):
        end = time.time() + timeout
        with self.cv:
            i = start
            while True:
                while i < len(self.msgs):
                    if pred(self.msgs[i][1]):
                        return self.msgs[i]
                    i += 1
                left = end - time.time()
                if self.closed or left <= 0:
                    return None, None
                self.cv.wait(left)

    def ident(self):
        self.next += 1
        return self.next

    def close(self):
        """End of input, as a host that closes its pipe: the session writes what it holds and exits. Killed after 20 s."""
        self.exit = None
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.exit = self.p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.exit = "KILLED after 20 s"
            try:
                os.killpg(self.p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            self.p.wait()
        time.sleep(0.2)
        return f"exit {self.exit}; " + "".join(self.err)[-1500:]


class Rpc(Proc):
    def __init__(self, home, sid):
        super().__init__(home, ["--mode", "rpc", "--resume", sid])

    def call(self, obj, timeout=120):
        rid = f"r{self.ident()}"
        start = len(self.msgs)
        self.send({**obj, "id": rid})
        return self.wait_for(lambda m: m.get("type") == "response" and m.get("id") == rid, timeout, start)[1]

    def state(self):
        r = self.call({"type": "get_state"})
        return (r or {}).get("data") or {}

    def prompt(self, text, timeout=120):
        """A text command: its response and the command_output it prints."""
        rid = f"r{self.ident()}"
        start = len(self.msgs)
        t0 = time.time()
        self.send({"id": rid, "type": "prompt", "message": text})
        _, resp = self.wait_for(lambda m: m.get("type") == "response" and m.get("id") == rid, timeout, start)
        t, out = self.wait_for(lambda m: m.get("type") == "command_output", timeout if resp and resp.get("success") else 3, start)
        return {"command": text, "ok": bool(resp and resp.get("success")), "error": (resp or {}).get("error"),
                "output": (out or {}).get("text"), "seconds": round(t - t0, 3) if t else None}


class Acp(Proc):
    def __init__(self, home):
        super().__init__(home, ["acp"])
        self.text = ""

    def on(self, obj):
        if obj.get("method") == "session/update":
            upd = (obj.get("params") or {}).get("update") or {}
            if upd.get("sessionUpdate") == "agent_message_chunk":
                self.text += (upd.get("content") or {}).get("text") or ""
        elif obj.get("method") and "id" in obj:
            self.send({"jsonrpc": "2.0", "id": obj["id"], "error": {"code": -32601, "message": "not supported by the probe"}})

    def request(self, method, params, timeout=120):
        rid = self.ident()
        start = len(self.msgs)
        self.send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        return self.wait_for(lambda m: m.get("id") == rid and "method" not in m, timeout, start)[1]

    def open(self, sid, cwd):
        init = self.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
        loaded = self.request("session/load", {"sessionId": sid, "cwd": str(cwd), "mcpServers": []})
        self.sid = sid
        return {"initialize_error": (init or {"error": "no answer"}).get("error"),
                "load_error": (loaded or {"error": "no answer"}).get("error")}

    def prompt(self, text, timeout=120):
        self.text = ""
        t0 = time.time()
        r = self.request("session/prompt", {"sessionId": self.sid, "prompt": [{"type": "text", "text": text}]}, timeout)
        time.sleep(0.3)
        return {"command": text, "ok": bool(r and "result" in r), "error": (r or {"error": "no answer"}).get("error"),
                "output": self.text, "seconds": round(time.time() - t0, 3)}


def session_of(proto, home, sid):
    if proto == "rpc":
        s = Rpc(home, sid)
        st = s.state()
        return s, {"state_session": st.get("sessionId")}
    s = Acp(home)
    return s, s.open(sid, home.work)


# ---------------------------------------------------------------- todo

TODO_RUNS = [
    ["/todo", "/todo copy", "/todo append Build Second task", "/todo start Wire setup", "/todo done Wire setup",
     "/todo append Build Third task", "/todo drop Third task", "/todo export plan.md", "/todo"],
    ["/todo", "/todo rm Second task", "/todo", "/todo import plan.md", "/todo"],
    ["/todo"],
]
FAULT = re.compile(r"Cannot walk|Cannot list|Failed|Unknown /todo|No task", re.I)


def norm(t):
    return re.sub(r"\s+", " ", t or "").strip()


def case_todo():
    template, sid = generate("todo", 480)
    size = template.stat().st_size
    for proto in ("rpc", "acp"):
        srv = ShareServer(tp.BASE / f"share-todo-{proto}")
        home = new_home(f"todo-{proto}", srv.url)
        placed = place(home, template)
        runs = []
        for k, commands in enumerate(TODO_RUNS):
            s, opened = session_of(proto, home, sid)
            answers = [s.prompt(c) for c in commands]
            runs.append({"process": k + 1, "opened": opened, "answers": answers, "stderr_tail": s.close()})
        out = [[norm(a["output"]) for a in r["answers"]] for r in runs]
        faults = [f"{r['process']}:{a['command']}: {a['output'] or a['error']}"[:300]
                  for r in runs for a in r["answers"] if not a["ok"] or not a["output"] or FAULT.search(a["output"] or "")]
        first, p1_final, p2_first, p2_after_rm, p2_final, p3 = out[0][0], out[0][-1], out[1][0], out[1][2], out[1][-1], out[2][0]
        rows.add(f"todo over {proto}", session_bytes=size, session_id=sid,
                 shows_list_before_compaction="Wire setup" in first and not FAULT.search(first),
                 changes_answered=len(faults) == 0, faults=faults,
                 p1_final_has_all="Wire setup" in p1_final and "Second task" in p1_final and "Third task" in p1_final,
                 same_after_second_resume=p2_first == p1_final and bool(p1_final),
                 rm_took_effect="Second task" not in p2_after_rm and "Wire setup" in p2_after_rm,
                 import_restored=p2_final == p1_final and bool(p1_final),
                 same_after_third_resume=p3 == p2_final and bool(p3),
                 lists={"first": first, "p1_final": p1_final, "p2_first": p2_first, "p2_after_rm": p2_after_rm,
                        "p2_final": p2_final, "p3": p3},
                 runs=runs, session_bytes_after=placed.stat().st_size)
        keep_logs(home, f"todo-{proto}")


# ---------------------------------------------------------------- share


def case_share():
    template, sid = generate("share", 480)
    want = entry_ids(template)
    for proto in ("rpc", "acp", "cli"):
        srv = ShareServer(tp.BASE / f"share-share-{proto}")
        home = new_home(f"share-{proto}", srv.url)
        placed = place(home, template)
        if proto == "cli":
            code, out, err, secs = home.run(["share", str(placed)], timeout=300)
            answer = {"command": "omp share <file>", "ok": code == 0, "output": (out + "\n" + err)[-1500:], "seconds": secs}
            opened, tail = {}, ""
        else:
            s, opened = session_of(proto, home, sid)
            answer = s.prompt("/share", timeout=300)
            tail = s.close()
        url = share_url(answer["output"])
        ups = srv.since(0)
        got = unseal(ups[-1], url) if ups else None
        have = set((got or {}).get("ids") or [])
        missing = [i for i in want if i not in have]
        rows.add(f"share over {proto}", session_bytes=template.stat().st_size, session_entries=len(want), answer=answer,
                 opened=opened, uploads=len(ups), upload_bytes=[u["bytes"] for u in ups],
                 uploaded_entries=(got or {}).get("entries"), uploaded_header=(got or {}).get("headerId"),
                 uploaded_types=(got or {}).get("types"), markers=(got or {}).get("markers"), unseal_error=(got or {}).get("error"),
                 missing_session_entries=len(missing) if ups else None, missing_sample=missing[:5],
                 extra_entries=len(have - set(want)), trimmed_note="trimmed" in (answer["output"] or ""),
                 whole=bool(ups) and not missing and (got or {}).get("headerId") == sid,
                 session_entries_after=len(entry_ids(placed)), stderr_tail=tail)
        keep_logs(home, f"share-{proto}")


# ---------------------------------------------------------------- race

RACE_DELAYS_MS = [0, 0, 0, 5, 15, 30, 60, 120, 250, 500]


def case_race():
    if PUBLISHED:
        rows.add("race", skipped="published reads no older entry for /share, so no read is under way when the session changes")
        return
    template, sid = generate("race", 3500)
    tally = {}
    for k, delay in enumerate(RACE_DELAYS_MS):
        srv = ShareServer(tp.BASE / f"share-race-{k}")
        home = new_home(f"race-{k}", srv.url)
        place(home, template)
        s = Rpc(home, sid)
        before = s.state().get("sessionId")
        ready = s.prompt("/session info", timeout=120)
        rid_share, rid_new = "share-1", "new-1"
        start = len(s.msgs)
        t0 = time.time()
        s.send({"id": rid_share, "type": "prompt", "message": "/share"})
        if delay:
            time.sleep(delay / 1000)
        s.send({"id": rid_new, "type": "new_session"})
        t_new, new_resp = s.wait_for(lambda m: m.get("type") == "response" and m.get("id") == rid_new, 180, start)
        t_out, out = s.wait_for(lambda m: m.get("type") == "command_output" and "share" in (m.get("text") or "").lower(), 300, start)
        after = s.state().get("sessionId")
        time.sleep(1.0)
        tail = s.close()
        text = (out or {}).get("text")
        url = share_url(text)
        ups = srv.since(0)
        held = []
        for u in ups:
            g = unseal(u, url)
            hid = g.get("headerId")
            held.append({"bytes": u["bytes"], "header": hid, "entries": g.get("entries"), "markers": g.get("markers"),
                         "error": g.get("error"),
                         "which": "the shared session" if hid == sid else "THE NEW SESSION" if hid and hid == after else
                                  "ANOTHER SESSION" if hid else "UNKNOWN"})
        kind = ("refused: session changed" if text and "session changed" in text.lower() else
                "uploaded the new session" if any(h["which"] != "the shared session" for h in held) else
                "uploaded the shared session" if held else f"no upload: {(text or 'no output')[:120]}")
        tally[kind] = tally.get(kind, 0) + 1
        rows.add("race /share then new_session", attempt=k, delay_ms=delay, session_bytes=template.stat().st_size,
                 shared_session=sid, state_before=before, state_after=after, ready=(ready.get("output") or "")[:120] if ready else None,
                 new_session_response=new_resp, new_session_s=round(t_new - t0, 3) if t_new else None,
                 share_output=text, share_output_s=round(t_out - t0, 3) if t_out else None,
                 uploads=held, kind=kind, stderr_tail=tail)
        keep_logs(home, f"race-{k}")
    rows.add("race summary", tally=tally, attempts=len(RACE_DELAYS_MS),
             new_session_uploaded=tally.get("uploaded the new session", 0))


def main():
    for case in CASES:
        say("=== case", case, time.strftime("%H:%M:%S", time.gmtime()))
        try:
            globals()[f"case_{case}"]()
        except Exception as e:  # noqa: BLE001 - one broken case must not hide the others
            import traceback
            rows.add(case, error=f"UNKNOWN: {type(e).__name__}: {e}", trace=traceback.format_exc()[-2000:])


main()
