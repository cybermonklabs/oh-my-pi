#!/usr/bin/env python3
"""hs.py: real interactive omp in tmux for branch infra-8609/head-move-and-still-signs (tester SmallLossesTester,
INFRA-8609). Two cases, each against the build of the branch, its parent and the published release.

git: `git` on omp's PATH is a wrapper that runs the real git, makes `git status` take HS_SLOW seconds and logs every
     call (start, end, exit code, arguments). Two prompts arm the slow-status wait; then the scripted model checks out
     a new branch with a bash tool call, and later a `!git checkout` typed in the composer does the same. For each the
     probe notes when the checkout ended, the git statuses around it, and when the status line first shows the new
     branch. Then it counts the git statuses that start in one idle minute and in one minute with a prompt every 6 s.
mcp: a project MCP server `slow` that never answers is off in .omp/mcp.json; `/mcp enable slow` shows "Connecting to
     "slow"..." with a spinner for up to 10 s. The probe reads the screen every 30 ms for 4 s and keeps the sign in
     front of that text, with `display.reduceMotion` on and off.

HS_VARIANT names the build, HS_OMP is its argv as JSON, HS_RES the results directory, HS_BASE a private directory,
HS_GROUP git, gitfast (the git flow with HS_SLOW 0) or mcp, HS_ROUNDS rounds per case (2), HS_SLOW seconds per git
status (4). The git flow also checks out 1.5 s after a status started (floor) and after an idle minute (late).
"""
import http.server
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

RES = Path(os.environ["HS_RES"])
BASE = Path(os.environ["HS_BASE"])
VARIANT = os.environ["HS_VARIANT"]
OMP = json.loads(os.environ["HS_OMP"])
GROUP = os.environ["HS_GROUP"]
ROUNDS = int(os.environ.get("HS_ROUNDS", "2"))
SLOW = float(os.environ.get("HS_SLOW", "4"))
BUN = shutil.which("bun")
REAL_GIT = shutil.which("git")
WORKNAME = "hs-work-zq"
rows = []


def say(*a):
    print(*a, flush=True)


def row(case, **k):
    r = {"variant": VARIANT, "case": case, **k}
    rows.append(r)
    say("ROW", json.dumps(r))
    (RES / f"rows-{VARIANT}-{GROUP}.json").write_text(json.dumps(rows, indent=1))


def text_of(m):
    c = m.get("content")
    if isinstance(c, str):
        return c
    return "\n".join(x.get("text", "") for x in (c or []) if isinstance(x, dict))


class Model:
    """OpenAI-style chat completions on 127.0.0.1. A request whose last message is a user text holding
    HS-CHECKOUT-TOOL gets a bash tool call that checks out tb-tool; every other request gets `ok`."""

    def __init__(self):
        self.seen = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                began = time.time()
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                msgs = body.get("messages", [])
                last = msgs[-1] if msgs else {}
                tools = body.get("tools") or []
                bash = next((t for t in tools if (t.get("function") or {}).get("name") == "bash"), None)
                chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m",
                                      "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
                pieces = []
                call = None
                if bash and last.get("role") == "user" and "HS-CHECKOUT-TOOL" in text_of(last):
                    params = (bash.get("function") or {}).get("parameters") or {}
                    (RES / f"bash-tool-{VARIANT}.json").write_text(json.dumps(bash, indent=1))
                    props = params.get("properties") or {}
                    key = "command" if "command" in props else (params.get("required") or ["command"])[0]
                    call = {key: "git checkout -q -b tb-tool"}
                    pieces.append(chunk({"role": "assistant", "content": None, "tool_calls": [{"index": 0, "id": f"call_hs_{len(outer.seen)}", "type": "function", "function": {"name": "bash", "arguments": json.dumps(call)}}]}, None))
                    pieces.append(chunk({}, "tool_calls"))
                else:
                    pieces.append(chunk({"role": "assistant", "content": "ok"}, None))
                    pieces.append(chunk({}, "stop"))
                pieces.append({**chunk({}, None), "choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 9, "total_tokens": 18}})
                parts = [("data: " + json.dumps(p) + "\n\n").encode() for p in pieces] + [b"data: [DONE]\n\n"]
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(sum(len(p) for p in parts)))
                self.end_headers()
                for p in parts:
                    self.wfile.write(p)
                    self.wfile.flush()
                outer.seen.append({"t": round(began, 3), "tools": len(tools), "last": last.get("role"),
                                   "text": text_of(last)[-60:], "call": call})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class Term:
    """One tmux server, one window: bash, in it omp, in a work directory of its own."""

    def __init__(self, name, model, config):
        self.name = name
        self.dir = BASE / name
        self.dir.mkdir(parents=True)
        self.home = self.dir / "home"
        self.work = self.dir / WORKNAME
        self.work.mkdir()
        (self.dir / "tmp").mkdir()
        agent = self.home / ".omp" / "agent"
        agent.mkdir(parents=True)
        (agent / "models.yml").write_text(json.dumps({"providers": {"fake": {
            "baseUrl": f"http://127.0.0.1:{model.port}/v1", "api": "openai-completions", "auth": "none",
            "models": [{"id": "m", "name": "M", "reasoning": False, "input": ["text"], "contextWindow": 10000000, "maxTokens": 1024}]}}}))
        (agent / "config.yml").write_text(json.dumps({
            "modelRoles": {"default": "fake/m"}, "retry": {"enabled": False}, "compaction": {"enabled": False},
            "startup": {"quiet": True, "setupWizard": False}, "setupVersion": 99, **config}))
        # The git wrapper: every call logged; a status takes SLOW seconds more.
        bindir = self.dir / "bin"
        bindir.mkdir()
        self.gitlog = self.dir / "git-calls.tsv"
        wrapper = bindir / "git"
        wrapper.write_text(
            "#!/bin/bash\n"
            "slow=0\nskip=0\nfor a in \"$@\"; do\n"
            "  if [ $skip = 1 ]; then skip=0; continue; fi\n"
            "  case \"$a\" in -c|-C|--git-dir|--work-tree) skip=1 ;; -*) ;; status) slow=1; break ;; *) break ;; esac\n"
            "done\n"
            "start=$(date +%s.%N)\n"
            f"[ $slow = 1 ] && sleep {SLOW}\n"
            f"{REAL_GIT} \"$@\"\nrc=$?\n"
            "end=$(date +%s.%N)\n"
            f"{{ printf '%s\\t%s\\t%s' \"$start\" \"$end\" \"$rc\"; printf '\\t%s' \"$@\"; printf '\\n'; }} >> {self.gitlog}\n"
            "exit $rc\n")
        wrapper.chmod(0o755)
        path = f"{bindir}:{os.path.dirname(BUN)}:/usr/bin:/bin" if BUN else f"{bindir}:/usr/bin:/bin"
        self.env = {"HOME": str(self.home), "PATH": path, "TERM": "xterm-256color", "LANG": "C.UTF-8",
                    "PS1": "SHELL-READY> ", "TMPDIR": str(self.dir / "tmp"),
                    "GIT_AUTHOR_NAME": "hs", "GIT_AUTHOR_EMAIL": "hs@example.invalid",
                    "GIT_COMMITTER_NAME": "hs", "GIT_COMMITTER_EMAIL": "hs@example.invalid"}
        self.sock = str(self.dir / "tmux.sock")

    def tmux(self, *a):
        return subprocess.run(["tmux", "-S", self.sock, *a], capture_output=True, text=True)

    def start(self):
        conf = self.dir / "tmux.conf"
        conf.write_text("set -g history-limit 100000\nset -g default-terminal xterm-256color\nset -g status off\nset -sg escape-time 0\n")
        inner = ["env", "-i", *[f"{k}={v}" for k, v in self.env.items()], "bash", "--norc", "--noprofile", "-i"]
        p = self.tmux("-f", str(conf), "new-session", "-d", "-x", "160", "-y", "45", "-c", str(self.work), *inner)
        if p.returncode:
            raise RuntimeError(f"UNKNOWN: tmux: {p.stderr}")
        self.wait("a shell", lambda: "SHELL-READY>" in self.screen())

    def keys(self, *k, literal=False):
        self.tmux("send-keys", *(["-l"] if literal else []), *k)
        return time.time()

    def screen(self):
        return self.tmux("capture-pane", "-p").stdout

    def wait(self, what, fn, seconds=90, step=0.05):
        end = time.time() + seconds
        while time.time() < end:
            v = fn()
            if v:
                return v
            time.sleep(step)
        raise RuntimeError(f"UNKNOWN: {what} did not come in {seconds} s; screen: {self.screen()[-1500:]!r}")

    def launch(self, extra=()):
        argv = " ".join([*OMP, "--no-lsp", "--no-extensions", "--no-title", *extra])
        self.keys(f"exec {argv}", literal=True)
        return self.keys("Enter")

    def status_row(self):
        """The status line: the row near the bottom that names the work directory."""
        lines = self.screen().rstrip("\n").split("\n")
        for line in reversed(lines[-10:]):
            if WORKNAME in line:
                return line
        return ""

    def calls(self):
        out = []
        try:
            text = self.gitlog.read_text()
        except OSError:
            return out
        for line in text.splitlines():
            f = line.split("\t")
            if len(f) < 3:
                continue
            args = f[3:]
            # The subcommand: the first argument that is no option and no value of -c/-C.
            sub, skip = None, False
            for a in args:
                if skip:
                    skip = False
                    continue
                if a in ("-c", "-C", "--git-dir", "--work-tree"):
                    skip = True
                    continue
                if a.startswith("-"):
                    continue
                sub = a
                break
            out.append({"start": float(f[0]), "end": float(f[1]), "rc": int(f[2]), "sub": sub, "args": args})
        return out

    def statuses(self):
        return [c for c in self.calls() if c["sub"] == "status"]

    def save(self, label):
        (RES / f"screen-{VARIANT}-{self.name}-{label}.txt").write_text(self.screen())

    def close(self):
        try:
            shutil.copy(self.gitlog, RES / f"git-calls-{VARIANT}-{self.name}.tsv")
        except OSError:
            pass
        self.tmux("kill-server")


def prompt(term, model, text):
    n = len(model.seen)
    t = term.keys(text, literal=True)
    term.keys("Enter")
    term.wait(f"the model's request for {text}", lambda: any(text in s["text"] for s in model.seen[n:]), 60)
    return t


def git_round(model, k):
    term = Term(f"git-r{k}", model, {})
    g = lambda *a: subprocess.run([REAL_GIT, *a], cwd=term.work, env={**term.env, "PATH": "/usr/bin:/bin"}, check=True, capture_output=True)
    g("init", "-q", "-b", "main")
    for i in range(3):
        (term.work / f"f{i}.txt").write_text(f"file {i}\n")
    g("add", ".")
    g("commit", "-q", "-m", "start")
    (term.work / "untracked.txt").write_text("u\n")
    term.start()
    t_launch = term.launch()
    try:
        term.wait("the status line with main", lambda: "main" in term.status_row(), 90)
        t_ready = time.time()
        term.save("ready")
        result = {"round": k, "t_launch": t_launch, "t_ready": t_ready}

        def arm(tag):
            prompt(term, model, f"HS-WARM-{tag}-a")
            time.sleep(6)
            prompt(term, model, f"HS-WARM-{tag}-b")
            time.sleep(6)

        def watch(branch, t_from):
            co = term.wait(f"the checkout of {branch}", lambda: next((c for c in term.calls() if c["sub"] == "checkout" and branch in c["args"]), None), 60)
            seen = None
            end = time.time() + 60
            while time.time() < end:
                if branch in term.status_row():
                    seen = time.time()
                    break
                time.sleep(0.1)
            sts = term.statuses()
            before = [s for s in sts if s["start"] <= co["end"]]
            after = [s for s in sts if s["start"] > co["end"]]
            last_before = before[-1] if before else None
            first_after = after[0] if after else None
            return {
                "branch": branch, "t_from": t_from, "checkout_end": co["end"], "seen": seen,
                "seen_after_checkout_s": None if seen is None else round(seen - co["end"], 2),
                "last_status_start_before": last_before and last_before["start"],
                "seen_after_last_status_start_s": None if (seen is None or not last_before) else round(seen - last_before["start"], 2),
                "statuses_before": len(before),
                "first_status_after_checkout_starts_s": None if not first_after else round(first_after["start"] - co["end"], 2),
                "status_row": term.status_row(),
            }

        arm("1")
        t = prompt(term, model, "HS-CHECKOUT-TOOL check out a new branch")
        result["tool"] = watch("tb-tool", t)
        term.save("tool")
        arm("2")
        t = term.keys("!git checkout -q -b tb-bang", literal=True)
        term.keys("Enter")
        result["bang"] = watch("tb-bang", t)
        term.save("bang")
        # floor: a checkout 1.5 s after a status started; the next read may start 5 s after that start at the earliest.
        n0 = len(term.statuses())
        prompt(term, model, "HS-WARM-3-a")
        try:
            st = term.wait("a status after HS-WARM-3-a", lambda: term.statuses()[n0] if len(term.statuses()) > n0 else None, 40)
            time.sleep(max(0.0, st["start"] + 1.5 - time.time()))
            t = term.keys("!git checkout -q -b tb-floor", literal=True)
            term.keys("Enter")
            result["floor"] = watch("tb-floor", t)
        except RuntimeError as e:
            result["floor"] = {"error": str(e)[:500]}
        term.save("floor")
        time.sleep(2)
        # An idle minute: the slow-status wait passes.
        t_idle = time.time()
        time.sleep(60)
        result["idle_minute_statuses"] = [round(s["start"] - t_idle, 2) for s in term.statuses() if t_idle <= s["start"] < t_idle + 60]
        # late: a checkout after the wait has passed, then a prompt every 6 s for one minute.
        t = term.keys("!git checkout -q -b tb-late", literal=True)
        term.keys("Enter")
        result["late"] = watch("tb-late", t)
        term.save("late")
        t_act = time.time()
        for i in range(10):
            prompt(term, model, f"HS-PING-{i}")
            time.sleep(max(0.0, t_act + 6 * (i + 1) - time.time()))
        result["active_minute_statuses"] = [round(s["start"] - t_act, 2) for s in term.statuses() if t_act <= s["start"] < t_act + 60]
        result["status_durations_s"] = [round(s["end"] - s["start"], 2) for s in term.statuses()]
        result["statuses_since_ready"] = [round(s["start"] - t_ready, 2) for s in term.statuses()]
        result["checkouts"] = [c["args"] for c in term.calls() if c["sub"] == "checkout"]
        row("git", **result)
    except Exception as e:
        term.save("error")
        row("git", round=k, error=str(e)[:3000], statuses_since_launch=[round(s["start"] - t_launch, 2) for s in term.statuses()])
    finally:
        term.close()


def mcp_round(model, k, motion):
    term = Term(f"mcp-{motion}-r{k}", model, {"display": {"reduceMotion": motion}})
    (term.work / ".omp").mkdir()
    (term.work / ".omp" / "mcp.json").write_text(json.dumps({"mcpServers": {"slow": {
        "command": "python3", "args": ["-c", "import time; time.sleep(900)"], "enabled": False}}}))
    term.start()
    term.launch()
    try:
        term.wait("the composer", lambda: term.status_row(), 90)
        time.sleep(2)
        term.keys("/mcp enable slow", literal=True)
        time.sleep(0.5)
        t_enter = term.keys("Enter")
        marker = 'Connecting to "slow"'
        term.wait("the connecting line", lambda: marker in term.screen(), 15, 0.02)
        t_first = time.time()
        signs = []
        end = time.time() + 4
        while time.time() < end:
            for line in term.screen().split("\n"):
                if marker in line:
                    signs.append(line.split(marker)[0].strip())
                    break
            else:
                signs.append(None)
            time.sleep(0.03)
        term.save("connecting")
        distinct = sorted({s for s in signs if s is not None})
        changes = sum(1 for a, b in zip(signs, signs[1:]) if a is not None and b is not None and a != b)
        row("mcp", round=k, motion=motion, t_enter=t_enter, line_after_s=round(t_first - t_enter, 2),
            samples=len(signs), samples_with_line=sum(1 for s in signs if s is not None),
            distinct_signs=distinct, sign_changes=changes,
            verdict="TURNS" if len(distinct) > 1 else ("STILL" if distinct else "UNKNOWN: no sign read"))
    except Exception as e:
        term.save("error")
        row("mcp", round=k, motion=motion, error=str(e)[:3000], verdict="UNKNOWN")
    finally:
        term.close()


def main():
    RES.mkdir(parents=True, exist_ok=True)
    BASE.mkdir(parents=True, exist_ok=True)
    say("VARIANT", VARIANT, "GROUP", GROUP, "OMP", json.dumps(OMP), "real git", REAL_GIT)
    model = Model()
    for k in range(1, ROUNDS + 1):
        if GROUP.startswith("git"):
            git_round(model, k)
        else:
            for motion in ("on", "off"):
                mcp_round(model, k, motion)
    (RES / f"model-{VARIANT}-{GROUP}.json").write_text(json.dumps(model.seen, indent=1))
    with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
        f.write(f"### {VARIANT} {GROUP}\n\n```\n")
        for r in rows:
            if GROUP.startswith("git"):
                f.write(json.dumps({k: r.get(k) for k in ("round", "error", "idle_minute_statuses", "active_minute_statuses")}) + "\n")
                for c in ("tool", "bang", "floor", "late"):
                    if c in r and "error" not in r[c]:
                        f.write(f"  {c}: " + json.dumps({k: r[c].get(k) for k in ("seen_after_checkout_s", "seen_after_last_status_start_s", "first_status_after_checkout_starts_s")}) + "\n")
            else:
                f.write(json.dumps({k: r.get(k) for k in ("round", "motion", "verdict", "distinct_signs", "sign_changes", "samples_with_line", "error")}, ensure_ascii=False) + "\n")
        f.write("```\n")


if __name__ == "__main__":
    main()
