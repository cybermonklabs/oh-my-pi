#!/usr/bin/env python3
"""The real omp in a real terminal: the user returns from a subagent's view to the main session, and during that switch the
main session gets two replies and is compacted. The first reply is then behind the compaction's divider and must not stand
below it. LT_VARIANT names the build, LT_OMP is its argv as JSON.

A main session of some 40 MB, reopened from its newest compaction, loads its history on the first return, which makes the
switch long enough to hit. The model server holds the first reply until the probe releases it, `offset` seconds after Esc.
"""
import http.server
import importlib.util
import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("probe4", HERE / "probe4.py")
p4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p4)
RES, VARIANT, OMP, say = p4.RES, p4.VARIANT, p4.OMP, p4.say
rows = []
# probe_signs.py puts its own cases on this set-up.
MORE, CASES = lambda home: None, None


class Model:
    def __init__(self):
        self.log, self.release, self.mode, self.compact = [], threading.Event(), "set-up", True
        self.second = threading.Event()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                tools = {t["function"]["name"]: t["function"].get("parameters") or {} for t in body.get("tools", [])}
                last, asked = body["messages"][-1], json.dumps(body["messages"])
                results = sum(m["role"] == "tool" for m in body["messages"])
                call, text, tokens = None, "SUBAGENT-DONE", 2000
                if outer.mode == "set-up" and "SPAWN-IT" in asked:
                    one = {"name": "Helper", "task": "Say done.", "solutionSpace": "one fixed answer"}
                    batch = "tasks" in ((tools.get("task") or {}).get("properties") or {})
                    if results == 0:
                        call = ("task", {"context": "# Goal\nSay done.", "tasks": [one]} if batch else one)
                    elif "wait" in tools and results < 4:
                        call = ("wait", {})
                    else:
                        text = "MAIN-DONE"
                elif outer.mode == "race":
                    if last["role"] == "tool":
                        text, tokens = "KEPT-REPLY", 98000 if outer.compact else 3000
                    elif "GO-NOW" in json.dumps(last.get("content")) and "read" in tools:
                        outer.log.append({"at": time.time(), "held": True})
                        outer.release.wait(120)
                        text, call = "BEHIND-THE-DIVIDER", ("read", {"path": "note.txt"})
                    else:
                        text = "SUMMARY-OF-THE-RACE"
                elif outer.mode == "signs":
                    said = json.dumps(last.get("content"))
                    run = "A" if "GO-NOW" in said else "B" if "SECOND-RUN" in said else None
                    text = "NOTED"
                    if run and "read" in tools:
                        outer.log.append({"at": time.time(), "held": True, "run": run})
                        (outer.release if run == "A" else outer.second).wait(120)
                        text = f"{run}-OVER"
                outer.log.append({"at": time.time(), "last": last["role"], "said": json.dumps(last.get("content"))[-120:], "answer": call[0] if call else text})
                parts = [({"role": "assistant", "content": text if not call or outer.mode == "race" else ""}, None)]
                if call:
                    parts.append(({"tool_calls": [{"index": 0, "id": f"call_{len(outer.log)}", "type": "function",
                                                   "function": {"name": call[0], "arguments": json.dumps(call[1])}}]}, None))
                parts.append(({}, "tool_calls" if call else "stop"))
                chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
                usage = {**chunk({}, None), "choices": [], "usage": {"prompt_tokens": tokens, "completion_tokens": 5, "total_tokens": tokens + 5}}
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


def add(case, **k):
    rows.append({"variant": VARIANT, "case": case, **k})
    say("ROW", json.dumps(rows[-1]))


def configure(home, port):
    agent = home / ".omp" / "agent"
    models = json.loads((agent / "models.yml").read_text())
    provider = models["providers"]["fake"]
    provider["baseUrl"] = f"http://127.0.0.1:{port}/v1"
    provider["models"][0].update(contextWindow=100000)
    (agent / "models.yml").write_text(json.dumps(models))
    (agent / "config.yml").write_text(json.dumps({
        "modelRoles": {"default": "fake/m"}, "retry": {"enabled": False}, "startup": {"quiet": True, "setupWizard": False}, "setupVersion": 3,
        "compaction": {"enabled": True, "methodOrder": ["soft"], "asyncEnabled": False, "autoContinue": False, "keepRecentTokens": 1}}))


def stored(home):
    """The main session's own file: its subagents' files are in a directory of its name."""
    return [f for f in (home / ".omp" / "agent" / "sessions").rglob("*.jsonl") if f.parent.parent.name == "sessions"]


def saved(template):
    return template.dir / "saved-home"


def ended_away(t, model, offset, released, shown):
    """The run ended while the subagent's view was open: does the main view say so 20 s later, and does it take a prompt?"""
    time.sleep(20)
    status = lambda: [x.strip()[:60] for x in t.screen().splitlines() if "/template/work" in x]
    first = status()
    time.sleep(3)
    second = status()
    logs = "".join(f.read_text(errors="replace") for f in (t.home / ".omp").rglob("*.log"))
    answers = [x["answer"] for x in model.log if "answer" in x]
    t.keys("NEXT-PROMPT", literal=True)
    t.keys("Enter")
    time.sleep(10)
    after = status()
    return {"offset": offset, "compaction": model.compact, "dividers": t.everything().count("compacted"), "status after 20 s": first, "and 3 s later": second,
            "still working": any(re.match(r"[\u2801-\u28ff]", x) for x in first + second), "ends in the log": logs.count('"message":"agent_end maintenance routing"'),
            "answers before": answers, "next prompt reached the model": any("NEXT-PROMPT" in x.get("said", "") for x in model.log), "status after the next prompt": after}


def attempt(template, model, offset):
    t = p4.Term(f"race{offset}-{time.time_ns()}", {})
    shutil.rmtree(t.home)
    # The same HOME path for each try, put back from the copy: the session's stored path must stay true.
    t.home = template.home
    t.env["HOME"] = str(t.home)
    shutil.rmtree(t.home)
    # Without the sockets of the template's own background process.
    shutil.copytree(saved(template), t.home, symlinks=True)
    # The session belongs to a working directory: use the template's.
    t.work = template.work
    model.release.clear()
    model.log.clear()
    try:
        t.start()
        # By its file: --continue may pick another session, and an empty one looks like a start that hangs.
        t.keys(" ".join([*OMP, "--no-lsp", "--no-extensions", "--resume", str(stored(t.home)[0])]), literal=True)
        t.keys("Enter")
        t.wait("the main session", lambda: "AFTER-THE-CUT" in t.everything(), 90)
        time.sleep(1.5)
        t.keys("GO-NOW", literal=True)
        t.keys("Enter")
        t.wait("the request that is held", lambda: any(x.get("held") for x in model.log), 60)
        t.keys("C-s")
        t.wait("the hub", lambda: "Helper" in t.screen(), 30)
        t.keys("/")
        time.sleep(0.4)
        t.keys("Helper", literal=True)
        time.sleep(0.4)
        t.keys("Enter")
        time.sleep(0.5)
        t.keys("Enter")
        t.wait("the subagent's view", lambda: "SUBAGENT-DONE" in t.screen() and "AFTER-THE-CUT" not in t.screen(), 40)
        time.sleep(1)
        if offset < 0:
            model.release.set()
            time.sleep(-offset)
        pressed = t.keys("Escape")
        if offset >= 0:
            time.sleep(max(0, pressed + offset - time.time()))
            model.release.set()
        released = time.time()
        t.wait("the main session again", lambda: "KEPT-REPLY" in t.everything(), 60, 0.02)
        shown = time.time()
        if offset < 0:
            return ended_away(t, model, offset, released, shown)
        time.sleep(4)
        t.quiet()
        text = t.everything()
        lines = text.splitlines()
        dividers = [n for n, x in enumerate(lines) if "compacted" in x]
        file = stored(t.home)[0]
        types = [json.loads(x).get("type") for x in file.read_text().splitlines()[-12:]]
        below = "\n".join(lines[dividers[-1]:]) if dividers else ""
        got = {"offset": offset, "released_after_esc": round(released - pressed, 2), "main_view_after_esc": round(shown - pressed, 2),
               "dividers": len(dividers), "last_entries": types, "BEHIND above the last divider": text.count("BEHIND-THE-DIVIDER") - below.count("BEHIND-THE-DIVIDER"),
               "BEHIND below the last divider": below.count("BEHIND-THE-DIVIDER"), "KEPT below or above": text.count("KEPT-REPLY"),
               "answers": [x["answer"] for x in model.log if "answer" in x]}
        if below.count("BEHIND-THE-DIVIDER") or offset in (-3, 0):
            (RES / f"race-{VARIANT}-{offset}.txt").write_text("\n".join(lines[max(0, len(lines) - 120):]))
        return got
    except RuntimeError as e:
        logs = sorted((t.home / ".omp").rglob("*.log"))
        (RES / f"race-{VARIANT}-{offset}-stuck.txt").write_text(
            t.everything()[-20000:] + "\n--- sessions\n" + "\n".join(f"{f} {f.stat().st_size}" for f in (t.home / ".omp" / "agent" / "sessions").rglob("*.jsonl"))
            + "".join(f"\n--- {f}\n{f.read_text(errors='replace')[-6000:]}" for f in logs[-3:]))
        return {"offset": offset, "error": str(e)[:700], "answers": [x["answer"] for x in model.log if "answer" in x]}
    finally:
        model.release.set()
        out = subprocess.run(["ps", "-eo", "pid="], capture_output=True, text=True).stdout
        for pid in map(int, out.split()):
            try:
                if f"HOME={t.home}\0" in Path(f"/proc/{pid}/environ").read_text(errors="replace") and pid != os.getpid():
                    os.kill(pid, 9)
            except OSError:
                pass
        t.stop()
        time.sleep(1)


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    model = Model()
    template = p4.Term("template", {})
    (template.work / "note.txt").write_text("a note\n")
    configure(template.home, model.port)
    MORE(template.home)
    try:
        p = subprocess.run([*OMP, "--no-title", "--no-lsp", "--no-extensions", "-p", "SPAWN-IT"], env=template.env, cwd=template.work,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=180)
        say("first run:", p.returncode, p.stdout[-300:], p.stderr[-600:])
        files = stored(template.home)
        if len(files) != 1:
            raise RuntimeError(f"UNKNOWN: {len(files)} main sessions: {files}")
        g = subprocess.run([p4.BUN, str(HERE / "grow-session.ts"), p4.TREE, str(files[0]), "600"], env=template.env, cwd=template.work,
                           capture_output=True, text=True)
        if g.returncode:
            raise RuntimeError(f"UNKNOWN: the long session was not made: {g.stderr[-600:]}")
        add("set-up", **json.loads(g.stdout.strip().splitlines()[-1]), bytes=files[0].stat().st_size)
        shutil.copytree(template.home, saved(template), symlinks=True, ignore=shutil.ignore_patterns("*.sock", "run"))
        if CASES:
            CASES(template, model)
            return
        model.mode = "race"
        tries = []
        for offset, model.compact in [(o, c) for c in (True, False) for o in (-1, -3, -3, -8)]:
            tries.append(attempt(template, model, offset))
            say("   ", json.dumps(tries[-1]))
            if len(tries) == 2 and all("error" in x for x in tries):
                break
        add("a run that ends while the subagent's view is open", tries=len(tries), read=sum("error" not in x for x in tries), still_working=sum(bool(x.get("still working")) for x in tries), each=tries)
        done = []
        add("(not in this run)", tries=0, read=len(done),
            with_a_message_below_the_divider=0)
    except Exception as e:
        add("set-up", error=f"UNKNOWN: {type(e).__name__}: {e}"[:1800], log=model.log[-8:])
    (RES / f"probe7-{VARIANT}.json").write_text(json.dumps(rows, indent=1))


main()
