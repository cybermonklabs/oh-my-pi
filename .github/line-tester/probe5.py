#!/usr/bin/env python3
"""The real omp (`--mode rpc`) at a gateway whose first model list says something else than omp knew at its start: what
the requests after the list carry. LT_VARIANT names the build, LT_OMP is its argv as JSON.

The gateway speaks Anthropic's API on this machine. What omp takes from its list shows in the next request it sends
(max_tokens, thinking, whether an image is in it) and in its own get_state.
"""
import http.server
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

SC = Path(os.environ["SC"])
RES = SC / "res"
VARIANT = os.environ["LT_VARIANT"]
OMP = json.loads(os.environ["LT_OMP"])
BASE = Path(os.environ["RUNNER_TEMP"]) / "lt5"
FIRST, OTHER = "claude-sonnet-4-5", "claude-opus-4-5"
PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CABzGMSjNgCRYAt8pjnQuW8k0AAAAASUVORK5CYII="
rows = []


def say(*a):
    print(*a, flush=True)


class Gateway:
    """`listing` maps a model to the row its list has; `list_after` holds the list back, `answer` is each answer's length in s."""

    def __init__(self, listing, list_after=0.0, answer=0.0):
        self.listing, self.list_after, self.answer = listing, list_after, answer
        self.requests, self.lists = [], []
        gw = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                if "/models" not in self.path:
                    return self.send_error(404)
                time.sleep(gw.list_after)
                body = json.dumps({"data": [{"id": m, "type": "model", "display_name": m, "max_input_tokens": 200000, **r}
                                            for m, r in gw.listing.items()], "has_more": False}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                gw.lists.append(time.time())

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("content-length") or 0))
                if not self.path.split("?")[0].endswith("/messages"):
                    return self.send_error(404)
                body = json.loads(raw)
                gw.requests.append({"at": time.time(), "model": body.get("model"), "max_tokens": body.get("max_tokens"),
                                    "thinking": body.get("thinking"), "effort": (body.get("output_config") or {}).get("effort"),
                                    "image": '"image"' in raw.decode(errors="replace")})
                events = [("message_start", {"message": {"id": "msg_1", "type": "message", "role": "assistant", "model": body.get("model"),
                                                         "content": [], "stop_reason": None, "stop_sequence": None,
                                                         "usage": {"input_tokens": 5, "output_tokens": 1}}}),
                          ("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})]
                n = max(1, int(gw.answer * 5))
                events += [("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": f"word{i} "}}) for i in range(n)]
                events += [("content_block_stop", {"index": 0}),
                           ("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 9}}),
                           ("message_stop", {})]
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("connection", "close")
                self.end_headers()
                try:
                    for kind, data in events:
                        self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **data})}\n\n".encode())
                        self.wfile.flush()
                        if kind == "content_block_delta" and gw.answer:
                            time.sleep(gw.answer / n)
                except OSError:
                    pass
                self.close_connection = True

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class Rpc:
    def __init__(self, gateway, home, name):
        agent = home / ".omp" / "agent"
        agent.mkdir(parents=True, exist_ok=True)
        (home / "work").mkdir(exist_ok=True)
        (agent / "models.yml").write_text(json.dumps({"providers": {"anthropic": {
            "baseUrl": f"http://127.0.0.1:{gateway.port}", "apiKey": "gateway-key"}}}))
        (agent / "config.yml").write_text(json.dumps({
            "modelRoles": {"default": f"anthropic/{FIRST}"}, "retry": {"enabled": False}, "compaction": {"enabled": False}}))
        env = {"HOME": str(home), "PATH": f"{os.path.dirname(OMP[0])}:/usr/bin:/bin", "NO_COLOR": "1"}
        self.log = open(RES / "logs" / f"{VARIANT}-{name}.stderr", "wb")
        self.p = subprocess.Popen([*OMP, "--mode", "rpc", "--no-title", "--no-lsp", "--no-extensions", "--thinking", "high"], cwd=home / "work",
                                  env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True)
        self.lines, self.n = [], 0
        self.record = open(RES / "logs" / f"{VARIANT}-{name}.jsonl", "w")
        threading.Thread(target=self.read, daemon=True).start()
        self.wait("ready", lambda m: m.get("type") == "ready")
        self.started = time.time()

    def read(self):
        for line in self.p.stdout:
            self.record.write(line)
            try:
                self.lines.append(json.loads(line))
            except ValueError:
                pass

    def wait(self, what, pick, start=0, seconds=60):
        end = time.time() + seconds
        while time.time() < end:
            for m in self.lines[start:]:
                if pick(m):
                    return m
            if self.p.poll() is not None:
                raise RuntimeError(f"UNKNOWN: omp ended with {self.p.returncode} before {what}")
            time.sleep(0.05)
        raise RuntimeError(f"UNKNOWN: no {what} in {seconds} s; last: {json.dumps(self.lines[-2:])[:600]}")

    def send(self, **k):
        self.n += 1
        self.p.stdin.write(json.dumps({"id": f"r{self.n}", **k}) + "\n")
        self.p.stdin.flush()
        return self.wait(f"answer to {k['type']}", lambda m, i=f"r{self.n}": m.get("type") == "response" and m.get("id") == i)

    def turn(self, message, wait=True, **k):
        start = len(self.lines)
        r = self.send(type="prompt", message=message, **k)
        if not r.get("success", True):
            raise RuntimeError(f"UNKNOWN: the prompt was refused: {json.dumps(r)[:400]}")
        if wait:
            self.end_of_turn(start)
        return start

    def end_of_turn(self, start):
        self.wait("the end of the turn", lambda m: m.get("type") == "agent_end", start)

    def model(self):
        m = (self.send(type="get_state").get("data") or {}).get("model") or {}
        return {"id": m.get("id"), "maxTokens": m.get("maxTokens"), "input": m.get("input"), "reasoning": m.get("reasoning"),
                "efforts": (m.get("thinking") or {}).get("efforts")}

    def stop(self):
        self.p.kill()
        self.p.wait()


def short(r):
    return {k: v for k, v in r.items() if k != "at"} if r else None


def case(name, fn):
    home = BASE / f"home-{len(rows)}"
    home.mkdir(parents=True)
    try:
        got = fn(home, f"case-{len(rows)}")
    except Exception as e:
        got = {"error": f"{type(e).__name__}: {e}"[:1200]}
    rows.append({"variant": VARIANT, "case": name, **got})
    say("ROW", json.dumps(rows[-1]))


def after_list(row):
    """The list is there before the first message."""
    def run(home, name):
        gw = Gateway({FIRST: row})
        rpc = Rpc(gw, home, name)
        end = time.time() + 20
        while not gw.lists and time.time() < end:
            time.sleep(0.1)
        time.sleep(1.5)
        rpc.turn("hello", images=[{"type": "image", "data": PIXEL, "mimeType": "image/png"}])
        got = {"lists": len(gw.lists), "request": short(gw.requests[-1] if gw.requests else None), "state": rpc.model()}
        rpc.stop()
        return got
    return run


def second_start(home, name):
    """The first start stores a list; the gateway then says another output limit, and omp starts again."""
    first = Gateway({FIRST: {"max_tokens": 16000}})
    rpc = Rpc(first, home, name + "-a")
    end = time.time() + 20
    while not first.lists and time.time() < end:
        time.sleep(0.1)
    time.sleep(1.5)
    rpc.turn("hello")
    stored = short(first.requests[-1])
    rpc.stop()
    # The same address, so that the stored list is this gateway's.
    first.listing[FIRST] = {"max_tokens": 5000}
    lists = len(first.lists)
    rpc = Rpc(first, home, name + "-b")
    time.sleep(6)
    rpc.turn("hello again")
    got = {"first start": stored, "asked for the list again": len(first.lists) - lists, "second start": short(first.requests[-1]), "state": rpc.model()}
    rpc.stop()
    return got


def while_streaming(pick=None, back=False):
    """The list comes 4 s after the start, while the first answer (10 s) still streams; `pick` (s) picks the other model."""
    def run(home, name):
        gw = Gateway({FIRST: {"max_tokens": 8192}, OTHER: {"max_tokens": 7000}}, list_after=4, answer=10)
        rpc = Rpc(gw, home, name)
        start = rpc.turn("hello", wait=False)
        t0 = time.time()
        picked = None
        if pick is not None:
            time.sleep(max(0, t0 + pick - time.time()))
            r = rpc.send(type="set_model", provider="anthropic", modelId=OTHER)
            picked = r.get("success")
            if back:
                time.sleep(0.5)
                picked = [picked, rpc.send(type="set_model", provider="anthropic", modelId=FIRST).get("success")]
        rpc.end_of_turn(start)
        list_at = round(gw.lists[0] - t0, 1) if gw.lists else None
        state = rpc.model()
        gw.answer = 0
        rpc.turn("and now")
        got = {"list came at": list_at, "answer ended at": round(time.time() - t0, 1), "picked": picked, "first request": short(gw.requests[0]),
               "state after the answer": state, "next request": short(gw.requests[-1]), "state at the end": rpc.model()}
        rpc.stop()
        return got
    return run


(RES / "logs").mkdir(parents=True, exist_ok=True)
case("list: another output limit", after_list({"max_tokens": 8192}))
case("list: text only", after_list({"input_modalities": ["text"]}))
case("list: no reasoning", after_list({"supports_reasoning": False}))
case("list: only low and high", after_list({"supported_reasoning_levels": ["low", "high"]}))
case("list: nothing new", after_list({}))
case("a second start, the list changed since the stored one", second_start)
case("list while the first answer streams, no pick", while_streaming())
case("other model picked at 1 s, list at 4 s, answer ends at 10 s", while_streaming(1))
case("list at 4 s, other model picked at 6 s, answer ends at 10 s", while_streaming(6))
case("other model and back at 1 s, list at 4 s", while_streaming(1, back=True))
(RES / f"probe5-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
    f.write(f"### first model list: {VARIANT}\n\n")
    for r in rows:
        f.write(f"- **{r['case']}**: `{json.dumps({k: v for k, v in r.items() if k not in ('variant', 'case')})}`\n")
sys.exit(0)
