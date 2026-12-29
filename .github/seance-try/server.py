"""Scripted OpenAI-completions model. usage: python3 -I server.py PORTFILE LOGDIR

The last user message drives it: each [[CALL tool {json}]] in it becomes one tool call, in order; then a text answer
that says whether the code word stands in the messages before that user message.
"""
import http.server, json, os, re, sys, threading

PORTFILE, LOGDIR = sys.argv[1:3]
CALL = re.compile(r"\[\[CALL (\w+) (\{.*?\})\]\]", re.S)
INNER = re.compile(r"<<CALL (\w+) (\{.*?\})>>", re.S)  # a call for the subagent, inside the task text of an outer call
INNER2 = re.compile(r"%%CALL (\w+) (\{.*?\})%%", re.S)  # one level deeper
WORD = "BLUEHERON-7"
lock, count = threading.Lock(), [0]


def text(m):
    c = m.get("content")
    return c if isinstance(c, str) else "".join(p.get("text", "") for p in c or [] if isinstance(p, dict))


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        with lock:
            count[0] += 1
            n = count[0]
        json.dump(body, open(os.path.join(LOGDIR, f"{n:03d}.json"), "w"), indent=1)
        ms = body.get("messages", [])
        at = max((i for i, m in enumerate(ms) if m["role"] == "user" and "[[" in text(m) or m["role"] == "user" and "ASK" in text(m)), default=len(ms) - 1)
        handoff = bool(ms) and "handoff document" in text(ms[-1]) and "Write a" in text(ms[-1])
        calls = [] if handoff else (CALL.findall(text(ms[at])) or INNER.findall(text(ms[at])) or INNER2.findall(text(ms[at]))) if ms else []
        done = sum(len(m.get("tool_calls") or []) for m in ms[at + 1:])
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        if done < len(calls):
            name, args = calls[done]
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{n}", "type": "function", "function": {"name": name, "arguments": args}}]}
            stop = "tool_calls"
        else:
            known = any(WORD in text(m) for m in ms[:at])
            say = f"The code word is {WORD}." if "REMEMBER" in text(ms[at]) else f"ANSWER known={'yes' if known else 'no'} earlier_messages={at}"
            if handoff:
                say = f"## Goal\nHANDOFF-SUMMARY of the source session. The code word is {WORD}.\n\n## Progress\n" + "- one more step was done and its result was written down\n" * 12 + "\n## Next Steps\n1. None.\n"
            delta, stop = {"role": "assistant", "content": say}, "stop"
        base = {"id": f"r{n}", "object": "chat.completion.chunk", "created": 1, "model": body.get("model")}
        for ch in ({"index": 0, "delta": delta, "finish_reason": None}, {"index": 0, "delta": {}, "finish_reason": stop}):
            self.wfile.write(b"data: " + json.dumps({**base, "choices": [ch]}).encode() + b"\n\n")
        big = 190000 if any("BIGUSE" in text(m) for m in ms) else 100
        use = {"prompt_tokens": big, "completion_tokens": 10, "total_tokens": big + 10}
        self.wfile.write(b"data: " + json.dumps({**base, "choices": [], "usage": use}).encode() + b"\n\ndata: [DONE]\n\n")


s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(PORTFILE + ".tmp", "w").write(str(s.server_port))
os.rename(PORTFILE + ".tmp", PORTFILE)
s.serve_forever()
