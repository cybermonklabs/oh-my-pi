#!/usr/bin/env python3
"""Runs a built omp against a scripted model server on 127.0.0.1 and against settings files. CT_VARIANT names the build,
CT_OMP is its path. It judges nothing: the reader compares the rows of the builds and of the cases.

jobs      A subagent ends its turn while its background job still runs. How often does the model get a request, when, and
          does the subagent's report hold the job's result? `task.pendingJobs` and `wait.idleTimeout` vary.
settings  Every setting with and without an overlay file (PI_CONFIG_FILES), and what a saved setting does to a profile
          that a program of the other version reads too.
roundtrip Every setting of the published release on another value than its default, in one profile: what the published program
          reads of it before and after the program of the new line has saved one setting there, and what the new one reads.
prompts   The whole first two requests of a Claude and of a GPT model, and the first of a subagent.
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
    (RES / f"{VARIANT}-{name}-child-first.json").write_text(json.dumps(child[0]["body"], indent=1))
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
    if os.environ.get("CT_SHORT"):
        return job_case("decided-job-5s-model-waits", decided, 5, waits, 60)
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


def other_values(exe):
    """{key: a value that is not its default} for every setting `exe` lists; the keys without one go to `skipped`."""
    home = home_for("values", config={})
    plain, err = listing(home, exe=exe)
    if not plain:
        raise RuntimeError(f"no list: {err}")
    values, skipped = {}, []
    for key, entry in plain.items():
        value, kind = entry.get("value"), entry.get("type")
        if kind == "boolean":
            values[key] = not value
        elif kind == "number":
            # The first other number the program takes: some keys want 0 to 1, some a least value.
            tries = [(value or 0) + 1, (value or 0) + 100, (value or 0) / 2 + 0.1, 0.5]
            choice = next((n for n in tries if omp(home, "config", "set", key, str(n), exe=exe)[0] == 0 and listing(home, exe=exe)[0]), None)
            if choice is None:
                skipped.append(key)
            else:
                values[key] = choice
            omp(home, "config", "reset", key, exe=exe)
        elif kind == "enum":
            code, out, err = omp(home, "config", "set", key, "__none__", exe=exe)
            valid = re.search(r"Valid values: (.+)", out + err)
            choice = next((v for v in valid.group(1).strip().split(", ") if v != value), None) if valid else None
            if choice is None:
                skipped.append(key)
            else:
                values[key] = choice
        elif kind == "string":
            values[key] = "ct-text"
        elif kind == "array":
            values[key] = ["ct-one"]
        elif key in RECORDS:
            values[key] = RECORDS[key]
        else:
            skipped.append(key)
    return plain, values, skipped


# One entry for each setting that holds a map.
RECORDS = {
    "modelRoles": {"default": "anthropic/claude-opus-5-5", "smol": "anthropic/claude-sonnet-5-5:low"},
    "modelTags": {"ct": {"name": "CT", "color": "red"}},
    "providers.maxInFlightRequests": {"anthropic": 3},
    "retry.fallbackChains": {"anthropic/claude-opus-5-5": ["anthropic/claude-opus-5:xhigh"]},
    "compaction.modelThresholds": {"anthropic/*": "f367000"},
    "hindsight.retainMetadata": {"ct": "one"},
    "edit.modelVariants": {"anthropic/*": "replace"},
    "tools.approval": {"bash": "prompt"},
    "eval.envPassthrough": {"names": ["CT_ONE"], "prefixes": ["CT_"]},
    "task.agentSoftRequestBudget": {"scout": 7},
    "task.agentModelOverrides": {"scout": ["anthropic/claude-sonnet-5-5"]},
    "task.agentServiceTierOverrides": {"scout": "priority"},
    "task.agentCompactionThresholdOverrides": {"scout": 120000},
    "task.agentPrewalk": {"scout": True},
    "task.agentAdvisor": {"scout": True},
}


def nested(flat_values):
    tree = {}
    for key, value in flat_values.items():
        at = tree
        *parents, last = key.split(".")
        for parent in parents:
            at = at.setdefault(parent, {})
            if not isinstance(at, dict):
                break
        else:
            at[last] = value
    return tree


def differ(x, y):
    return {k: [x.get(k, "<absent>"), y.get(k, "<absent>")] for k in sorted(set(x) | set(y)) if x.get(k, "<absent>") != y.get(k, "<absent>")}


def roundtrip():
    if VARIANT != "line":
        return
    plain, values, skipped = other_values(OTHER)
    # Each chunk of keys is its own profile: a value that a program refuses, or a disabled provider, spoils no other key.
    keys, size = sorted(values), 60
    lost, new_reads, refused, moved, broken = {}, {}, [], 0, []
    chunks = [keys[at:at + size] for at in range(0, len(keys), size)]
    at = -1
    while chunks:
        part, at = chunks.pop(0), at + 1
        chunk = {k: values[k] for k in part}
        home = home_for(f"roundtrip-{at}", config=nested(chunk))
        file = home / ".omp" / "agent" / "config.yml"
        before, err = listing(home, exe=OTHER)
        if not before:
            if len(part) == 1:
                broken.append([part[0], values[part[0]], err[-300:]])
            else:
                chunks += [part[:len(part) // 2], part[len(part) // 2:]]
            continue
        before = flat(before)
        refused += [k for k in chunk if before.get(k) != chunk[k]]
        text = file.read_text()
        code, out, err = omp(home, "config", "set", "tui.wheelLines", "3")
        moved += text != file.read_text()
        (RES / f"roundtrip-{at}-before.yml").write_text(text)
        (RES / f"roundtrip-{at}-after.yml").write_text(file.read_text())
        after, err = listing(home, exe=OTHER)
        if not after:
            broken.append([part, "published fails after the new one saved", err[-300:]])
            continue
        lost.update(differ(before, flat(after)))
        fresh = home_for(f"roundtrip-new-{at}", config=nested(chunk))
        now, err = listing(fresh)
        now = flat(now)
        new_reads.update({k: [before.get(k), now.get(k, "<absent>")] for k in chunk if before.get(k) != now.get(k, "<absent>")})
    row("roundtrip: every key off its default", keys=len(values), skipped=skipped, files_changed=moved, broken=broken,
        refused_by_published=refused, published_reads_other_after_the_new_one_saved=lost, new_reads_other_than_published=new_reads)
    # The forms our overlays hold, read by both programs from an overlay, over a profile that the new one has written.
    home = home_for("overlay-wins", config={"secrets": {"enabled": True}, "codexResets": {"autoRedeem": "yes"}})
    omp(home, "config", "set", "tui.wheelLines", "3")
    over = home / "overlay.yml"
    over.write_text('secrets:\n  enabled: true\ncodexResets:\n  autoRedeem: "yes"\ndisplay:\n  hideToolActivity: false\n')
    for name, exe in (("published", OTHER), ("line", OMP)):
        got, err = listing(home, over, exe=exe)
        got = flat(got)
        row(f"an overlay over the rewritten profile, read by {name}", stderr=err[:300],
            got={k: v for k, v in got.items() if k.startswith(("secrets.", "codexResets.")) or k in ("display.hideToolActivity", "display.toolActivity")})


def request_texts(body):
    """The system text of a request of either API, in its order."""
    if "messages" in body:
        return [b["text"] for b in body["system"]] if isinstance(body.get("system"), list) else [body.get("system") or ""]
    items = [text_of([{**c, "type": "text"} for c in i["content"] if "text" in c]) if isinstance(i.get("content"), list) else i.get("content") or ""
             for i in body.get("input") or [] if i.get("role") in ("developer", "system")]
    return ([body["instructions"]] if body.get("instructions") else []) + items


class Recorder(http.server.BaseHTTPRequestHandler):
    """Both APIs: the first answer calls `bash`, the second ends the turn."""
    protocol_version = "HTTP/1.1"
    bodies = []

    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_error(404)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0))
        path = self.path.split("?")[0]
        if not path.endswith(("/messages", "/responses")):
            return self.send_error(404)
        body = json.loads(raw)
        Recorder.bodies.append(body)
        call = len(Recorder.bodies) == 1
        args = json.dumps({"i": "probe", "command": "echo ct"})
        if path.endswith("/messages"):
            block = {"type": "tool_use", "id": "toolu_1", "name": "bash", "input": {}} if call else {"type": "text", "text": ""}
            delta = {"type": "input_json_delta", "partial_json": args} if call else {"type": "text_delta", "text": "done"}
            events = [("message_start", {"message": {"id": "msg_1", "type": "message", "role": "assistant", "model": body["model"], "content": [],
                                                     "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 5, "output_tokens": 1}}}),
                      ("content_block_start", {"index": 0, "content_block": block}), ("content_block_delta", {"index": 0, "delta": delta}),
                      ("content_block_stop", {"index": 0}),
                      ("message_delta", {"delta": {"stop_reason": "tool_use" if call else "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 9}}),
                      ("message_stop", {})]
        else:
            item = ({"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "bash", "arguments": args, "status": "completed"} if call else
                    {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": "done", "annotations": []}]})
            opened = {**item, "status": "in_progress", **({"arguments": ""} if call else {"content": []})}
            response = {"id": "resp_1", "object": "response", "model": body["model"], "status": "in_progress", "output": []}
            events = [("response.created", {"response": response}), ("response.output_item.added", {"output_index": 0, "item": opened})]
            events += ([("response.function_call_arguments.delta", {"item_id": "fc_1", "output_index": 0, "delta": args}),
                        ("response.function_call_arguments.done", {"item_id": "fc_1", "output_index": 0, "arguments": args})] if call else
                       [("response.content_part.added", {"item_id": "msg_1", "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}}),
                        ("response.output_text.delta", {"item_id": "msg_1", "output_index": 0, "content_index": 0, "delta": "done"}),
                        ("response.output_text.done", {"item_id": "msg_1", "output_index": 0, "content_index": 0, "text": "done"})])
            events += [("response.output_item.done", {"output_index": 0, "item": item}),
                       ("response.completed", {"response": {**response, "status": "completed", "output": [item], "usage": {
                           "input_tokens": 5, "output_tokens": 9, "total_tokens": 14, "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 0}}}})]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("connection", "close")
        self.end_headers()
        try:
            for n, (kind, data) in enumerate(events):
                self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, 'sequence_number': n, **data})}\n\n".encode())
            self.wfile.flush()
        except OSError:
            pass
        self.close_connection = True


def prompts():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    for name, model in (("claude", "anthropic/claude-opus-5-5"), ("gpt", "openai/gpt-6.2-sol")):
        Recorder.bodies = []
        home = home_for(f"prompts-{name}", config={"retry": {"enabled": False}, "compaction": {"enabled": False}})
        (home / "work" / "AGENTS.md").write_text("# Our rules\n\n- OUR-RULE-ONE stays.\n- OUR-RULE-TWO stays after it.\n")
        env = {**env_for(home, HERE / "overlay.yml"), "ANTHROPIC_API_KEY": "unused", "ANTHROPIC_BASE_URL": base,
               "OPENAI_API_KEY": "unused", "OPENAI_BASE_URL": base + "/v1"}
        p = subprocess.run([OMP, "-p", "--no-title", "--no-lsp", "--auto-approve", "--model", model, "hello"], cwd=home / "work", env=env,
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120)
        (RES / f"{VARIANT}-prompts-{name}.json").write_text(json.dumps(Recorder.bodies, indent=1))
        texts = [request_texts(b) for b in Recorder.bodies]
        row(f"prompts: {model}", requests=len(texts), exit=p.returncode, stderr=p.stderr[:500], out=p.stdout[:120],
            system_blocks=[len(t) for t in texts], system_chars=[sum(map(len, t)) for t in texts],
            same_from_request_to_request=len(texts) > 1 and all(t == texts[0] for t in texts),
            headings=[line for block in (texts[0] if texts else []) for line in block.split("\n") if line.startswith("\u2042")])


RES.mkdir(parents=True, exist_ok=True)
BASE.mkdir(parents=True, exist_ok=True)
say("VERSION", subprocess.run([OMP, "--version"], capture_output=True, text=True, env={"HOME": str(BASE), "PATH": "/usr/bin:/bin"}).stdout.strip())
PARTS = {"settings": settings, "roundtrip": roundtrip, "prompts": prompts, "jobs": jobs}
for part in [PARTS[name] for name in os.environ.get("CT_PARTS", "settings,roundtrip,prompts,jobs").split(",")]:
    try:
        part()
    except Exception as e:
        row(part.__name__, error=f"UNKNOWN: {type(e).__name__}: {e}"[:1500])
(RES / f"rows-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
sys.exit(0)
