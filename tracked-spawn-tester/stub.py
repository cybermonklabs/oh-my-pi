"""
A scripted model for the fork measurement: an OpenAI chat-completions endpoint that answers every request at once.

usage: python3 -I stub.py <port> <mode> <calls> <dump file> <log file>
  mode serial: the main agent calls the bash tool with `/bin/true` <calls> times, one after the other, then answers.
  mode par4:   the main agent calls the bash tool 4 times in one answer, <calls> rounds, then answers.
  mode sub4:   the main agent starts 4 subagents with one call of the task tool; each subagent calls the bash tool
               <calls> times, then ends with its finish tool; then the main agent answers.
  STUB_COMMANDS (environment, a JSON list): the commands of `serial` and `sub4`, taken in turn, instead of `/bin/true`.
  mode script: STUB_SCRIPT names a JSON file {group: [step, ...]}; a step is a list of tool calls [{name, args}, ...]
               sent in one answer, or {"task": [group, ...]}: one call of the task tool with a subagent per group.
               The group of a conversation is that of its last RUN-GROUP-MAIN:<group> marker, or of its first
               RUN-GROUP-SUB:<group> marker for a subagent; steps are counted by the tool results after the marker.
The state of a conversation is read from the request (the number of tool results in it), so the stub keeps none.
The first request that offers tools is written to <dump file> (tool names and parameter schemas). Each request
after a tool call writes {conv, tool, ms} to <log file>: the time from sending the tool call to this request.
"""
import json
import os
import re
import sys
import time
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

port, mode, calls, dump, log = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
last_sent: dict[str, tuple[float, str]] = {}
dumped = threading.Event()
SUB_MARK = "FORK-SUBAGENT-ASSIGNMENT"
COMMANDS = json.loads(os.environ.get("STUB_COMMANDS") or '["/bin/true"]')
SCRIPT = json.load(open(os.environ["STUB_SCRIPT"])) if os.environ.get("STUB_SCRIPT") else {}
counter = [0]
lock = threading.Lock()


def next_id():
    with lock:
        counter[0] += 1
        return f"call_{counter[0]}"


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content if isinstance(p, dict))
    return ""


def tool_names(body):
    return [t.get("function", {}).get("name") for t in body.get("tools") or []]


def finish_call(body):
    names = tool_names(body)
    for name in ("yield", "submit_result", "complete", "finish"):
        if name in names:
            tool = next(t for t in body["tools"] if t["function"]["name"] == name)
            props = (tool["function"].get("parameters") or {}).get("properties") or {}
            args = {}
            for key, schema in props.items():
                kind = schema.get("type")
                if key in ("result", "data", "output"):
                    args[key] = {"done": True} if kind in (None, "object") else "done"
                elif kind == "string":
                    args[key] = "done"
            return [(name, args)]
    return None


def group_of(body):
    """(group, tool results after its marker, is a subagent) of a scripted conversation; None without a marker."""
    main, sub, results = None, None, 0
    for m in body.get("messages") or []:
        if m.get("role") == "tool":
            results += 1
            continue
        if m.get("role") != "user":
            continue
        text = text_of(m.get("content"))
        found = re.findall(r"RUN-GROUP-MAIN:([\w.-]+)", text)
        if found:
            main, results = found[-1], 0
        found = re.findall(r"RUN-GROUP-SUB:([\w.-]+)", text)
        if found and sub is None and main is None:
            sub, results = found[0], 0
    if main is not None:
        return main, results, False
    return (sub, results, True) if sub is not None else None


def decide_script(body):
    names = tool_names(body)
    if not names or "bash" not in names:
        return "text", "ok"
    found = group_of(body)
    if found is None:
        return "text", "no group"
    group, results, is_sub = found
    for step in SCRIPT.get(group, []):
        calls_ = 1 if isinstance(step, dict) else len(step)
        if results < calls_:
            if isinstance(step, dict):
                tool = next(t for t in body["tools"] if t["function"]["name"] == "task")
                return "tools", [("task", task_args(tool, step["task"]))]
            return "tools", [(c["name"], c["args"]) for c in step]
        results -= calls_
    if is_sub:
        fin = finish_call(body)
        if fin:
            return "tools", fin
    return "text", "done"


def decide(body):
    if mode == "script":
        return decide_script(body)
    msgs = body.get("messages") or []
    users = " ".join(text_of(m.get("content")) for m in msgs if m.get("role") in ("user", "system", "developer"))
    tool_results = sum(1 for m in msgs if m.get("role") == "tool")
    names = tool_names(body)
    if not names or "bash" not in names:
        return "text", "ok"
    is_sub = SUB_MARK in users
    if mode == "serial" or (mode == "sub4" and is_sub):
        if tool_results < calls:
            return "tools", [("bash", {"command": COMMANDS[tool_results % len(COMMANDS)]})]
        if is_sub:
            fin = finish_call(body)
            if fin:
                return "tools", fin
        return "text", "done"
    if mode == "par4":
        if tool_results < 4 * calls:
            return "tools", [("bash", {"command": "/bin/true"})] * 4
        return "text", "done"
    if mode == "sub4":
        if tool_results == 0 and "task" in names:
            tool = next(t for t in body["tools"] if t["function"]["name"] == "task")
            return "tools", [("task", task_args(tool))]
        return "text", "done"
    return "text", "done"


def task_args(tool, groups=None):
    params = tool["function"].get("parameters") or {}
    props = params.get("properties") or {}
    assignment = SUB_MARK + " {i}: call the bash tool with /bin/true as told, then finish."
    args = {}
    if "agent" in props:
        args["agent"] = "task"
    if "context" in props:
        args["context"] = "A measurement."
    if "tasks" in props:
        item = (props["tasks"].get("items") or {}).get("properties") or {}
        tasks = []
        for i in range(len(groups) if groups else 4):
            t = {}
            for key in item:
                if key in ("id", "name"):
                    t[key] = re.sub(r"\W", "", groups[i]).capitalize() if groups else f"Fork{i}"
                elif key in ("description", "intent", "summary", "label"):
                    t[key] = f"fork probe {i}"
                elif key in ("assignment", "task", "prompt"):
                    t[key] = f"RUN-GROUP-SUB:{groups[i]} run the commands you are told, then finish." if groups else assignment.format(i=i)
                elif key == "solutionSpace":
                    t[key] = "one fix: run the given command"
            tasks.append(t)
        args["tasks"] = tasks
    return args


def chunk(cid, delta, finish=None):
    return {"id": cid, "object": "chat.completion.chunk", "created": 0, "model": "fork-stub", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        data = json.dumps({"object": "list", "data": [{"id": "fork-stub", "object": "model", "owned_by": "stub"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if body.get("tools") and not dumped.is_set():
            dumped.set()
            with open(dump, "w") as f:
                json.dump({"tools": body["tools"], "first_messages": [m.get("role") for m in body.get("messages") or []]}, f)
        t_in = time.monotonic()
        msgs = body.get("messages") or []
        users = " ".join(text_of(m.get("content")) for m in msgs if m.get("role") in ("user", "system", "developer"))
        found = re.search(SUB_MARK + r" (\d)", users)
        conv = f"sub{found.group(1)}" if found else ("main" if body.get("tools") else "aux")
        with lock:
            prev = last_sent.pop(conv, None)
        if prev is not None:
            with open(log, "a") as f:
                f.write(json.dumps({"conv": conv, "tool": prev[1], "ms": round((t_in - prev[0]) * 1000, 1)}) + "\n")
        kind, what = decide(body)
        usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        cid = "chatcmpl-" + next_id()
        if kind == "text":
            message = {"role": "assistant", "content": what}
            finish = "stop"
        else:
            calls_ = [{"index": i, "id": next_id(), "type": "function", "function": {"name": n, "arguments": json.dumps(a)}} for i, (n, a) in enumerate(what)]
            message = {"role": "assistant", "content": None, "tool_calls": calls_}
            finish = "tool_calls"
        if kind == "tools":
            with lock:
                last_sent[conv] = (time.monotonic(), what[0][0])
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            events = [chunk(cid, {"role": "assistant", **({"content": message["content"]} if kind == "text" else {"tool_calls": message["tool_calls"]})})]
            events.append({**chunk(cid, {}, finish), "usage": usage})
            for e in events:
                self.wfile.write(b"data: " + json.dumps(e).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            self.close_connection = True
        else:
            data = json.dumps({"id": cid, "object": "chat.completion", "created": 0, "model": "fork-stub", "choices": [{"index": 0, "message": message, "finish_reason": finish}], "usage": usage}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)


ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
