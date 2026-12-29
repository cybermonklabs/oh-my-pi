"""Shared parts of the B1 and B2 probes (scratch branch infra-8609/two-ports-tester, INFRA-8609).

Loaded with importlib by probe_b1.py and probe_b2.py; it loads ../tp.py the same way (python3 -I puts no script
directory on sys.path). Adds: an RPC client of a real `omp --mode rpc`, a scripted Anthropic Messages server, and
readers of a stored session file (its entries and the active path).
"""
import hashlib
import http.server
import importlib.util
import json
import os
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("tp", HERE.parent / "tp.py")
tp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tp)

RES, VARIANT, OMP, TREE, BUN = tp.RES, tp.VARIANT, tp.OMP, tp.TREE, tp.BUN
say = tp.say


class Rpc:
    """A real omp in RPC mode, with `args` after the mode flags, in `home`'s work directory and environment."""

    def __init__(self, home, name, args=(), extra_env=None, ready_s=120):
        self.name = name
        env = {**home.env, **(extra_env or {})}
        self.err = open(RES / "logs" / f"{VARIANT}-{name}.stderr", "wb")
        self.record = open(RES / "logs" / f"{VARIANT}-{name}.rpc.jsonl", "w")
        argv = [*OMP, "--mode", "rpc", "--no-title", "--no-lsp", "--no-skills", "--no-rules", *args]
        self.record.write(json.dumps({"argv": argv[len(OMP):]}) + "\n")
        self.p = subprocess.Popen(argv, cwd=home.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=self.err, text=True, start_new_session=True)
        self.lines, self.n, self.lock = [], 0, threading.Lock()
        threading.Thread(target=self._read, daemon=True).start()
        self.started = time.time()
        self.wait("ready", lambda m: m.get("type") == "ready", seconds=ready_s)

    def _read(self):
        for line in self.p.stdout:
            self.record.write(line)
            self.record.flush()
            try:
                m = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.lines.append(m)

    def wait(self, what, pick, start=0, seconds=60):
        end = time.time() + seconds
        while time.time() < end:
            with self.lock:
                seen = self.lines[start:]
            for m in seen:
                if pick(m):
                    return m
            if self.p.poll() is not None:
                raise RuntimeError(f"omp ended with {self.p.returncode} before {what}")
            time.sleep(0.05)
        raise TimeoutError(f"no {what} in {seconds} s")

    def post(self, **k):
        """Send one command; returns its id (the answer is read with `answer`)."""
        self.n += 1
        rid = f"r{self.n}"
        self.p.stdin.write(json.dumps({"id": rid, **k}) + "\n")
        self.p.stdin.flush()
        return rid

    def answer(self, rid, seconds=60):
        return self.wait(f"answer {rid}", lambda m: m.get("type") == "response" and m.get("id") == rid, seconds=seconds)

    def send(self, seconds=60, **k):
        return self.answer(self.post(**k), seconds)

    def mark(self):
        with self.lock:
            return len(self.lines)

    def turn(self, message, seconds=120):
        start = self.mark()
        r = self.send(type="prompt", message=message)
        if not r.get("success", True):
            raise RuntimeError(f"prompt refused: {json.dumps(r)[:400]}")
        self.wait("agent_end", lambda m: m.get("type") == "agent_end", start, seconds)
        return start

    def close(self):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.p.wait(timeout=20)
        except subprocess.TimeoutExpired:
            os.killpg(self.p.pid, 9)
            self.p.wait()
        self.err.close()


def blocks_text_and_images(value):
    """All text in a request body (any depth) and the sha256 of each base64 image payload in it."""
    texts, images = [], []

    def walk(v):
        if isinstance(v, dict):
            if v.get("type") == "image_url":
                url = (v.get("image_url") or {}).get("url") or ""
                images.append(hashlib.sha256(url.split(",", 1)[-1].encode()).hexdigest()[:16])
                return
            if v.get("type") == "image" and isinstance(v.get("source"), dict):
                images.append(hashlib.sha256((v["source"].get("data") or "").encode()).hexdigest()[:16])
                return
            for k, x in v.items():
                if isinstance(x, str) and k in ("text", "content", "reasoning_content", "reasoning", "thinking", "system"):
                    texts.append(x)
                else:
                    walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)

    walk(value)
    return "\n".join(texts), images


class Anthropic:
    """A scripted Anthropic Messages server on 127.0.0.1: lists `models`, answers every message request with a short
    text, and keeps each request (model, its whole text, the hashes of its images)."""

    def __init__(self, models, name="anthropic"):
        self.models, self.requests, self.lock = models, [], threading.Lock()
        self.file = RES / "logs" / f"{name}-{VARIANT}.jsonl"
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _json(self, code, obj):
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                if "/models" not in self.path:
                    return self._json(404, {"type": "error", "error": {"type": "not_found_error", "message": "no"}})
                return self._json(200, {"data": [{"id": m, "type": "model", "display_name": m, "created_at": "2026-01-01T00:00:00Z"}
                                                  for m in outer.models], "has_more": False, "first_id": None, "last_id": None})

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("content-length") or 0))
                path = self.path.split("?")[0]
                try:
                    body = json.loads(raw or b"{}")
                except ValueError:
                    body = {}
                if path.endswith("/count_tokens"):
                    return self._json(200, {"input_tokens": 1000})
                if not path.endswith("/messages"):
                    return self._json(404, {"type": "error", "error": {"type": "not_found_error", "message": "no"}})
                text, images = blocks_text_and_images({"system": body.get("system"), "messages": body.get("messages")})
                with outer.lock:
                    n = len(outer.requests) + 1
                    req = {"n": n, "t": time.time(), "model": body.get("model"), "text": text, "images": images}
                    outer.requests.append(req)
                    with outer.file.open("a") as f:
                        f.write(json.dumps({**req, "text": text[-2000:], "chars": len(text)}) + "\n")
                events = [("message_start", {"message": {"id": f"msg_{n}", "type": "message", "role": "assistant",
                                                         "model": body.get("model"), "content": [], "stop_reason": None,
                                                         "stop_sequence": None, "usage": {"input_tokens": 1000, "output_tokens": 1}}}),
                          ("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}}),
                          ("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": f"OK-CLAUDE-{n}"}}),
                          ("content_block_stop", {"index": 0}),
                          ("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 5}}),
                          ("message_stop", {})]
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("connection", "close")
                self.end_headers()
                try:
                    for kind, data in events:
                        self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **data})}\n\n".encode())
                        self.wfile.flush()
                except OSError:
                    pass
                self.close_connection = True

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def read_session(file):
    """(header, entries in file order, entries by id) of a stored session file."""
    header, entries = None, []
    for line in Path(file).read_text(errors="replace").splitlines():
        if not line.startswith("{"):
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("type") == "session" and header is None:
            header = e
            continue
        if isinstance(e.get("id"), str):
            entries.append(e)
    by_id = {}
    for e in entries:
        by_id[e["id"]] = e
    return header, entries, by_id


def file_leaf(entries):
    """The leaf a reload takes: the last stored entry, or the active leaf it records it interrupted."""
    if not entries:
        return None
    last = entries[-1]
    return last.get("activeLeafId") or last["id"]


def path_to(by_id, leaf):
    """Ids from the root to `leaf`."""
    out, seen = [], set()
    while leaf is not None and leaf in by_id and leaf not in seen:
        seen.add(leaf)
        out.append(leaf)
        leaf = by_id[leaf].get("parentId")
    return list(reversed(out))


def text_of_entry(e):
    m = e.get("message") or {}
    c = m.get("content") if m else e.get("content")
    return tp.text_of(c) if c is not None else ""


def brief(e):
    m = e.get("message") or {}
    return {"id": e.get("id"), "type": e.get("type"), "role": m.get("role"), "customType": e.get("customType"),
            "text": text_of_entry(e)[:60]}
