#!/usr/bin/env python3
"""The real omp at a gateway whose model list it has not stored yet: another model is picked before the first list arrives,
over RPC, in the terminal (`/switch`) and over ACP. What does the next request carry, and which context window is shown?
LT_VARIANT names the build, LT_OMP is its argv as JSON. The gateway and the RPC client are those of probe5.py."""
import importlib.util
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
exec(compile((HERE / "probe5.py").read_text().split("\n(RES / \"logs\").mkdir(")[0], str(HERE / "probe5.py"), "exec"))
spec = importlib.util.spec_from_file_location("probe4", HERE / "probe4.py")
p4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p4)
THIRD = "claude-haiku-4-5"
LIST = {FIRST: {"max_tokens": 9000, "max_input_tokens": 150000}, OTHER: {"max_tokens": 8192, "max_input_tokens": 120000}}
OWN = {OTHER: {"maxTokens": 5000, "contextWindow": 90000}}


def overrides(home, gateway, own):
    f = home / ".omp" / "agent" / "models.yml"
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({"providers": {"anthropic": {"baseUrl": f"http://127.0.0.1:{gateway.port}", "apiKey": "gateway-key",
                                                         **({"modelOverrides": own} if own else {})}}}))


class Rpc5(Rpc):
    """probe5's client, with values of the user's own in models.yml."""
    own = None

    def __init__(self, gateway, home, name):
        write = Path.write_text

        def patched(path, text, *a, **k):
            if path.name == "models.yml" and self.own:
                c = json.loads(text)
                c["providers"]["anthropic"]["modelOverrides"] = self.own
                text = json.dumps(c)
            return write(path, text, *a, **k)
        Path.write_text = patched
        try:
            super().__init__(gateway, home, name)
        finally:
            Path.write_text = write


def window(rpc):
    d = rpc.send(type="get_state").get("data") or {}
    m = d.get("model") or {}
    return {"id": m.get("id"), "maxTokens": m.get("maxTokens"), "contextWindow": m.get("contextWindow"), "context usage": (d.get("contextUsage") or {}).get("contextWindow")}


def rpc_pick(listing, picks, own=None, pick_at=0.5, list_after=6.0, busy=False):
    """Pick `picks` one after the other `pick_at` s after omp is ready; the list needs `list_after` s."""
    def run(home, name):
        gw = Gateway(listing, list_after=list_after, answer=9 if busy else 0)
        cls = type("R", (Rpc5,), {"own": own})
        rpc = cls(gw, home, name)
        t0 = time.time()
        start = rpc.turn("hello", wait=False) if busy else None
        time.sleep(max(0, t0 + pick_at - time.time()))
        picked = []
        for m in picks:
            picked.append(rpc.send(type="set_model", provider="anthropic", modelId=m).get("success"))
        early, before = len(gw.lists), window(rpc)
        end = time.time() + 40
        while not gw.lists and time.time() < end:
            time.sleep(0.1)
        if busy:
            rpc.end_of_turn(start)
        time.sleep(2)
        after = window(rpc)
        gw.answer = 0
        n = len(gw.requests)
        rpc.turn("and now")
        got = {"picked": picked, "lists before the pick": early, "list came at": round(gw.lists[0] - t0, 1) if gw.lists else "UNKNOWN: no list was asked for",
               "state before the list": before, "state after the list": after, "request": short(gw.requests[-1]) if len(gw.requests) > n else "UNKNOWN: no request"}
        rpc.stop()
        return got
    return run


def terminal(command, own=None):
    """The same in a real terminal: `command` is typed as soon as omp shows its status line."""
    def run(home, name):
        gw = Gateway(LIST, list_after=9)
        p4.MORE_CONFIG.clear()
        p4.MORE_CONFIG.update({"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}, "modelRoles": {"default": f"anthropic/{FIRST}"},
                               "statusLine": {"preset": "custom", "leftSegments": ["model", "path", "context_pct", "context_total"], "rightSegments": []}})
        t = p4.Term(f"pick-{len(rows)}", {})
        overrides(t.home, gw, own)
        line = lambda: next((x.strip() for x in reversed(t.screen().splitlines()) if "work" in x and "\u25b6" in x), "")
        try:
            t.start()
            t.keys(" ".join([*OMP, "--no-lsp", "--no-extensions", "--no-title"]), literal=True)
            t.keys("Enter")
            t.wait("omp's status line", line, 60)
            time.sleep(1.5)
            early, first = len(gw.lists), line()
            t.keys(command, literal=True)
            time.sleep(0.3)
            t.keys("Enter")
            time.sleep(1.5)
            picked = line()
            early_after = len(gw.lists)
            end = time.time() + 40
            while not gw.lists and time.time() < end:
                time.sleep(0.1)
            time.sleep(2)
            after = line()
            n = len(gw.requests)
            t.keys("and now", literal=True)
            t.keys("Enter")
            t.wait("a request", lambda: len(gw.requests) > n, 30)
            time.sleep(1.5)
            return {"typed": command, "lists before the command / after it": [early, early_after], "status at first": first[:100], "after the command": picked[:100],
                    "after the list": after[:100], "request": short(next((x for x in gw.requests[n:]), None)), "all requests": [(x["model"], x["max_tokens"]) for x in gw.requests[n:]]}
        finally:
            screen = [x.rstrip()[:110] for x in t.screen().splitlines() if x.strip()][-14:]
            (RES / f"pick-{VARIANT}-{len(rows)}.txt").write_text("\n".join(screen))
            t.stop()
    return run


def acp(home, name):
    """ACP: a session, another model, a prompt."""
    gw = Gateway(LIST, list_after=4)
    overrides(home, gw, None)
    agent = home / ".omp" / "agent"
    (home / "work").mkdir()
    (agent / "config.yml").write_text(json.dumps({"modelRoles": {"default": f"anthropic/{FIRST}"}, "retry": {"enabled": False}, "compaction": {"enabled": False}}))
    env = {"HOME": str(home), "PATH": f"{os.path.dirname(OMP[0])}:/usr/bin:/bin", "NO_COLOR": "1"}
    p = subprocess.Popen([*OMP, "acp"], cwd=home / "work", env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=open(RES / "logs" / f"{VARIANT}-{name}.stderr", "wb"), text=True)
    lines = []
    threading.Thread(target=lambda: [lines.append(json.loads(x)) for x in p.stdout if x.startswith("{")], daemon=True).start()
    count = [0]

    def call(method, seconds=60, **params):
        count[0] += 1
        p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": count[0], "method": method, "params": params}) + "\n")
        p.stdin.flush()
        end = time.time() + seconds
        while time.time() < end:
            for m in lines:
                if m.get("id") == count[0] and ("result" in m or "error" in m):
                    return m
            if p.poll() is not None:
                raise RuntimeError(f"UNKNOWN: omp acp ended with {p.returncode} at {method}")
            time.sleep(0.05)
        raise RuntimeError(f"UNKNOWN: no answer to {method}; last: {json.dumps(lines[-2:])[:500]}")
    try:
        t0 = time.time()
        call("initialize", protocolVersion=1, clientCapabilities={})
        s = call("session/new", cwd=str(home / "work"), mcpServers=[])
        new_at, sid = round(time.time() - t0, 1), (s.get("result") or {}).get("sessionId")
        if not sid:
            raise RuntimeError(f"UNKNOWN: no session: {json.dumps(s)[:500]}")
        options = [o.get("id") for o in s["result"].get("configOptions") or []]
        r = call("session/set_config_option", sessionId=sid, configId="model", value=f"anthropic/{OTHER}") if "model" in options else \
            call("session/set_model", sessionId=sid, modelId=f"anthropic/{OTHER}")
        n = len(gw.requests)
        a = call("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": "and now"}])
        return {"list came at": round(gw.lists[0] - t0, 1) if gw.lists else "UNKNOWN: no list", "session was there at": new_at, "picked": "error" not in r, "pick": json.dumps(r)[:120] if "error" in r else "ok",
                "stop": (a.get("result") or {}).get("stopReason"), "request": short(gw.requests[-1]) if len(gw.requests) > n else "UNKNOWN: no request"}
    finally:
        p.kill()
        p.wait()


(RES / "logs").mkdir(parents=True, exist_ok=True)
ONLY = os.environ.get("LT_CASES") or ""
if ONLY == "terminal":
    _case = case
    case = lambda name, fn: _case(name, fn) if name.startswith("terminal") else None
case("RPC: no pick (control)", rpc_pick(LIST, []))
case("RPC: other model picked, then the list", rpc_pick(LIST, [OTHER]))
case("RPC: the same, own values in models.json", rpc_pick(LIST, [OTHER], own=OWN))
case("RPC: other model and back, then the list", rpc_pick(LIST, [OTHER, FIRST]))
case("RPC: picked while an answer streams, the list comes meanwhile", rpc_pick(LIST, [OTHER], busy=True, list_after=4))
case("RPC: a model that the list does not name", rpc_pick(LIST, [THIRD]))
case("RPC: picked after the list (control)", rpc_pick(LIST, [OTHER], pick_at=8, list_after=1))
for n in (1, 2, 3):
    case(f"terminal: /switch, then the list, try {n}", terminal(f"/switch anthropic/{OTHER}"))
case("terminal: /switch, own values in models.json", terminal(f"/switch anthropic/{OTHER}", own=OWN))
case("terminal: /model, then the list", terminal(f"/model anthropic/{OTHER}"))
case("ACP: other model, then a prompt", acp)
(RES / f"probe-pick-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
