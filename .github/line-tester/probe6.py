#!/usr/bin/env python3
"""The real omp in a real terminal (tmux): an earlier run left two subagents, one of them long and compacted; a user
starts omp again with --continue, opens the agent hub and switches the view to each. LT_VARIANT names the build, LT_OMP
is its argv as JSON. It judges nothing; the reader compares the rows and the saved screens.
"""
import http.server
import importlib.util
import json
import os
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("probe4", HERE / "probe4.py")
p4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p4)
RES, VARIANT, OMP, say = p4.RES, p4.VARIANT, p4.OMP, p4.say
LONG, SHORT = "LongCompacted", "ShortPlain"
rows = []


class Model:
    """An OpenAI-compatible server: the main agent spawns two subagents, each of which hands in one result."""

    def __init__(self):
        self.log = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                tools = {t["function"]["name"]: t["function"].get("parameters") or {} for t in body.get("tools", [])}
                last = body["messages"][-1]
                asked = json.dumps(body["messages"])
                call, text = None, "MAIN-DONE"
                if "yield" in tools:
                    text = "SUBAGENT-DONE"
                    if last["role"] != "tool":
                        call = ("yield", {"data": "SUBAGENT-RESULT"})
                elif "task" in tools and "SPAWN-THEM" in asked and not any(m["role"] == "tool" for m in body["messages"]):
                    one = [{"name": n, "task": f"Hand in one result. You are {n}.", "solutionSpace": "one fixed answer"} for n in (LONG, SHORT)]
                    batch = "tasks" in (tools["task"].get("properties") or {})
                    call = ("task", {"context": "# Goal\nHand in one result.", "tasks": one}) if batch else ("task", one[0])
                elif "wait" in tools and "SPAWN-THEM" in asked and sum(m["role"] == "tool" for m in body["messages"]) < 4:
                    call = ("wait", {})  # -p may end before the subagents do
                outer.log.append({"tools": sorted(tools), "last": last["role"], "said": json.dumps(last.get("content"))[:300], "answer": call[0] if call else text})
                if call:
                    c = {"index": 0, "id": f"call_{len(outer.log)}", "type": "function", "function": {"name": call[0], "arguments": json.dumps(call[1])}}
                    parts = [({"role": "assistant", "tool_calls": [c]}, None), ({}, "tool_calls")]
                else:
                    parts = [({"role": "assistant", "content": text}, None), ({}, "stop")]
                out = "".join("data: " + json.dumps({"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m",
                                                     "choices": [{"index": 0, "delta": d, "finish_reason": f}]}) + "\n\n"
                              for d, f in parts) + "data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out.encode())

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def add(case, **k):
    rows.append({"variant": VARIANT, "case": case, **k})
    say("ROW", json.dumps(rows[-1]))


def picture(t, name):
    text = t.screen()
    (RES / f"screen-{VARIANT}-{name}.txt").write_text(text)
    return text


def switch(t, name, expect):
    """Open the hub, find agent `name`, press Enter; say what the user then sees."""
    t.keys("C-s")
    t.wait(f"the hub with {name}", lambda: name in t.screen(), 30)
    t.keys("/")
    time.sleep(0.5)
    t.keys(name, literal=True)
    time.sleep(0.5)
    t.keys("Enter")
    time.sleep(0.7)
    picture(t, f"{name}-1-hub")
    t.keys("Enter")
    end, seen = time.time() + 25, False
    while time.time() < end and not seen:
        time.sleep(0.5)
        seen = expect in t.screen()
    time.sleep(1.5)
    screen = picture(t, f"{name}-2-after-enter")
    lines = [x.strip() for x in screen.splitlines() if x.strip()]
    notice = [x[:200] for x in lines if any(w in x for w in ("Cannot", "cannot", "not loaded", "Failed", "failed", "Error"))]
    everything = t.everything()
    add(f"view of {name}", **{f"{expect} is on the screen": seen, "what the screen says went wrong": notice,
                              "times in the terminal": {w: everything.count(w) for w in ("AFTER-THE-CUT", "SUMMARY-OF-THE-BULK", "SUBAGENT-RESULT")},
                              "last lines": lines[-6:]})
    return seen


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    model = Model()
    t = p4.Term("focus", {})
    agent = t.home / ".omp" / "agent"
    models = json.loads((agent / "models.yml").read_text())
    models["providers"]["fake"]["baseUrl"] = f"http://127.0.0.1:{model.port}/v1"
    (agent / "models.yml").write_text(json.dumps(models))
    try:
        p = subprocess.run([*OMP, "--no-title", "--no-lsp", "--no-extensions", "-p", "SPAWN-THEM"], env=t.env, cwd=t.work, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=180)
        say("first run:", p.returncode, p.stdout[-400:], p.stderr[-800:])
        files = sorted((agent / "sessions").rglob("*.jsonl"))
        say("files:", [str(f.relative_to(agent)) for f in files])
        long = [f for f in files if LONG in f.name]
        if not long:
            raise RuntimeError(f"UNKNOWN: no stored session of {LONG}; requests: {json.dumps(model.log)[:1500]}")
        g = subprocess.run([p4.BUN, str(HERE / "grow-session.ts"), p4.TREE, str(long[0])], env=t.env, cwd=t.work, capture_output=True, text=True)
        if g.returncode:
            raise RuntimeError(f"UNKNOWN: the long session was not made: {g.stderr[-600:]}")
        add("set-up", **json.loads(g.stdout.strip().splitlines()[-1]), bytes=long[0].stat().st_size)
        t.start()
        t.omp()
        t.wait("the main session", lambda: "MAIN-DONE" in t.screen(), 90)
        time.sleep(2)
        for name, expect in ((SHORT, "SUBAGENT-RESULT"), (LONG, "AFTER-THE-CUT")):
            try:
                switch(t, name, expect)
            except RuntimeError as e:
                picture(t, f"{name}-stuck")
                add(f"view of {name}", error=str(e)[:900])
            for _ in range(3):  # leave the hub, if it is still open
                t.keys("Escape")
                time.sleep(0.6)
            picture(t, f"{name}-3-left")
        for f in (agent.parent / "logs").glob("*.log"):
            text = f.read_text(errors="replace")
            (RES / "logs" / f"{VARIANT}-{f.name}").write_text(text[-200000:])
    except Exception as e:
        add("set-up", error=f"UNKNOWN: {type(e).__name__}: {e}"[:1800])
    finally:
        t.stop()
    (RES / f"probe6-{VARIANT}.json").write_text(json.dumps({"rows": rows, "requests": model.log}, indent=1))


main()
