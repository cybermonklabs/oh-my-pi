#!/usr/bin/env python3
"""Runs a built omp against a scripted model server on 127.0.0.1 and against settings files. CT_VARIANT names the build,
CT_OMP is its path. It judges nothing: the reader compares the rows of the builds and of the cases.

jobs      A subagent ends its turn while its background job still runs. How often does the model get a request, when, and
          does the subagent's report hold the job's result? `task.pendingJobs` and `wait.idleTimeout` vary.
settings  Every setting with and without an overlay file (PI_CONFIG_FILES), and what a saved setting does to a profile
          that a program of the other version reads too.
request   The tools and the size of the system prompt in the first request.
"""
import http.server
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

RES = Path(os.environ["CT_RES"])
VARIANT = os.environ["CT_VARIANT"]
OMP = os.environ["CT_OMP"]
OTHER = os.environ.get("CT_OTHER")
BASE = Path(os.environ["RUNNER_TEMP"]) / "ct"
HERE = Path(__file__).resolve().parent
MODEL = "claude-opus-4-5"
CHILD, RESULT = "CHILD-MARK", "JOB-RESULT-77"
rows = []


def say(*a):
    print(*a, flush=True)


def text_of(content):
    if isinstance(content, str):
        return content
    out = []
    for b in content or []:
        if b.get("type") == "text":
            out.append(b["text"])
        elif b.get("type") == "tool_result":
            out.append("[tool_result] " + text_of(b.get("content")))
        elif b.get("type") == "tool_use":
            out.append("[tool_use] " + b.get("name", ""))
    return "\n".join(out)


class Model:
    """Answers with what `script(who, n, body)` says: a text, or (tool name, input). `who` is parent or child; n counts its requests from 1."""

    def __init__(self, script):
        self.requests, self.counts, self.lock = [], {}, threading.Lock()
        model = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                body = json.dumps({"data": [{"id": MODEL, "type": "model", "display_name": MODEL}], "has_more": False}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("content-length") or 0))
                if not self.path.split("?")[0].endswith("/messages"):
                    return self.send_error(404)
                body = json.loads(raw)
                messages = body.get("messages") or []
                first = "\n".join(text_of(m["content"]) for m in messages[:2] if m["role"] == "user")
                who = "child" if CHILD in first else "parent"
                last = text_of(messages[-1]["content"]) if messages else ""
                with model.lock:
                    n = model.counts[who] = model.counts.get(who, 0) + 1
                    model.requests.append({"at": time.time(), "who": who, "n": n, "last": last, "bytes": len(raw),
                                           "result seen": RESULT in raw.decode(errors="replace"), "body": body if n == 1 else None})
                answer = script(who, n, last)
                if isinstance(answer, str):
                    block, stop = {"type": "text", "text": ""}, "end_turn"
                    delta = {"type": "text_delta", "text": answer}
                else:
                    block, stop = {"type": "tool_use", "id": f"toolu_{who}_{n}", "name": answer[0], "input": {}}, "tool_use"
                    delta = {"type": "input_json_delta", "partial_json": json.dumps(answer[1])}
                events = [("message_start", {"message": {"id": f"msg_{who}_{n}", "type": "message", "role": "assistant", "model": body.get("model"),
                                                         "content": [], "stop_reason": None, "stop_sequence": None,
                                                         "usage": {"input_tokens": 5, "output_tokens": 1}}}),
                          ("content_block_start", {"index": 0, "content_block": block}),
                          ("content_block_delta", {"index": 0, "delta": delta}),
                          ("content_block_stop", {"index": 0}),
                          ("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 9}}),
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
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def home_for(name, port=None, config=None):
    home = BASE / f"{VARIANT}-{name}"
    agent = home / ".omp" / "agent"
    agent.mkdir(parents=True, exist_ok=True)
    (home / "work").mkdir(exist_ok=True)
    if port:
        (agent / "models.yml").write_text(json.dumps({"providers": {"anthropic": {"baseUrl": f"http://127.0.0.1:{port}", "apiKey": "gateway-key"}}}))
    (agent / "config.yml").write_text(json.dumps(config if config is not None else {
        "modelRoles": {"default": f"anthropic/{MODEL}"}, "retry": {"enabled": False}, "compaction": {"enabled": False},
        "async": {"enabled": True}}))
    return home


def env_for(home, overlay=None):
    env = {"HOME": str(home), "PATH": "/usr/bin:/bin", "NO_COLOR": "1"}
    if overlay:
        env["PI_CONFIG_FILES"] = str(overlay)
    return env


def omp(home, *args, overlay=None, exe=None, seconds=120):
    p = subprocess.run([exe or OMP, *args], cwd=home / "work", env=env_for(home, overlay), stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, timeout=seconds)
    return p.returncode, p.stdout, p.stderr


def row(case, **got):
    rows.append({"variant": VARIANT, "case": case, **got})
    say("ROW", json.dumps(rows[-1])[:3000])


def job_case(name, settings, seconds, answer, limit):
    """`answer(n, last)` is what the child says from its third request on."""
    def script(who, n, last):
        if who == "parent":
            if n == 1:
                return "task", {"i": "start one", "context": "One job.", "tasks": [
                    {"name": "Child", "task": f"{CHILD} start the job and report its result", "solutionSpace": "one step"}]}
            return "PARENT-DONE"
        if n == 1:
            return "bash", {"i": "job", "command": f"sleep {seconds}; echo JOB-RESULT-$((70+7))", "async": True}
        if n == 2:
            return "CHILD-SAYS the job still runs"
        return answer(n, last)

    model = Model(script)
    home = home_for(name, model.port)
    overlay = home / "overlay.yml"
    overlay.write_text(json.dumps(settings))
    log = open(RES / f"{VARIANT}-{name}.stderr", "wb")
    t0 = time.time()
    p = subprocess.Popen([OMP, "--mode", "rpc", "--no-title", "--no-lsp", "--no-extensions", "--auto-approve"], cwd=home / "work",
                         env=env_for(home, overlay), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True)
    lines = []

    def read():
        with open(RES / f"{VARIANT}-{name}.jsonl", "w") as record:
            for line in p.stdout:
                record.write(line)
                try:
                    lines.append(json.loads(line))
                except ValueError:
                    pass
    threading.Thread(target=read, daemon=True).start()
    end = time.time() + 90
    while not any(m.get("type") == "ready" for m in lines) and time.time() < end and p.poll() is None:
        time.sleep(0.1)
    if not any(m.get("type") == "ready" for m in lines):
        p.kill()
        return row(name, error=f"UNKNOWN: omp was not ready (exit {p.poll()})")
    p.stdin.write(json.dumps({"id": "r1", "type": "prompt", "message": "PARENT start one subagent"}) + "\n")
    p.stdin.flush()
    # Over when the parent got the child's report and nothing has asked the model for 12 s, or at the limit.
    end = time.time() + limit
    while time.time() < end and p.poll() is None:
        with model.lock:
            report = [r for r in model.requests if r["who"] == "parent" and reported(r)]
            last_at = model.requests[-1]["at"] if model.requests else time.time()
        if report and time.time() - last_at > 12:
            break
        time.sleep(0.5)
    p.kill()
    p.wait()
    child = [r for r in model.requests if r["who"] == "child"]
    if not child:
        return row(name, error="UNKNOWN: the subagent sent no request", last=[r["last"][-600:] for r in model.requests[-2:]])
    start = child[0]["at"]
    reports = [r for r in model.requests if r["who"] == "parent" and reported(r)]
    (RES / f"{VARIANT}-{name}-requests.json").write_text(json.dumps(
        [{**{k: v for k, v in r.items() if k != "body"}, "at": round(r["at"] - start, 2)} for r in model.requests], indent=1))
    row(name, settings=settings, job_seconds=seconds, child_requests=len(child),
        child_times=[round(r["at"] - start, 1) for r in child][:40],
        child_last=[r["last"][:160] for r in child[1:7]],
        child_saw_result_at=next((round(r["at"] - start, 1) for r in child if r["result seen"]), None),
        report_at=round(reports[0]["at"] - start, 1) if reports else None,
        report_holds_result=("CHILD-FINAL has it" in reports[0]["last"]) if reports else None,
        report=reports[0]["last"][:700] if reports else None,
        parent_requests=len([r for r in model.requests if r["who"] == "parent"]))


def reported(r):
    return "CHILD-FINAL" in r["last"] or "CHILD-SAYS" in r["last"]


def waits(n, last):
    return "CHILD-FINAL has it: " + RESULT if RESULT in last else ("wait", {"i": "wait for the job"})


def writes(n, last):
    return "CHILD-FINAL has it: " + RESULT if RESULT in last else f"CHILD-SAYS the job still runs, turn {n}"


def jobs():
    decided = {"task": {"pendingJobs": "block"}, "wait": {"idleTimeout": "30m"}}
    job_case("decided-job-40s-model-waits", decided, 40, waits, 120)
    job_case("decided-job-40s-model-writes-text", decided, 40, writes, 150)
    job_case("block-ladder-job-40s-model-waits", {"task": {"pendingJobs": "block"}}, 40, waits, 120)
    job_case("defaults-job-40s-model-waits", {}, 40, waits, 120)
    job_case("decided-job-400s-model-writes-text", decided, 400, writes, 240)


def listing(home, overlay=None, exe=None):
    code, out, err = omp(home, "config", "list", "--json", overlay=overlay, exe=exe)
    try:
        return json.loads(out), err
    except ValueError:
        return None, f"exit {code}: {out[:300]} {err[:600]}"


def flat(tree):
    """`config list --json` as {key: value}."""
    out = {}
    for k, v in (tree or {}).items():
        out[k] = v.get("value") if isinstance(v, dict) and "value" in v else v
    return out


def settings():
    overlay = HERE / "overlay.yml"
    home = home_for("settings", config={})
    plain, err_plain = listing(home)
    ours, err_ours = listing(home, overlay)
    if not plain or not ours:
        return row("settings", error="UNKNOWN: no list", plain=err_plain, ours=err_ours)
    a, b = flat(plain), flat(ours)
    (RES / f"{VARIANT}-settings-plain.json").write_text(json.dumps(plain, indent=1, sort_keys=True))
    (RES / f"{VARIANT}-settings-overlay.json").write_text(json.dumps(ours, indent=1, sort_keys=True))
    row("settings: what the overlay changes", keys=len(a), changed={k: [a.get(k), b.get(k)] for k in sorted(set(a) | set(b)) if a.get(k) != b.get(k)},
        stderr_plain=err_plain[:600], stderr_overlay=err_ours[:1500])
    for value in (True, False, "on", "off"):
        one = home_for(f"secrets-{value}", config={"secrets": {"enabled": value}})
        code, out, err = omp(one, "config", "get", "secrets.enabled", "--json")
        row(f"secrets.enabled written as {json.dumps(value)}", got=out.strip()[:300], exit=code, stderr=err[:300])
    # A profile that both versions use: this build saves another setting, then the other build reads the file.
    if OTHER:
        shared = home_for("shared", config={"secrets": {"enabled": True}, "codexResets": {"autoRedeem": "yes"}, "task": {"maxRecursionDepth": 3}})
        file = shared / ".omp" / "agent" / "config.yml"
        before, _ = listing(shared, exe=OTHER)
        code, out, err = omp(shared, "config", "set", "defaultThinkingLevel", "high")
        after, err2 = listing(shared, exe=OTHER)
        x, y = flat(before), flat(after)
        row("a profile of both versions: this build saves a setting, the other reads", saved=[code, out[:200], err[:300]], file=file.read_text()[:1500],
            other_reads={k: [x.get(k), y.get(k)] for k in sorted(set(x) | set(y)) if x.get(k) != y.get(k)}, other_stderr=err2[:600])


def request():
    for name, extra in (("plain", None), ("overlay", HERE / "overlay.yml")):
        model = Model(lambda who, n, last: "done")
        home = home_for(f"request-{name}", model.port)
        code, out, err = omp(home, "-p", "--no-title", "--no-lsp", "hello", overlay=extra)
        first = next((r["body"] for r in model.requests if r["body"]), None)
        if not first:
            row(f"request: {name}", error=f"UNKNOWN: no request (exit {code})", stderr=err[:800])
            continue
        system = text_of(first.get("system"))
        (RES / f"{VARIANT}-request-{name}.json").write_text(json.dumps(first, indent=1))
        row(f"request: {name}", requests=len(model.requests), tools={t["name"]: len(json.dumps(t)) for t in first.get("tools") or []},
            system_chars=len(system), message_chars=len(json.dumps(first["messages"])), xd=len(re.findall("xd://", json.dumps(first))),
            properties={t["name"]: sorted((t.get("input_schema") or {}).get("properties") or {}) for t in first.get("tools") or []}, stderr=err[:400])


RES.mkdir(parents=True, exist_ok=True)
BASE.mkdir(parents=True, exist_ok=True)
say("VERSION", subprocess.run([OMP, "--version"], capture_output=True, text=True, env={"HOME": str(BASE), "PATH": "/usr/bin:/bin"}).stdout.strip())
for part in (settings, request, jobs):
    try:
        part()
    except Exception as e:
        row(part.__name__, error=f"UNKNOWN: {type(e).__name__}: {e}"[:1500])
(RES / f"rows-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
sys.exit(0)
