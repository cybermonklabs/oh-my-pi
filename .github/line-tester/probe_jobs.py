#!/usr/bin/env python3
"""A subagent that ends its turn while its background job runs, with a scripted model: it starts the job, ends its turn, and
answers each further message with plain text until the job's result has come. How many requests does that make, and does the
parent get the result? Then the same with a model that reads the job first, with limits of the wait, with a message or a stop
during it, and with jobs that end just when the reminder goes out. LT_VARIANT names the build, LT_OMP is its argv as JSON."""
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
REMINDER = "You cannot finish while"


def text_of(m):
    c = m.get("content")
    return c if isinstance(c, str) else "\n".join(x.get("text", "") for x in c or [] if x.get("type") == "text")


def job(seconds, n=42):
    return f"sleep {seconds}; echo RESULT-$((40+{n - 40}))"


def pause(seconds):
    return ("bash", {"command": f"python3 -c 'import time; time.sleep({seconds})'"})


class Model:
    """`jobs`: what the subagent starts in its first turn. `reads`: it reads the job after a reminder before it answers.
    `script`: the parent's calls after `task`; `waits`: it then waits for the subagent."""

    def __init__(self, delay, limit, jobs, reads=False, script=(), waits=True):
        self.sub, self.main = [], []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                tools = {t["function"]["name"]: t["function"].get("parameters") or {} for t in body.get("tools", [])}
                said = body["messages"]
                everything, last = "\n".join(map(text_of, said)), said[-1]
                called = [c["function"]["name"] for m in said for c in m.get("tool_calls") or []]
                calls, text, came = [], "NOTED", time.time()
                if body["model"] == "s":
                    if len(outer.sub) >= limit:
                        self.send_error(400, "the probe's limit of requests")
                        return
                    new = text_of(last)
                    if "bash" not in called:
                        calls = [("bash", {"command": c, "async": True}) for c in jobs]
                    else:
                        time.sleep(delay)
                        results = sorted(set(re.findall(r"RESULT-4\d", everything)))
                        one = re.search(REMINDER + r".*still running: (\S+) \(", new)
                        if reads and one and last["role"] == "user":
                            calls = [("read", {"path": f"proc://{one.group(1)}"})]
                        elif "QUESTION" in new and last["role"] == "user":
                            text = "ANSWER"
                        elif results:
                            text = f"The command printed {' and '.join(results)}."
                        else:
                            text = "STARTED" if "STARTED" not in "\n".join(text_of(m) for m in said if m["role"] == "assistant") else "STILL-RUNNING"
                    outer.sub.append({"at": came, "last": last["role"], "said": new[:500], "answer": calls[0][0] if calls else text})
                else:
                    done = len([c for c in called if c != "task"])
                    if "task" not in called:
                        one = {"name": "Jobber", "task": "Run the command.", "solutionSpace": "one fixed command"}
                        batch = "tasks" in ((tools.get("task") or {}).get("properties") or {})
                        calls = [("task", {"context": "# Goal\nRun it.", "tasks": [one]} if batch else one)]
                    elif done < len(script):
                        calls = [script[done]]
                    elif waits and last["role"] == "tool" and "wait" in tools and not outer.sub_done(everything):
                        calls = [("wait", {})]
                    else:
                        text = "PARENT-DONE"
                    outer.main.append({"at": came, "last": last["role"], "said": text_of(last)[:900], "answer": f"{calls[0][0]} {json.dumps(calls[0][1])[:120]}" if calls else text})
                parts = [({"role": "assistant", "content": "" if calls else text}, None)]
                for k, (name, args) in enumerate(calls):
                    parts.append(({"tool_calls": [{"index": k, "id": f"call_{time.time_ns()}_{k}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}, None))
                parts.append(({}, "tool_calls" if calls else "stop"))
                chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": body["model"], "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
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

    @staticmethod
    def sub_done(everything):
        return re.search(r"<task-result|the probe's limit", everything)


def run(name, setting="block", delay=1.0, jobs=(job(30),), task=None, idle=None, seconds=240, **k):
    model = Model(delay, 900, list(jobs), **k)
    p4.MORE_CONFIG.clear()
    p4.MORE_CONFIG.update({"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}, "modelRoles": {"default": "fake/p"}, **({"wait": {"idleTimeout": idle}} if idle else {}),
                           "task": {"agentModelOverrides": {"task": "fake/s"}, **({"pendingJobs": setting} if setting else {}), **(task or {})}})
    t = p4.Term("jobs-" + re.sub(r"\W+", "-", name), {})
    f = t.home / ".omp" / "agent" / "models.yml"
    m = json.loads(f.read_text())
    one = m["providers"]["fake"]["models"][0]
    m["providers"]["fake"].update(baseUrl=f"http://127.0.0.1:{model.port}/v1", models=[{**one, "id": "p", "name": "P"}, {**one, "id": "s", "name": "S"}])
    f.write_text(json.dumps(m))
    began, row = time.time(), {}
    try:
        p = subprocess.run([*OMP, "--no-title", "--no-lsp", "--no-extensions", "-p", "GO"], env=t.env, cwd=t.work, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=seconds)
        row = {"exit": p.returncode, "stdout": p.stdout[-300:], "stderr": p.stderr[-400:]}
    except subprocess.TimeoutExpired as e:
        row = {"error": f"{seconds} s were not enough", "stdout": str(e.stdout)[-300:]}
    model.server.shutdown()
    sub, every = model.sub, [re.search(r"\+(\d)\)", c) for c in jobs]
    for x in sub + model.main:
        x["at"] = round(x["at"] - began, 1)
    wanted = {f"RESULT-{40 + int(x.group(1))}" for x in every if x}
    parent = "\n".join(x["said"] for x in model.main)
    if not sub:
        row["UNKNOWN"] = "the subagent made no request"
    p4.row(name, took=round(time.time() - began, 1), subagent_requests=len(sub), reminders=[x["at"] for x in sub if REMINDER in x["said"] and x["last"] == "user"],
           parent_saw_every_result=wanted <= set(re.findall(r"RESULT-4\d", parent)), first=sub[:9], final=sub[9:][-2:], main=model.main, **row)
    (RES / f"probe-jobs-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    if os.environ.get("LT_CASES") == "budget":
        # The stop comes at 1.5 times the budget: at the fifth request for 3. The job outlives all of it, so a report that comes
        # before the job's end was asked for at the budget.
        ask = lambda n: ("write", {"path": "agent://Jobber", "content": f"QUESTION {n}: which build is it?"})
        quiet = {"softRequestBudget": 3, "softRequestBudgetNotice": False}
        for again in (1, 2, 3):
            run(f"budget 3, two messages during the wait, try {again}", jobs=[job(60)], idle="none", task=quiet, script=[pause(6), ask(1), pause(4), ask(2)])
        run("budget 3 with its notice, two messages", jobs=[job(60)], idle="none", task={"softRequestBudget": 3}, script=[pause(6), ask(1), pause(4), ask(2)])
        run("budget 3, two of three jobs end during the wait", jobs=[job(8, 41), job(12, 43), job(60, 42)], idle="none", task=quiet)
        run("budget 3, no message: the job ends below the budget", jobs=[job(30)], idle="none", task=quiet)
        run("budget 2: reached by the answer to the reminder", jobs=[job(60)], idle="none", task={"softRequestBudget": 2, "softRequestBudgetNotice": False})
        run("budget 3, two messages, wait.idleTimeout as it is", jobs=[job(60)], task=quiet, script=[pause(6), ask(1), pause(4), ask(2)])
        return
    for value, delay in (("block", 1.0), ("block", 0.05), ("handoff", 1.0), (None, 1.0)):
        run(f"task.pendingJobs {value}, the model takes {delay} s", value, delay)
    run("reads the job after each reminder, then text", reads=True)
    run("wait.idleTimeout 1m, a job of 100 s", jobs=[job(100)], idle="1m")
    run("wait.idleTimeout 10s, a job of 35 s", jobs=[job(35)], idle="10s")
    run("wait.idleTimeout none", idle="none")
    run("two jobs, 10 s and 30 s", jobs=[job(10, 41), job(30, 42)])
    run("a message during the wait", script=[pause(8), ("write", {"path": "agent://Jobber", "content": "QUESTION: which build is it?"})])
    run("two messages, 0.1 s apart", script=[pause(8), ("write", {"path": "agent://Jobber", "content": "QUESTION one"}), pause(0.1), ("write", {"path": "agent://Jobber", "content": "QUESTION two"})])
    run("a message at the budget", script=[pause(8), ("write", {"path": "agent://Jobber", "content": "QUESTION: which build is it?"})], task={"softRequestBudget": 2, "softRequestBudgetNotice": False}, idle="none")
    # A real process as the job, so that what a stop leaves is seen; the last message asks a stopped agent again.
    long = "python3 -c \"import time; time.sleep(30); print('RESULT-' + str(40+2))\""
    look = ("bash", {"command": "pgrep -af '[t]ime.sleep.30' || echo NO-JOB-PROCESS"})
    run("the parent stops it during the wait", jobs=[long], waits=False,
        script=[pause(8), look, ("write", {"path": "proc://Jobber/kill", "content": ""}), pause(4), look, ("write", {"path": "agent://Jobber", "content": "QUESTION after the stop"}), pause(5), look])
    for tenths in range(4, 26, 2):
        run(f"race: the job takes {tenths / 10} s, the model 0.5 s", delay=0.5, jobs=[job(tenths / 10)], seconds=60)
    for tenths in range(1, 9):
        run(f"race: the job takes {tenths / 10} s, the model 0.05 s", delay=0.05, jobs=[job(tenths / 10)], seconds=60)


main()
