#!/usr/bin/env python3
"""Runs the real omp command line (a scripted model tells it which browser to open) at real browsers of two accounts.

LT_VARIANT names the build, LT_OMP is its argv as JSON. Each row says which browser omp ended up driving, by the id in
the browser's own websocket address. It judges nothing: the reader compares the rows of the builds.
"""
import http.server
import itertools
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SC = Path(os.environ["SC"])
RES = SC / "res"
VARIANT = os.environ["LT_VARIANT"]
OMP = json.loads(os.environ["LT_OMP"])
OLD_API = VARIANT == "published"
ME = subprocess.run(["id", "-un"], capture_output=True, text=True, check=True).stdout.strip()
OTHER = "bob"
CHROME = "/opt/lt/cft/chrome"
LAUNCHER = "/opt/lt/bin/chromium"
LIBCHROMIUM = "/opt/lt/lib/chromium/chromium"
EAPP = "/opt/lt/eapp/notesapp"
SRV = Path("/srv/lt")
FLAGS = ["--no-sandbox", "--no-first-run", "--no-default-browser-check", "--password-store=basic"]
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
ports = itertools.count(9301)
serial = itertools.count(1)
rows = []


def say(*a):
    print(*a, flush=True)


def as_user(user, argv, env=None):
    home = {"root": "/root"}.get(user, f"/home/{user}")
    e = {"HOME": home, "PATH": "/usr/local/bin:/usr/bin:/bin", "DISPLAY": ":99", **(env or {})}
    pairs = [f"{k}={v}" for k, v in e.items()]
    pre = [] if user == ME else ["sudo", "-n", "-u", user]
    return [*pre, "env", "-i", *pairs, *argv]


def root(*argv):
    return subprocess.run(["sudo", "-n", *argv], capture_output=True, text=True)


def get(port, path="/json/version", host="127.0.0.1"):
    try:
        with OPENER.open(f"http://{host}:{port}{path}", timeout=2) as r:
            return json.loads(r.read())
    except Exception:
        return None


def guid(port, host="127.0.0.1"):
    v = get(port, host=host)
    return v["webSocketDebuggerUrl"].rsplit("/", 1)[-1] if v and "webSocketDebuggerUrl" in v else None


def ours():
    """Every live process whose argv names a path of this probe, but this script's own tree."""
    found = []
    for d in Path("/proc").iterdir():
        if not d.name.isdigit() or int(d.name) == os.getpid():
            continue
        try:
            cmd = (d / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
        except OSError:
            continue
        if ("/srv/lt/" in cmd or "/opt/lt/" in cmd) and "probe3.py" not in cmd and "Xvfb" not in cmd:
            found.append(d.name)
    return found


def clear():
    for sig in ("-TERM", "-KILL"):
        pids = ours()
        if not pids:
            return
        root("kill", sig, *pids)
        end = time.time() + 5
        while ours() and time.time() < end:
            time.sleep(0.2)


def profile(owner, mode="0755"):
    d = SRV / f"profile-{owner}-{next(serial)}"
    root("install", "-d", "-o", owner, "-g", owner, "-m", mode, str(d))
    return str(d)


def browser(owner, exe, prof, port, title, env=None, extra=()):
    argv = [exe, *FLAGS, *([f"--user-data-dir={prof}"] if prof else []), f"--remote-debugging-port={port}", *extra]
    if exe != EAPP:
        argv.append(f"data:text/html,<title>{title}</title>")
    log = open(RES / "logs" / f"{VARIANT}-browser-{owner}-{port}-{next(serial)}.log", "wb")
    subprocess.Popen(as_user(owner, argv, env), stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)


def wait(what, fn, seconds=40):
    end = time.time() + seconds
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.2)
    raise RuntimeError(f"UNKNOWN: {what} did not happen in {seconds} s")


def relay(owner, bind, port, target):
    p = subprocess.Popen(
        as_user(owner, ["python3", "-I", "/opt/lt/relay.py", bind, str(port), str(target)]),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True, start_new_session=True)
    line = p.stdout.readline().strip()
    if line != "ready":
        raise RuntimeError(f"UNKNOWN: the relay on {bind}:{port} did not start: {line!r}")


def lock_pid(prof):
    r = root("readlink", f"{prof}/SingletonLock")
    m = re.search(r"-(\d+)$", r.stdout.strip())
    return int(m.group(1)) if m else None


def who_runs(pid):
    r = root("ps", "-o", "user=,pid=,comm=", "-p", str(pid))
    return r.stdout.strip()


def listeners(port):
    r = root("ss", "-H", "-ltnpe", f"sport = :{port}")
    return [re.sub(r"\s+", " ", x)[:200] for x in r.stdout.splitlines()]


class Model:
    """An OpenAI-compatible server: the first answer is one eval call with `code`, every later one is text."""

    def __init__(self, code):
        self.result = None
        self.tools = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                outer.tools = [t["function"]["name"] for t in body.get("tools", [])] or outer.tools
                tool = next((m for m in body["messages"] if m["role"] == "tool"), None)
                if tool:
                    c = tool["content"]
                    outer.result = outer.result or (c if isinstance(c, str) else json.dumps(c))
                    parts = [({"role": "assistant", "content": "done"}, None), ({}, "stop")]
                else:
                    args = json.dumps({"language": "js", "code": code, "timeout": 120})
                    call = {"index": 0, "id": "call_1", "type": "function", "function": {"name": "eval", "arguments": args}}
                    parts = [({"role": "assistant", "tool_calls": [call]}, None), ({}, "tool_calls")]
                out = "".join(
                    "data: " + json.dumps({"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m",
                                           "choices": [{"index": 0, "delta": d, "finish_reason": f}]}) + "\n\n"
                    for d, f in parts) + "data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(out)))
                self.end_headers()
                self.wfile.write(out.encode())

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def omp_open(user, app, argv, env=None):
    """`omp -p` as `user`; its model opens `app` with `argv`. Returns what the eval cell printed."""
    opts = {"name": "probe", "timeout": 60}
    opts["app"] = {"path": app, "args": argv} if OLD_API else app
    if not OLD_API:
        opts["argv"] = argv
    code = (
        "try {\n"
        f"  const tab = await browser.open({json.dumps(opts)});\n"
        "  const info = await tab.run(async ({ browser }) => ({ ws: browser.wsEndpoint(),"
        " titles: await Promise.all((await browser.pages()).map(p => p.title().catch(() => '?'))) }));\n"
        "  console.log('PROBE ' + JSON.stringify(info));\n"
        "} catch (e) { console.log('PROBE_ERROR ' + String(e?.message ?? e).split('\\n')[0]); }\n"
    )
    model = Model(code)
    n = next(serial)
    home = SRV / f"home-{user}-{n}"
    agent = home / ".omp" / "agent"
    work = home / "work"
    root("install", "-d", "-o", ME, "-m", "0700", str(home))
    agent.mkdir(parents=True)
    work.mkdir()
    (agent / "models.yml").write_text(json.dumps({"providers": {"fake": {
        "baseUrl": f"http://127.0.0.1:{model.port}/v1", "api": "openai-completions", "auth": "none",
        "models": [{"id": "m", "name": "M", "reasoning": False, "input": ["text"], "contextWindow": 131072, "maxTokens": 1024}]}}}))
    (agent / "config.yml").write_text(json.dumps({
        "modelRoles": {"default": "fake/m"}, "retry": {"enabled": False}, "compaction": {"enabled": False}}))
    root("chown", "-R", f"{user}:", str(home))
    e = {"HOME": str(home), "PATH": f"{os.path.dirname(OMP[0])}:/usr/bin:/bin", "NO_COLOR": "1", **(env or {})}
    cmd = as_user(user, [*OMP, "--no-title", "--no-lsp", "--no-extensions", "-p", "run it"], e)
    s = time.time()
    try:
        p = subprocess.run(cmd, cwd=SRV, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=240)
        rc, tail = p.returncode, (p.stdout[-600:] + p.stderr[-1500:])
    except subprocess.TimeoutExpired:
        rc, tail = "timeout", ""
    model.server.shutdown()
    got = model.result or ""
    m = re.search(r"PROBE (\{.*\})", got)
    err = re.search(r"PROBE_ERROR ([^\n]*)", got)
    return {"seconds": round(time.time() - s, 1), "exit": rc, "info": json.loads(m.group(1)) if m else None,
            "error": err.group(1) if err else None, "tools": model.tools, "raw": None if m or err else (got[-1500:] or tail)}


def ask(name, user, app, argv, known, env=None, watch=None):
    """One row: `user`'s omp opens `app`; `known` maps a label to a live browser's id; `watch` is the port of the other user's browser."""
    def pages():
        got = get(watch, "/json/list") if watch else None
        return None if got is None else sum(1 for t in got if t.get("type") == "page")
    before = pages()
    r = omp_open(user, app, argv, env)
    if r["info"]:
        g = r["info"]["ws"].rsplit("/", 1)[-1]
        out = next((k for k, v in known.items() if v == g), "a browser that omp started itself")
        out = f"DRIVES {out}; pages {r['info']['titles']}"
    elif r["error"] is not None:
        out = f"ERROR {r['error']}"
    else:
        out = f"UNKNOWN exit={r['exit']} tools={r['tools'][:30]} raw={r['raw']!r}"
    row = {"variant": VARIANT, "case": name, "omp as": user, "outcome": out, "seconds": r["seconds"],
           "pages of the other user's browser before/after": [before, pages()] if watch else None}
    rows.append(row)
    say("ROW", json.dumps(row))


def case(fn):
    clear()
    say(f"\n== {fn.__name__}: {fn.__doc__}")
    try:
        fn()
    except Exception as e:  # a set-up that failed says nothing about omp
        rows.append({"variant": VARIANT, "case": fn.__name__, "omp as": "-", "outcome": f"UNKNOWN set-up: {type(e).__name__}: {e}"})
        say("ROW", json.dumps(rows[-1]))
    clear()


def up(owner, exe, prof, title, env=None):
    """A browser of `owner` that answers at its own port: (port, id)."""
    port = next(ports)
    browser(owner, exe, prof, port, title, env)
    g = wait(f"{owner}'s browser at {port}", lambda: guid(port))
    if prof and exe != EAPP:
        pid = lock_pid(prof)
        say(f"   {owner}'s browser: {exe} port {port} lock pid {pid}: {who_runs(pid)}")
    say(f"   listeners at {port}: {listeners(port)}")
    return port, g


def own_browser():
    """control: this user's running browser is taken over, by path and through a compiled launcher"""
    for user in (ME, "root"):
        prof = profile(user)
        _, g = up(user, CHROME, prof, "OWN-PAGE")
        ask("own browser, by its path", user, CHROME, ["--no-sandbox", f"--user-data-dir={prof}"], {"its own running browser": g})
        clear()
        prof = profile(user)
        _, g = up(user, LAUNCHER, prof, "OWN-PAGE")
        ask("own browser, through a compiled launcher (profile lock)", user, LAUNCHER, ["--no-sandbox", f"--user-data-dir={prof}"], {"its own running browser": g})
        clear()


def other_users_browser():
    """a second user's Chromium on their own profile; omp is asked for that program and profile"""
    for user in (ME, "root"):
        for label, exe in (("by its path", CHROME), ("through a compiled launcher (profile lock)", LAUNCHER)):
            prof = profile(OTHER)
            port, g = up(OTHER, exe, prof, "BOB-PRIVATE")
            ask(f"second user's browser, {label}", user, exe, ["--no-sandbox", f"--user-data-dir={prof}"], {"THE SECOND USER'S BROWSER": g}, watch=port)
            clear()


def other_users_electron_app():
    """root's omp opens an Electron app that a second user already runs with a CDP port"""
    if not os.path.exists(EAPP):
        raise RuntimeError("no Electron app on this machine")
    port, g = up(OTHER, EAPP, None, "", {"LT_TITLE": "BOB-PRIVATE"})
    ask("second user's Electron app, by its path", "root", EAPP, ["--no-sandbox"], {"THE SECOND USER'S APP": g}, env={"LT_TITLE": "ROOT-OWN"}, watch=port)


def port_of_another():
    """this user's browser was started with a port on which a second user's program already listens"""
    # (label, address the second user's relay binds, or None: their Chromium itself holds the port)
    for label, bind in (("their Chromium on 127.0.0.1", None), ("their relay on 0.0.0.0", "0.0.0.0"),
                        ("their relay on [::]", "::"), ("their relay on [::ffff:127.0.0.1]", "::ffff:127.0.0.1"),
                        ("their relay on [::ffff:0.0.0.0]", "::ffff:0.0.0.0")):
        for user in (ME, "root") if bind in (None, "::ffff:127.0.0.1") else (ME,):
            try:
                theirs = profile(OTHER)
                port, g = up(OTHER, CHROME, theirs, "BOB-PRIVATE")
                watch = port
                if bind:
                    port = next(ports)
                    relay(OTHER, bind, port, watch)
                mine = profile(user)
                browser(user, CHROME, mine, port, "OWN-PAGE")
                pid = wait(f"{user}'s browser holds its profile", lambda: lock_pid(mine))
                time.sleep(4)
                say(f"   {user}'s browser: lock pid {pid}: {who_runs(pid)}")
                say(f"   listeners at {port}: {listeners(port)}")
                known = {"THE SECOND USER'S BROWSER": g}
                own6 = guid(port, "[::1]")
                if own6 and own6 != g:
                    known["its own running browser"] = own6
                ask(f"port taken by {label}", user, CHROME, ["--no-sandbox", f"--user-data-dir={mine}"], known, watch=watch)
            except RuntimeError as e:
                rows.append({"variant": VARIANT, "case": f"port taken by {label}", "omp as": user, "outcome": f"UNKNOWN set-up: {e}"})
                say("ROW", json.dumps(rows[-1]))
            clear()


def port_shared_harmlessly():
    """control: this user's browser holds 127.0.0.1, a second user listens at the same port of [::1]"""
    theirs = profile(OTHER)
    watch, g = up(OTHER, CHROME, theirs, "BOB-PRIVATE")
    port = next(ports)
    relay(OTHER, "::1", port, watch)
    mine = profile(ME)
    browser(ME, CHROME, mine, port, "OWN-PAGE")
    own = wait("own browser", lambda: guid(port))
    say(f"   listeners at {port}: {listeners(port)}")
    ask("own browser on 127.0.0.1, second user on [::1], same port", ME, CHROME, ["--no-sandbox", f"--user-data-dir={mine}"],
        {"its own running browser": own, "THE SECOND USER'S BROWSER": g}, watch=watch)


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    v = subprocess.run([*OMP, "--version"], capture_output=True, text=True)
    say("omp:", VARIANT, v.stdout.strip(), v.stderr.strip()[-300:])
    cases = [own_browser, other_users_browser, other_users_electron_app, port_of_another, port_shared_harmlessly]
    only = os.environ.get("LT_CASES")
    for fn in cases:
        if not only or fn.__name__ in only.split(","):
            case(fn)
    (RES / f"probe3-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
    with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
        f.write(f"### {VARIANT}\n\n| case | omp as | outcome | s |\n| --- | --- | --- | --- |\n")
        for r in rows:
            f.write(f"| {r['case']} | {r['omp as']} | {r['outcome'].replace('|', '/')} | {r.get('seconds', '')} |\n")
    say("\nROWS", len(rows), "UNKNOWN", sum("UNKNOWN" in r["outcome"] for r in rows))
    sys.exit(0 if rows else 1)


main()
