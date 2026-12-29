#!/usr/bin/env python3
"""Shared parts of the probes of the scratch branch infra-8609/two-ports-tester (INFRA-8609).

Each probe is one python3 -I script. It loads this file with importlib (python3 -I puts no script directory on sys.path),
runs its cases against the omp under test, and writes its rows to $TP_RES/<probe>-<variant>.json.

Environment, set by the workflow and setup.sh:
  TP_VARIANT  the name of the build under test (commit, parent, published, ...)
  TP_OMP      the argv of that omp as JSON: ["bun", "<tree>/packages/coding-agent/src/cli.ts"] or ["<published omp>"]
  SC_TREE     the checkout of the commit under test (for published: the published commit)
  TP_RES      where rows and logs go (uploaded as the job's artifact)

Every omp runs with an environment built from nothing (as `env -i`): its own HOME, a short PATH, no
OMP_SESSION_SQL_DSN_FILE, so it never touches a shared session store.
"""
import http.server
import json
import os
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path

RES = Path(os.environ["TP_RES"])
VARIANT = os.environ["TP_VARIANT"]
OMP = json.loads(os.environ["TP_OMP"])
TREE = Path(os.environ["SC_TREE"])
BUN = shutil.which("bun") or str(Path.home() / ".bun" / "bin" / "bun")
BASE = Path(os.environ.get("TP_BASE", "/srv/tp"))
(RES / "logs").mkdir(parents=True, exist_ok=True)


def say(*a):
    print(*a, flush=True)


class Rows:
    """The rows of one probe; each row is printed when it is added and the file is rewritten."""

    def __init__(self, probe):
        self.probe, self.rows = probe, []
        self.file = RES / f"{probe}-{VARIANT}.json"

    def add(self, case, **k):
        row = {"variant": VARIANT, "case": case, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **k}
        self.rows.append(row)
        say("ROW", json.dumps(row)[:4000])
        self.file.write_text(json.dumps(self.rows, indent=1))
        return row


def text_of(content):
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for part in content:
            if isinstance(part, dict):
                out.append(part.get("text") if isinstance(part.get("text"), str) else f"[{part.get('type')}]")
            else:
                out.append(str(part))
        return "".join(out)
    return json.dumps(content)


class Reply:
    """One scripted answer: text, tool calls [(name, args)], an optional pause before it, and token usage."""

    def __init__(self, text="", calls=(), delay=0.0, prompt_tokens=1000, reasoning=None, status=200, error=None):
        self.text, self.calls, self.delay = text, list(calls), delay
        self.prompt_tokens, self.reasoning, self.status, self.error = prompt_tokens, reasoning, status, error


class Model:
    """A scripted OpenAI chat-completions server on 127.0.0.1 (stream only). `script(req)` gets a dict with the request
    body and a few derived fields and returns a Reply. Every request is logged (`self.log`, and a JSONL file)."""

    def __init__(self, script, name="model"):
        self.script, self.log, self.lock = script, [], threading.Lock()
        self.file = RES / "logs" / f"{name}-{VARIANT}.jsonl"
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                body = b'{"object":"list","data":[{"id":"m","object":"model"}]}'
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("content-length") or 0))
                try:
                    body = json.loads(raw or b"{}")
                except ValueError:
                    body = {}
                req = outer.describe(body, self.path)
                try:
                    reply = outer.script(req) or Reply("OK")
                except Exception as e:  # a script bug must show, not hang omp
                    reply = Reply(f"SCRIPT-ERROR {type(e).__name__}: {e}")
                entry = {"n": req["n"], "t": time.time(), "path": self.path, "who": req.get("who"), "last_role": req["last_role"],
                         "last": req["last"][-300:], "tools": len(req["tools"]), "results": req["results"],
                         "answer_text": reply.text[:200], "answer_calls": [[c[0], c[1]] for c in reply.calls]}
                with outer.lock:
                    outer.log.append(entry)
                    with outer.file.open("a") as f:
                        f.write(json.dumps(entry) + "\n")
                if reply.delay:
                    time.sleep(reply.delay)
                if reply.status != 200:
                    data = json.dumps({"error": {"message": reply.error or "scripted error", "type": "scripted"}}).encode()
                    self.send_response(reply.status)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                out = outer.sse(reply).encode()
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                try:
                    self.wfile.write(out)
                except OSError:
                    pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/v1"
        self.count = 0
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def describe(self, body, path):
        with self.lock:
            self.count += 1
            n = self.count
        messages = body.get("messages") or []
        last = messages[-1] if messages else {}
        users = [text_of(m.get("content")) for m in messages if m.get("role") == "user"]
        system = "\n".join(text_of(m.get("content")) for m in messages if m.get("role") in ("system", "developer"))
        tools = {t["function"]["name"]: t["function"].get("parameters") or {} for t in body.get("tools") or [] if "function" in t}
        return {"n": n, "path": path, "body": body, "messages": messages, "last": text_of(last.get("content")),
                "last_role": last.get("role"), "users": users, "all": json.dumps(messages), "system": system,
                "tools": tools, "results": sum(m.get("role") == "tool" for m in messages)}

    @staticmethod
    def sse(reply):
        chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m",
                              "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
        parts = []
        if reply.reasoning:
            parts.append(chunk({"role": "assistant", "reasoning_content": reply.reasoning}, None))
        parts.append(chunk({"role": "assistant", "content": reply.text}, None))
        if reply.calls:
            parts.append(chunk({"tool_calls": [{"index": i, "id": f"call_{int(time.time() * 1e6)}_{i}", "type": "function",
                                                "function": {"name": name, "arguments": json.dumps(args)}}
                                               for i, (name, args) in enumerate(reply.calls)]}, None))
        parts.append(chunk({}, "tool_calls" if reply.calls else "stop"))
        usage = {**chunk({}, None), "choices": [], "usage": {"prompt_tokens": reply.prompt_tokens, "completion_tokens": 5,
                                                              "total_tokens": reply.prompt_tokens + 5}}
        return "".join("data: " + json.dumps(x) + "\n\n" for x in [*parts, usage]) + "data: [DONE]\n\n"


class Home:
    """A fresh HOME with models.yml (provider `fake`, model `m`, at `model_url`) and config.yml, and a work directory."""

    def __init__(self, name, model_url, config=None, model=None):
        self.dir = BASE / f"{name}-{int(time.time() * 1000)}"
        self.home, self.work = self.dir / "home", self.dir / "work"
        self.agent = self.home / ".omp" / "agent"
        self.agent.mkdir(parents=True)
        self.work.mkdir(parents=True)
        m = {"id": "m", "name": "M", "reasoning": False, "input": ["text"], "contextWindow": 200000, "maxTokens": 4096}
        m.update(model or {})
        (self.agent / "models.yml").write_text(json.dumps({"providers": {"fake": {
            "baseUrl": model_url, "api": "openai-completions", "auth": "none", "models": [m]}}}))
        cfg = {"modelRoles": {"default": "fake/m"}, "retry": {"enabled": False}, "startup": {"quiet": True},
               "compaction": {"enabled": False}}
        for k, v in (config or {}).items():
            cfg[k] = v
        (self.agent / "config.yml").write_text(json.dumps(cfg))
        tmp = self.dir / "tmp"
        tmp.mkdir()
        self.env = {"HOME": str(self.home), "PATH": f"{os.path.dirname(BUN)}:/usr/local/bin:/usr/bin:/bin", "TERM": "xterm-256color",
                    "LANG": "C.UTF-8", "TMPDIR": str(tmp), "USER": os.environ.get("USER", "runner")}

    def sessions(self):
        return sorted((self.home / ".omp" / "agent" / "sessions").rglob("*.jsonl"))

    def run(self, args, timeout=240, stdin=subprocess.DEVNULL, extra_env=None):
        """omp with `args`, to its end or `timeout` seconds; returns (code or 'TIMEOUT', stdout, stderr, seconds)."""
        env = {**self.env, **(extra_env or {})}
        start = time.time()
        p = subprocess.Popen([*OMP, *args], env=env, cwd=self.work, stdin=stdin, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, start_new_session=True)
        try:
            out, err = p.communicate(timeout=timeout)
            code = p.returncode
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            out, err = p.communicate()
            code = "TIMEOUT"
        return code, out, err, round(time.time() - start, 2)

    def logs(self):
        """omp's own log lines of this HOME."""
        out = []
        for f in sorted((self.home / ".omp" / "logs").glob("*.log")) if (self.home / ".omp" / "logs").exists() else []:
            out.extend(f.read_text(errors="replace").splitlines())
        return out

    def keep(self, label):
        """Copy the sessions and logs of this HOME into the results."""
        dest = RES / "homes" / label
        for sub in ("sessions", "logs"):
            src = self.home / ".omp" / ("agent/sessions" if sub == "sessions" else "logs")
            if src.exists():
                shutil.copytree(src, dest / sub, dirs_exist_ok=True)
        return dest
