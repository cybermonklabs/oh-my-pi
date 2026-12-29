#!/usr/bin/env python3
"""A subagent that ends its turn while its background job runs, with a scripted model: it starts the job, ends its turn, and
answers each further message with plain text until the job's result has come. How many requests does that make?
LT_VARIANT names the build, LT_OMP is its argv as JSON."""
import http.server
import importlib.util
import json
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
JOB = 30


def text_of(m):
    c = m.get("content")
    return c if isinstance(c, str) else "\n".join(x.get("text", "") for x in c or [] if x.get("type") == "text")


class Model:
    def __init__(self, delay, limit):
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
                called = {c["function"]["name"] for m in said for c in m.get("tool_calls") or []}
                call, text = None, "NOTED"
                if body["model"] == "s":
                    if len(outer.sub) >= limit:
                        self.send_error(400, "the probe's limit of requests")
                        return
                    if "bash" not in called:
                        call = ("bash", {"command": f"sleep {JOB}; echo RESULT-$((40+2))", "async": True})
                    else:
                        time.sleep(delay)
                        text = "The command printed RESULT-42." if "RESULT-42" in everything else "STARTED" if last["role"] == "tool" else "STILL-RUNNING"
                    outer.sub.append({"at": time.time(), "last": last["role"], "said": text_of(last)[:500], "answer": call[0] if call else text})
                else:
                    if "task" not in called:
                        one = {"name": "Jobber", "task": "Run the command.", "solutionSpace": "one fixed command"}
                        batch = "tasks" in ((tools.get("task") or {}).get("properties") or {})
                        call = ("task", {"context": "# Goal\nRun it.", "tasks": [one]} if batch else one)
                    elif last["role"] == "tool" and "wait" in tools and not outer.sub_done(everything):
                        call = ("wait", {})
                    else:
                        text = "PARENT-DONE"
                    outer.main.append({"at": time.time(), "last": last["role"], "said": text_of(last)[:900], "answer": call[0] if call else text})
                parts = [({"role": "assistant", "content": "" if call else text}, None)]
                if call:
                    parts.append(({"tool_calls": [{"index": 0, "id": f"call_{time.time_ns()}", "type": "function",
                                                   "function": {"name": call[0], "arguments": json.dumps(call[1])}}]}, None))
                parts.append(({}, "tool_calls" if call else "stop"))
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
        return re.search(r"RESULT-42|STARTED|STILL-RUNNING|the probe's limit", everything)


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    for value, delay in (("block", 1.0), ("block", 0.05), ("handoff", 1.0), (None, 1.0)):
        model = Model(delay, 900)
        p4.MORE_CONFIG.clear()
        p4.MORE_CONFIG.update({"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}, "modelRoles": {"default": "fake/p"},
                               "task": {"agentModelOverrides": {"task": "fake/s"}, **({"pendingJobs": value} if value else {})}})
        t = p4.Term(f"jobs-{value}-{delay}", {})
        f = t.home / ".omp" / "agent" / "models.yml"
        m = json.loads(f.read_text())
        one = m["providers"]["fake"]["models"][0]
        m["providers"]["fake"].update(baseUrl=f"http://127.0.0.1:{model.port}/v1", models=[{**one, "id": "p", "name": "P"}, {**one, "id": "s", "name": "S"}])
        f.write_text(json.dumps(m))
        began, row = time.time(), {}
        try:
            p = subprocess.run([*OMP, "--no-title", "--no-lsp", "--no-extensions", "-p", "GO"], env=t.env, cwd=t.work, stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=240)
            row = {"exit": p.returncode, "stdout": p.stdout[-300:], "stderr": p.stderr[-400:]}
        except subprocess.TimeoutExpired as e:
            row = {"error": "240 s were not enough", "stdout": str(e.stdout)[-300:]}
        sub = model.sub
        ended = next((k for k, x in enumerate(sub) if x["answer"] == "STARTED"), None)
        report = next((k for k, x in enumerate(sub) if "RESULT-42" in x["answer"]), None)
        for x in sub + model.main:
            x["at"] = round(x["at"] - began, 1)
        if not sub:
            row["UNKNOWN"] = "the subagent made no request"
        p4.row(f"task.pendingJobs {value}, the model takes {delay} s", seconds=round(time.time() - began, 1), subagent_requests=len(sub),
               requests_between_end_of_turn_and_result=None if ended is None else (len(sub) if report is None else report) - ended - 1,
               subagent_reported_the_result=report is not None, parent_saw_the_result=any("RESULT-42" in x["said"] for x in model.main),
               first=sub[:5], final=sub[-2:], main=model.main, **row)
    (RES / f"probe-jobs-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


main()
