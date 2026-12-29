#!/usr/bin/env python3
"""The working sign and the clock (`time_spent`) of the status line around a visit to a subagent's view, in a real terminal.
Each case also runs without the visit: the clock must then show the same. LT_VARIANT names the build, LT_OMP is its argv."""
import http.server
import importlib.util
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("probe4", HERE / "probe4.py")
p4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p4)
RES, VARIANT, OMP = p4.RES, p4.VARIANT, p4.OMP


def text_of(m):
    c = m.get("content")
    return c if isinstance(c, str) else "\n".join(x.get("text", "") for x in c or [] if x.get("type") == "text")


class Model:
    """What the last message says decides the answer: `HOLD-n-NAME` is answered with NAME-DONE after n seconds."""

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
                said = text_of(last)
                call, text = None, "NOTED"
                hold = re.findall(r"HOLD-(\d+)-(\w+)", said)
                spawn = re.search(r"SPAWN-(\d+)", said)
                job = re.search(r"JOB-(\d+)-(\d+)", said)
                if "<composer-prediction>" in said:
                    text = ""
                elif last["role"] == "user" and spawn:
                    one = {"name": "Helper", "task": f"HOLD-{spawn[1]}-SUB", "solutionSpace": "one fixed answer"}
                    batch = "tasks" in ((tools.get("task") or {}).get("properties") or {})
                    call = ("task", {"context": "# Goal\nSay done.", "tasks": [one]} if batch else one)
                elif last["role"] == "user" and job:
                    call = ("bash", {"command": f"sleep {job[1]}; echo HOLD-{job[2]}-B", "async": True})
                elif hold and not (last["role"] == "tool" and "background" in said):
                    seconds, name = hold[-1]
                    outer.log.append({"began": time.time(), "name": name})
                    time.sleep(int(seconds))
                    text = f"{name}-DONE"
                    outer.log.append({"ended": time.time(), "name": name})
                outer.log.append({"at": time.time(), "last": last["role"], "said": said[-160:], "answer": call[0] if call else text})
                parts = [({"role": "assistant", "content": "" if call else text}, None)]
                if call:
                    parts.append(({"tool_calls": [{"index": 0, "id": f"call_{time.time_ns()}", "type": "function",
                                                   "function": {"name": call[0], "arguments": json.dumps(call[1])}}]}, None))
                parts.append(({}, "tool_calls" if call else "stop"))
                chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
                usage = {**chunk({}, None), "choices": [], "usage": {"prompt_tokens": 2000, "completion_tokens": 5, "total_tokens": 2005}}
                out = "".join("data: " + json.dumps(x) + "\n\n" for x in [*(chunk(d, f) for d, f in parts), usage]) + "data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(out.encode())))
                self.end_headers()
                try:
                    self.wfile.write(out.encode())
                except OSError:
                    pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def began(self, name):
        return next((x["began"] for x in self.log if x.get("name") == name and "began" in x), None)

    def ended(self, name):
        return next((x["ended"] for x in self.log if x.get("name") == name and "ended" in x), None)


class Omp:
    def __init__(self, name, model, spawn):
        self.model = model
        model.log.clear()
        p4.MORE_CONFIG.clear()
        p4.MORE_CONFIG.update({"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False},
                               "statusLine": {"preset": "custom", "leftSegments": ["pi", "model", "path", "time_spent"], "rightSegments": []}})
        self.t = t = p4.Term(name, {})
        f = t.home / ".omp" / "agent" / "models.yml"
        m = json.loads(f.read_text())
        m["providers"]["fake"]["baseUrl"] = f"http://127.0.0.1:{model.port}/v1"
        f.write_text(json.dumps(m))
        t.start()
        t.keys(" ".join([*OMP, "--no-lsp", "--no-extensions", "--no-title"]), literal=True)
        t.keys("Enter")
        t.wait("omp's status line", lambda: self.line(), 60)
        time.sleep(2)
        self.say(f"SPAWN-{spawn}")
        t.wait("the subagent's request", lambda: model.began("SUB"), 60)

    def say(self, text, key="Enter"):
        self.t.keys(text, literal=True)
        time.sleep(0.15)
        return self.t.keys(key)

    def line(self):
        return next((x.strip() for x in reversed(self.t.screen().splitlines()) if "\u2b22" in x), "")

    def read(self, label):
        """Three looks within half a second: the sign, and the clock in seconds."""
        looks, rows = [], []
        for _ in range(3):
            looks.append(self.line())
            rows.append(next((x.strip()[:80] for x in self.t.screen().splitlines() if re.search(r"Working\u2026|Working\.\.\.|Waiting for|Delivering queued", x) and "\u2b22" not in x), ""))
            time.sleep(0.2)
        tail = looks[-1].split("work", 1)[-1]
        m = re.search(r"(?:(\d+)h)?\s*(?:(\d+)m)?\s*(\d+)(?:\.\d+)?s", tail)
        return {"when": label, "at": time.time(), "works": sum(bool(re.search(r"[\u2801-\u28ff]", x)) for x in looks) >= 2,
                "clock": int(m[1] or 0) * 3600 + int(m[2] or 0) * 60 + int(m[3]) if m else None, "row": sum(map(bool, rows)) >= 2, "row text": rows[-1], "line": looks[-1][:110]}

    def open(self):
        t = self.t
        t.keys("C-s")
        t.wait("the hub", lambda: "Helper" in t.screen(), 30)
        t.keys("/")
        time.sleep(0.3)
        t.keys("Helper", literal=True)
        time.sleep(0.3)
        t.keys("Enter")
        time.sleep(0.4)
        t.keys("Enter")
        t.wait("the subagent's view", lambda: "HOLD-" in t.screen() and "SPAWN-" not in t.screen(), 40)

    def back(self):
        pressed = self.t.keys("Escape")
        self.t.wait("the main view", lambda: "SPAWN-" in self.t.screen(), 30, 0.02)
        return pressed

    def end(self):
        out = subprocess.run(["ps", "-eo", "pid="], capture_output=True, text=True).stdout
        for pid in map(int, out.split()):
            try:
                if f"HOME={self.t.home}\0" in Path(f"/proc/{pid}/environ").read_text(errors="replace") and pid != os.getpid():
                    os.kill(pid, 9)
            except OSError:
                pass
        self.t.stop()


def until(at):
    time.sleep(max(0, at - time.time()))


def case(name, model, spawn, act, visits=(True, False)):
    """`act(o, visit)` returns its readings; with visit=False the view stays with the main session."""
    for visit in visits:
        o, row = None, {}
        try:
            o = Omp(re.sub(r"\W+", "-", f"{name}-{visit}"), model, spawn)
            if spawn == 0:
                o.t.wait("the first run's end", lambda: model.ended("SUB"), 60)
                time.sleep(4)
            row["readings"] = act(o, visit)
        except Exception as e:
            row["error"] = f"{type(e).__name__}: {e}"[:900]
        finally:
            if o:
                o.end()
        first = model.log[0].get("at") or model.log[0].get("began") if model.log else 0
        for x in row.get("readings", []) + model.log:
            for k in ("at", "began", "ended"):
                if k in x:
                    x[k] = round(x[k] - first, 1)
        p4.row(name, visit=visit, **row, log=model.log[:])


def goes_on(o, visit):
    """1. The main run goes on at the return."""
    r = [o.read("before the run")]
    sent = o.say("HOLD-24-A")
    until(sent + 2)
    if visit:
        o.open()
    until(sent + 12)
    if visit:
        o.back()
    r += [o.read("just after the return, 12 s into the run")]
    until(sent + 18)
    r += [o.read("18 s into the run")]
    until(sent + 32)
    return r + [o.read("8 s after its end")]


def second_run(o, visit):
    """2. Run A ends, a pause, run B begins, all while the subagent is in view: a background job's result starts B."""
    r = [o.read("before the runs")]
    sent = o.say("JOB-14-20")
    until(sent + 1)
    if visit:
        o.open()
    o.t.wait("run B", lambda: o.model.began("B"), 60)
    b = o.model.began("B")
    until(b + 6)
    if visit:
        o.back()
    r += [o.read("just after the return, 6 s into run B")]
    until(b + 14)
    r += [o.read("14 s into run B")]
    until(b + 28)
    return r + [o.read("8 s after its end")]


def ends_in_view(o, visit):
    """3a. A subagent that has worked for a while is opened, and ends while the user looks."""
    began = o.model.began("SUB")
    until(began + 15)
    if not visit:
        return []
    o.open()
    r = [o.read(f"the subagent's view, {time.time() - began:.1f} s after its start")]
    until(began + 25)
    r += [o.read("25 s after its start")]
    until(began + 38)
    r += [o.read("8 s after its end")]
    o.back()
    time.sleep(3)
    return r + [o.read("back in the main view")]


def ends_away(o, visit):
    """3b. The subagent is opened, the user goes back, it ends, and it is opened again."""
    began = o.model.began("SUB")
    if not visit:
        return []
    until(began + 5)
    o.open()
    r = [o.read(f"the subagent's view, {time.time() - began:.1f} s after its start")]
    o.back()
    until(began + 36)
    r += [o.read("the main view, 6 s after the subagent's end")]
    o.open()
    r += [o.read("the subagent's view again")]
    time.sleep(3)
    return r + [o.read("3 s later")]


def sub_goes_on(k):
    def act(o, visit):
        """5. The subagent still works at the return; the main session waits for it. Later all is over."""
        began = o.model.began("SUB")
        until(began + 4 + k * 0.7)
        o.open()
        time.sleep(2)
        o.back()
        time.sleep(0.5)
        r = [o.read(f"just after the return, {time.time() - began:.1f} s after the subagent's start")]
        until(began + 24)
        r += [o.read("24 s after its start")]
        until(began + 37)
        return r + [o.read("7 s after its end")]
    return act


def follows(gap):
    def act(o, visit):
        """Run A ends `gap` seconds after Esc (before it, when negative), and the queued message B follows at once."""
        sent = o.say("HOLD-10-A")
        time.sleep(0.7)
        o.say("HOLD-14-B", "C-q")
        if visit:
            o.open()
            a = o.model.began("A")
            until(a + 10 - gap)
            o.back()
        o.t.wait("B", lambda: o.model.began("B"), 40)
        b, r = o.model.began("B"), []
        for s in (1, 3, 6, 10):
            until(b + s)
            r += [o.read(f"{s} s into B")]
        until(b + 21)
        return r + [o.read("7 s after B's end")]
    return act


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    model = Model()
    only = os.environ.get("LT_CASES") or ""
    if only in ("", "clock"):
        case("1. the main run goes on at the return", model, 0, goes_on)
        case("2. a second main run began while the subagent was in view", model, 0, second_run)
        case("3a. the subagent ends while it is in view", model, 30, ends_in_view, (True,))
        case("3b. the subagent ends while the main session is in view", model, 30, ends_away, (True,))
    if only in ("", "subagent"):
        for k in range(8):
            case(f"5. the subagent still works at the return, try {k}", model, 30, sub_goes_on(k), (True,))
    if only in ("", "follows"):
        for gap in (-1.0, -0.5, -0.2, -0.05, 0.0, 0.05, 0.1, 0.2, 0.3, 0.5, 1.0):
            case(f"4. run A ends {gap} s after Esc, B follows at once", model, 0, follows(gap), (True, False) if gap == 0 else (True,))
    (RES / f"probe-view-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


main()
