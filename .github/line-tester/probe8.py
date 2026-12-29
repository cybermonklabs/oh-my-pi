#!/usr/bin/env python3
"""The real omp (`--mode rpc`) at an OpenAI gateway that serves only what it lists: which model name each request carries for
an alias of the catalog (`gpt-5.6-sol-pro`, whose target is `gpt-5.6-sol`). LT_VARIANT names the build, LT_OMP is its argv.

The gateway refuses a name that it does not list with 404, as a real one does. The last cases play OpenAI's own address
(api.openai.com in /etc/hosts, a certificate of this run), which is no gateway and answers every name.
"""
import http.server
import json
import os
import ssl
import subprocess
import sys
import threading
import time
from pathlib import Path

SC = Path(os.environ["SC"])
RES = SC / "res"
VARIANT = os.environ["LT_VARIANT"]
OMP = json.loads(os.environ["LT_OMP"])
BASE = Path(os.environ["RUNNER_TEMP"]) / "lt8"
ALIAS, TARGET, OTHER = "gpt-5.6-sol-pro", "gpt-5.6-sol", "gpt-5.4"
rows = []


def say(*a):
    print(*a, flush=True)


class Gateway:
    def __init__(self, listed, strict=True, port=0, tls=None):
        self.listed, self.requests, self.lists = listed, [], []
        gw = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def answer(self, status, body):
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path.split("?")[0] != "/v1/models":
                    return self.answer(404, {"error": {"message": "no such path"}})
                self.answer(200, {"object": "list", "data": [{"id": m, "object": "model", "created": 1, "owned_by": "openai"} for m in gw.listed]})
                gw.lists.append(time.time())

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
                name = body.get("model")
                served = not strict or name in gw.listed
                gw.requests.append({"path": self.path, "model": name, "served": served, "reasoning": body.get("reasoning")})
                if not served:
                    return self.answer(404, {"error": {"message": f"The model `{name}` does not exist", "type": "invalid_request_error",
                                                       "param": None, "code": "model_not_found"}})
                item = {"id": "msg_1", "type": "message", "role": "assistant", "status": "completed",
                        "content": [{"type": "output_text", "text": "served", "annotations": []}]}
                part = {"item_id": "msg_1", "output_index": 0, "content_index": 0}
                whole = {"id": "resp_1", "object": "response", "created_at": 1, "model": name, "status": "completed", "output": [item],
                         "usage": {"input_tokens": 5, "input_tokens_details": {"cached_tokens": 0}, "output_tokens": 1,
                                   "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 6}}
                events = [("response.created", {"response": {**whole, "status": "in_progress", "output": [], "usage": None}}),
                          ("response.output_item.added", {"output_index": 0, "item": {**item, "status": "in_progress", "content": []}}),
                          ("response.content_part.added", {**part, "part": {"type": "output_text", "text": "", "annotations": []}}),
                          ("response.output_text.delta", {**part, "delta": "served"}),
                          ("response.output_text.done", {**part, "text": "served"}),
                          ("response.content_part.done", {**part, "part": item["content"][0]}),
                          ("response.output_item.done", {"output_index": 0, "item": item}),
                          ("response.completed", {"response": whole})]
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("connection", "close")
                self.end_headers()
                for n, (kind, data) in enumerate(events):
                    self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, 'sequence_number': n, **data})}\n\n".encode())
                self.wfile.flush()
                self.close_connection = True

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        if tls:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(*tls)
            self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class Rpc:
    def __init__(self, home, name, model, provider, env=None):
        agent = home / ".omp" / "agent"
        agent.mkdir(parents=True, exist_ok=True)
        (home / "work").mkdir(exist_ok=True)
        (agent / "models.yml").write_text(json.dumps({"providers": {"openai": provider}}))
        (agent / "config.yml").write_text(json.dumps({
            "modelRoles": {"default": model}, "retry": {"enabled": False}, "compaction": {"enabled": False}}))
        env = {"HOME": str(home), "PATH": f"{os.path.dirname(OMP[0])}:/usr/bin:/bin", "NO_COLOR": "1", **(env or {})}
        self.log = open(RES / "logs" / f"{VARIANT}-{name}.stderr", "wb")
        self.p = subprocess.Popen([*OMP, "--mode", "rpc", "--no-title", "--no-lsp", "--no-extensions", "--thinking", "high"], cwd=home / "work",
                                  env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True)
        self.lines, self.n = [], 0
        self.record = open(RES / "logs" / f"{VARIANT}-{name}.jsonl", "w")
        threading.Thread(target=self.read, daemon=True).start()
        self.wait("ready", lambda m: m.get("type") == "ready")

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

    def turn(self, message):
        start = len(self.lines)
        r = self.send(type="prompt", message=message)
        if not r.get("success", True):
            return {"the prompt was refused": json.dumps(r)[:300]}
        self.wait("the end of the turn", lambda m: m.get("type") == "agent_end", start)
        end = [m["message"] for m in self.lines[start:] if m.get("type") == "message_end" and m.get("message", {}).get("role") == "assistant"]
        text = "".join(c.get("text", "") for c in end[-1].get("content", [])) if end else None
        return {"answer": text, **({"error": end[-1]["errorMessage"][:200]} if end and end[-1].get("errorMessage") else {})}

    def offered(self):
        models = (self.send(type="get_available_models").get("data") or {}).get("models") or []
        return sorted(f"{m.get('provider')}/{m.get('id')}" for m in models if m.get("provider") == "openai" and "5.6-sol" in str(m.get("id")))

    def takes(self, gw, seconds=60):
        """How long after the gateway sent its list omp offers what that list has (its catalog offers alias and target)."""
        want = {m.rsplit("/", 1)[-1] for m in gw.listed if "5.6-sol" in m}
        end = time.time() + seconds
        while time.time() < end:
            if gw.lists and {m.rsplit("/", 1)[-1] for m in self.offered()} == want:
                return round(time.time() - gw.lists[0], 1)
            time.sleep(0.2)
        return f"not in {seconds} s"

    def stop(self):
        self.p.kill()
        self.p.wait()


def await_list(gw, before=0):
    end = time.time() + 20
    while len(gw.lists) <= before and time.time() < end:
        time.sleep(0.1)
    time.sleep(1.5)


def case(name, fn):
    home = BASE / f"home-{len(rows)}"
    home.mkdir(parents=True)
    try:
        got = fn(home, f"case-{len(rows)}")
    except Exception as e:
        got = {"error": f"{type(e).__name__}: {e}"[:1200]}
    rows.append({"variant": VARIANT, "case": name, **got})
    say("ROW", json.dumps(rows[-1]))


def result(gw, rpc, answer, since=0):
    return {"lists": len(gw.lists), "offered": rpc.offered(), "requests": gw.requests[since:], **answer}


def started_on(listed, model=ALIAS, by_variable=False, **gateway):
    """The session's own model from the start; the first message comes after the list. Then the same once more after a restart."""
    def run(home, name):
        gw = Gateway(listed, **gateway)
        url = f"http://127.0.0.1:{gw.port}/v1"
        provider, env = ({"apiKey": "gateway-key"}, {"OPENAI_BASE_URL": url}) if by_variable else ({"baseUrl": url, "apiKey": "gateway-key"}, {})
        rpc = Rpc(home, name + "-a", f"openai/{model}", provider, env)
        await_list(gw)
        taken = rpc.takes(gw, 15 if by_variable else 60)
        first = {"list taken after": taken, **result(gw, rpc, rpc.turn("hello"))}
        since = len(gw.requests)
        repick = rpc.send(type="set_model", provider="openai", modelId=model)
        again = result(gw, rpc, rpc.turn("hello"), since) if repick.get("success") else {"the pick was refused": str(repick.get("error"))[:200]}
        rpc.stop()
        since = len(gw.requests)
        rpc = Rpc(home, name + "-b", f"openai/{model}", provider, env)
        time.sleep(5)
        second = result(gw, rpc, rpc.turn("hello again"), since)
        rpc.stop()
        return {"first start": first, "picked again in the first start": again, "second start": second}
    return run


def picked(listed, model=ALIAS, early=False):
    """The session starts on another model; the user picks the alias once omp offers what the list has, or `early`."""
    def run(home, name):
        gw = Gateway([OTHER, *listed])
        rpc = Rpc(home, name, f"openai/{OTHER}", {"baseUrl": f"http://127.0.0.1:{gw.port}/v1", "apiKey": "gateway-key"})
        await_list(gw)
        taken = "not waited for" if early else rpc.takes(gw)
        r = rpc.send(type="set_model", provider="openai", modelId=model)
        if not r.get("success"):
            got = {"list taken after": taken, "offered": rpc.offered(), "the pick was refused": str(r.get("error"))[:200]}
        else:
            got = {"list taken after": taken, **result(gw, rpc, rpc.turn("hello"))}
        rpc.stop()
        return got
    return run


def own_address(listed):
    """OpenAI's own address, no gateway: api.openai.com is this machine, with a certificate that omp is told to trust."""
    def run(home, name):
        cert, key = home / "cert.pem", home / "key.pem"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=api.openai.com",
                        "-addext", "subjectAltName=DNS:api.openai.com", "-keyout", str(key), "-out", str(cert)], check=True, capture_output=True)
        gw = Gateway(listed, strict=False, port=443, tls=(str(cert), str(key)))
        try:
            rpc = Rpc(home, name, f"openai/{ALIAS}", {"apiKey": "own-key"}, {"NODE_EXTRA_CA_CERTS": str(cert)})
            await_list(gw)
            got = result(gw, rpc, rpc.turn("hello"))
            rpc.stop()
            return got
        finally:
            gw.server.shutdown()
            gw.server.server_close()
    return run


(RES / "logs").mkdir(parents=True, exist_ok=True)
subprocess.run(["sudo", "sh", "-c", "echo '127.0.0.1 api.openai.com' >> /etc/hosts; sysctl -q net.ipv4.ip_unprivileged_port_start=443"], check=True)
case("picked: the gateway lists the alias, not its target", picked([ALIAS]))
case("picked 1.5 s after the list: the alias, not its target", picked([ALIAS], early=True))
case("picked: the gateway lists both", picked([ALIAS, TARGET]))
case("picked: the gateway lists the target only", picked([TARGET]))
case("picked: the gateway lists openai/<alias> only", picked([f"openai/{ALIAS}"], f"openai/{ALIAS}"))
case("picked: the alias bare, the target only as openai/<target>", picked([ALIAS, f"openai/{TARGET}"]))
case("started on it: the gateway lists the alias, not its target", started_on([ALIAS]))
case("started on it: the gateway lists both", started_on([ALIAS, TARGET]))
case("started on the bare alias: the gateway lists openai/<alias> only", started_on([f"openai/{ALIAS}"]))
case("started on it, OPENAI_BASE_URL: the alias, not its target", started_on([ALIAS], by_variable=True))
case("OpenAI's own address lists the alias, not its target", own_address([ALIAS]))
case("OpenAI's own address lists both", own_address([ALIAS, TARGET]))
(RES / f"probe8-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
sys.exit(0)
