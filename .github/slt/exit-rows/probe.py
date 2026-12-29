#!/usr/bin/env python3
"""probe.py: real interactive omp in tmux, behind a terminal (relay.py) that stops reading while omp answers and quits.

The model is a scripted OpenAI-style server on 127.0.0.1 that answers with a long numbered list. The terminal stops
reading before the answer, so omp's output queues; at the quit omp waits up to 1 s for the terminal and drops the rest.
Then the terminal reads again (once omp's log has the drop, or after a fixed delay, or slowly), or never again. After
omp has exited, the probe reads the whole scrollback of tmux (capture-pane -S -) and every byte that reached tmux, and
counts the rows of the answer that are there, above all its last rows, and the shell's own lines from before omp.

XR_VARIANT names the build, XR_OMP is its argv as JSON, XR_RES the directory for the results, XR_BASE a private
directory for the terminals, XR_CASES a comma list of case names (empty: all).

Scratch branch of tester SmallLossesTester (INFRA-8609), lane exit-rows; row item-7b22e480692b H9066.
"""
import http.server
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
RES = Path(os.environ["XR_RES"])
BASE = Path(os.environ["XR_BASE"])
VARIANT = os.environ["XR_VARIANT"]
OMP = json.loads(os.environ["XR_OMP"])
BUN = shutil.which("bun")
DROP = "Discarded undelivered terminal output at a terminal handoff"
LAST = "XR-LAST-LINE-OF-THE-ANSWER"
TAIL = 20  # "the last rows": the answer's last TAIL list rows, and its last line
SHELL_LINES = 12
ESC = re.compile(r"\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|P[^\x1b]*\x1b\\|[()][0-9A-Za-z]|[=>78MDEHc])")
rows = []


def say(*a):
    print(*a, flush=True)


def row(case, **k):
    r = {"variant": VARIANT, "case": case, **k}
    rows.append(r)
    say("ROW", json.dumps(r))


def answer_lines(n):
    words = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa".split()
    out = []
    for i in range(1, n + 1):
        filler = " ".join(words[(i + k) % len(words)] for k in range(11))
        out.append(f"- ROW-{i:04d} {filler} END-{i:04d}")
    return out


class Model:
    """Answers the agent's request (one that carries tools) whose last user text holds `XR-LONG-ANSWER <n>` with a
    list of n rows and a last line, sent in pieces; any other request with `ok`."""

    def __init__(self):
        self.seen = []
        self.long_done = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                began = time.time()
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                last = ""
                for m in body.get("messages", []):
                    if m.get("role") == "user":
                        c = m.get("content")
                        last = c if isinstance(c, str) else "\n".join(x.get("text", "") for x in (c or []) if isinstance(x, dict))
                tools = len(body.get("tools") or [])
                want = re.search(r"XR-LONG-ANSWER (\d+)", last) if tools else None
                chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m",
                                      "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
                pieces = []
                if want:
                    lines = answer_lines(int(want.group(1)))
                    pieces.append(chunk({"role": "assistant", "content": "Here is the list.\n\n"}, None))
                    for k in range(0, len(lines), 50):
                        pieces.append(chunk({"content": "\n".join(lines[k:k + 50]) + "\n"}, None))
                    pieces.append(chunk({"content": f"\n{LAST}\n"}, None))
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
                    if want:
                        time.sleep(0.03)
                outer.seen.append({"t": round(began, 3), "tools": tools, "long": bool(want), "text": last[-80:]})
                if want:
                    outer.long_done.append(time.time())

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


class Term:
    """One tmux server with one window: relay.py, in it bash, in that omp."""

    def __init__(self, name, model, columns, lines, strip6n):
        self.name = name
        self.dir = BASE / name
        self.dir.mkdir(parents=True)
        self.mode = self.dir / "mode"
        self.mode.write_text("read")
        if strip6n:
            (self.dir / "strip6n").write_text("")
        self.home = self.dir / "home"
        self.work = self.dir / "work"
        self.work.mkdir()
        (self.dir / "tmp").mkdir()
        agent = self.home / ".omp" / "agent"
        agent.mkdir(parents=True)
        (agent / "models.yml").write_text(json.dumps({"providers": {"fake": {
            "baseUrl": f"http://127.0.0.1:{model.port}/v1", "api": "openai-completions", "auth": "none",
            "models": [{"id": "m", "name": "M", "reasoning": False, "input": ["text"], "contextWindow": 10000000, "maxTokens": 1024}]}}}))
        (agent / "config.yml").write_text(json.dumps({
            "modelRoles": {"default": "fake/m"}, "retry": {"enabled": False}, "compaction": {"enabled": False},
            "startup": {"quiet": True, "setupWizard": False}, "setupVersion": 99}))
        path = f"{os.path.dirname(BUN)}:/usr/bin:/bin" if BUN else "/usr/bin:/bin"
        self.env = {"HOME": str(self.home), "PATH": path, "TERM": "xterm-256color", "LANG": "C.UTF-8",
                    "PS1": "SHELL-READY> ", "TMPDIR": str(self.dir / "tmp")}
        self.sock = str(self.dir / "tmux.sock")
        self.columns, self.lines = columns, lines

    def tmux(self, *a):
        return subprocess.run(["tmux", "-S", self.sock, *a], capture_output=True, text=True)

    def start(self):
        conf = self.dir / "tmux.conf"
        conf.write_text("set -g history-limit 300000\nset -g default-terminal xterm-256color\nset -g status off\nset -sg escape-time 0\n")
        inner = ["env", "-i", *[f"{k}={v}" for k, v in self.env.items()], "python3", "-I", str(HERE / "relay.py"),
                 str(self.dir), "bash", "--norc", "--noprofile", "-i"]
        p = self.tmux("-f", str(conf), "new-session", "-d", "-x", str(self.columns), "-y", str(self.lines), "-c", str(self.work), *inner)
        if p.returncode:
            raise RuntimeError(f"UNKNOWN: tmux: {p.stderr}")
        self.wait("a shell", lambda: "SHELL-READY>" in self.screen())
        size = self.tmux("display", "-p", "#{pane_width}x#{pane_height}").stdout.strip()
        if size != f"{self.columns}x{self.lines}":
            raise RuntimeError(f"UNKNOWN: the pane is {size}, not {self.columns}x{self.lines}")

    def set_mode(self, m):
        tmp = self.dir / "mode.new"
        tmp.write_text(m)
        os.replace(tmp, self.mode)
        return time.time()

    def keys(self, *k, literal=False):
        self.tmux("send-keys", *(["-l"] if literal else []), *k)
        return time.time()

    def screen(self):
        return self.tmux("capture-pane", "-p").stdout

    def everything(self):
        return self.tmux("capture-pane", "-p", "-J", "-S", "-", "-E", "-").stdout

    def passed(self):
        try:
            return (self.dir / "out.bin").stat().st_size
        except OSError:
            return 0

    def wait(self, what, fn, seconds=90, step=0.05):
        end = time.time() + seconds
        while time.time() < end:
            v = fn()
            if v:
                return v
            time.sleep(step)
        raise RuntimeError(f"UNKNOWN: {what} did not come in {seconds} s; screen: {self.screen()[-500:]!r}")

    def quiet(self, seconds=2.0, limit=120):
        last, since, end = self.passed(), time.time(), time.time() + limit
        while time.time() < end:
            time.sleep(0.1)
            n = self.passed()
            if n != last:
                last, since = n, time.time()
            elif time.time() - since > seconds:
                return
        raise RuntimeError(f"UNKNOWN: the terminal was not quiet in {limit} s")

    def shell_lines(self):
        """Lines the shell wrote before omp starts: none of them may be lost."""
        self.keys(f'for i in $(seq 1 {SHELL_LINES}); do printf "SHELL-LINE-%02d-%d\\n" $i $((i*7)); done', literal=True)
        self.keys("Enter")
        self.wait("the shell's lines", lambda: f"SHELL-LINE-{SHELL_LINES:02d}-{SHELL_LINES * 7}" in self.screen(), 20)

    def omp_pid(self):
        try:
            return int((self.dir / "omp.pid").read_text())
        except (OSError, ValueError):
            return None

    def alive(self):
        """omp's process exists and is no zombie."""
        p = self.omp_pid()
        if p is None:
            return False
        try:
            stat = Path(f"/proc/{p}/stat").read_text()
        except OSError:
            return False
        return stat.rsplit(")", 1)[1].split()[0] != "Z"

    def launch(self):
        pidfile = self.dir / "omp.pid"
        argv = " ".join([*OMP, "--no-lsp", "--no-extensions", "--no-title"])
        self.keys(f"sh -c 'echo $$ > {pidfile}; exec \"$@\"' omp {argv}; echo OMP-EXIT=$?", literal=True)
        return self.keys("Enter")

    def logs(self):
        """The text of omp's log files under its home."""
        text = []
        for root, dirs, files in os.walk(self.home):
            dirs[:] = [x for x in dirs if x not in ("sessions", "node_modules")]
            for f in files:
                if re.match(r"omp\..*\.log$", f):
                    try:
                        text.append(Path(root, f).read_text(errors="replace"))
                    except OSError:
                        pass
        return "\n".join(text)

    def drops(self):
        return self.logs().count(DROP)

    def threads(self):
        """Where omp's threads wait in the kernel: wchan of each thread by name, and the main thread's syscall
        (its first field: 1 is write, 232 epoll_wait, 281 epoll_pwait). Reading them needs sudo."""
        p = self.omp_pid()
        out = {}
        try:
            tids = sorted(os.listdir(f"/proc/{p}/task"))
        except OSError:
            return {"error": "no process"}
        for tid in tids:
            try:
                comm = Path(f"/proc/{p}/task/{tid}/comm").read_text().strip()
            except OSError:
                continue
            w = subprocess.run(["sudo", "-n", "cat", f"/proc/{p}/task/{tid}/wchan"], capture_output=True, text=True).stdout.strip()
            key = f"{'MAIN ' if tid == str(p) else ''}{comm}:{w or '?'}"
            out[key] = out.get(key, 0) + 1
        sc = subprocess.run(["sudo", "-n", "cat", f"/proc/{p}/syscall"], capture_output=True, text=True).stdout.split()
        out["main_syscall"] = sc[0] if sc else "?"
        return out

    def kill(self):
        out = subprocess.run(["ps", "-eo", "pid="], capture_output=True, text=True).stdout
        for pid in map(int, out.split()):
            try:
                if pid != os.getpid() and str(self.home) in Path(f"/proc/{pid}/environ").read_text(errors="replace"):
                    os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        self.tmux("kill-server")


def count(text, n):
    found = [int(m.group(1)) for m in re.finditer(r"ROW-(\d{4}) [a-z ]+ END-\1", text)]
    whole = set(found)
    times = {}
    for x in found:
        times[x] = times.get(x, 0) + 1
    tail = list(range(n - TAIL + 1, n + 1))
    present = sorted(x for x in whole if 1 <= x <= n)
    ranges, start = [], None
    for x in range(1, n + 2):
        if x in whole and start is None:
            start = x
        elif x not in whole and start is not None:
            ranges.append(f"{start}-{x - 1}")
            start = None
    shell = {int(m.group(1)) for m in re.finditer(r"SHELL-LINE-(\d\d)-(\d+)", text) if int(m.group(2)) == 7 * int(m.group(1))}
    return {"rows": n, "whole_rows_present": len(present), "present_ranges": ranges[:12],
            "last_rows_present": sum(x in whole for x in tail), "last_rows_twice": sum(times.get(x, 0) > 1 for x in tail),
            "last_line_present": LAST in text, "last_line_times": text.count(LAST),
            "shell_lines_present": len(shell & set(range(1, SHELL_LINES + 1)))}


def one(case, model, *, n, columns, lines, strip6n, stall, resume):
    """stall: whether the terminal stops reading before the answer. resume: 'log' (read again once omp's log has the
    drop), 'log:<rate>' (then read at <rate> bytes a second), a delay in seconds after Ctrl+D, or 'never' (the terminal
    does not read again until omp has exited, or for 40 s)."""
    k = len([r for r in rows if r["case"] == case]) + 1
    name = f"{case}-{k}"
    t = Term(name, model, columns, lines, strip6n)
    rec = {"run": k, "n": n, "size": f"{columns}x{lines}", "strip6n": strip6n, "stall": stall, "resume": resume}
    try:
        t.start()
        t.shell_lines()
        t.launch()
        t.wait("omp's pid", t.omp_pid, 30)
        base = t.passed()
        t.wait("omp's first frame", lambda: t.passed() > base + 200, 120)
        t.quiet(2.0)
        if "Setup step" in t.screen():
            raise RuntimeError(f"UNKNOWN: omp shows its setup wizard; screen: {t.screen()[-500:]!r}")
        t.keys(f"XR-LONG-ANSWER {n}", literal=True)
        t.wait("the prompt in the composer", lambda: f"XR-LONG-ANSWER {n}" in t.screen(), 30)
        done_before = len(model.long_done)
        if stall:
            t.set_mode("stop")
            time.sleep(0.2)
        rec["t_enter"] = round(t.keys("Enter"), 3)
        t.wait("the model's long answer", lambda: len(model.long_done) > done_before, 45)
        rec["t_answer_sent"] = round(model.long_done[-1], 3)
        time.sleep(3)
        if not stall:
            t.quiet(2.0)
        rec["bytes_before_quit"] = t.passed()
        quit_at = t.keys("C-d")
        rec["t_quit"] = round(quit_at, 3)
        drop_times = []
        if stall and resume == "never":
            seen, end, sampled = 0, quit_at + 40, False
            while time.time() < end and t.alive():
                d = t.drops()
                if d > seen:
                    drop_times += [round(time.time() - quit_at, 3)] * (d - seen)
                    seen = d
                if not sampled and time.time() - quit_at > 20:
                    sampled = True
                    rec["threads_at_20s"] = t.threads()
                time.sleep(0.02)
            if t.alive():
                rec["exited_after_quit"] = "not in 40 s"
            else:
                rec["exited_after_quit"] = round(time.time() - quit_at, 3)
            rec["read_again_after_quit"] = round(t.set_mode("read") - quit_at, 3)
        elif stall:
            if resume.startswith("log"):
                try:
                    t.wait("the drop in omp's log", lambda: t.drops() > 0, 8, 0.01)
                    drop_times.append(round(time.time() - quit_at, 3))
                except RuntimeError:
                    rec["drop_seen_after_quit"] = "not in 8 s"
                t.set_mode(resume.split(":", 1)[1] if ":" in resume else "read")
            else:
                time.sleep(max(0.0, quit_at + float(resume) - time.time()))
                t.set_mode("read")
            rec["read_again_after_quit"] = round(time.time() - quit_at, 3)
        rec["drop_seen_after_quit"] = rec.get("drop_seen_after_quit", drop_times)
        t.wait("omp to exit", lambda: not t.alive(), 90, 0.02)
        rec.setdefault("exited_after_quit", round(time.time() - quit_at, 3))
        if resume.startswith("log:"):
            t.set_mode("read")
        t.wait("the shell", lambda: re.search(r"OMP-EXIT=\d", t.screen()), 60)
        t.quiet(1.5, 60)
        text = t.everything()
        logs = t.logs()
        raw = (t.dir / "out.bin").read_bytes()
        (RES / f"{name}.scrollback.txt").write_text(text)
        (RES / f"{name}.log.txt").write_text(logs)
        shutil.copy(t.dir / "out.bin", RES / f"{name}.pty.bin")
        shutil.copy(t.dir / "events.log", RES / f"{name}.events.txt")
        drops = re.findall(r".*" + re.escape(DROP) + r".*", logs)
        rec["drops_in_log"] = len(drops)
        rec["drop_bytes"] = [m for d in drops for m in re.findall(r'"bytes":\s*(\d+)', d)]
        rec["exit"] = (re.findall(r"OMP-EXIT=(\d+)", text) or ["?"])[-1]
        rec["bytes_passed"] = len(raw)
        rec["scrollback"] = count(text, n)
        rec["pty_bytes"] = count(ESC.sub("", raw.decode("utf-8", "replace")), n)
        sb = rec["scrollback"]
        if stall and not drops:
            rec["verdict"] = "UNKNOWN (no drop in the log: nothing was queued at the exit)"
        elif sb["last_rows_present"] == TAIL and sb["last_line_present"]:
            rec["verdict"] = "LAST ROWS PRESENT"
        elif sb["last_rows_present"] == 0 and not sb["last_line_present"]:
            rec["verdict"] = "LAST ROWS MISSING"
        else:
            rec["verdict"] = f"SOME LAST ROWS ({sb['last_rows_present']}/{TAIL}, last line {sb['last_line_present']})"
    except Exception as e:
        rec["verdict"] = "UNKNOWN"
        rec["error"] = f"{type(e).__name__}: {e}"[:900]
        try:
            (RES / f"{name}.scrollback.txt").write_text(t.everything())
            (RES / f"{name}.log.txt").write_text(t.logs())
            shutil.copy(t.dir / "out.bin", RES / f"{name}.pty.bin")
            shutil.copy(t.dir / "events.log", RES / f"{name}.events.txt")
        except Exception:
            pass
        t.set_mode("read")
    finally:
        t.kill()
    row(case, **rec)


CASES = {
    # The first row of the viewport is known: tmux answers the cursor report at start (and the answer fills the screen).
    "known-log": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="log", runs=6),
    "known-delay": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="1.8", runs=3),
    # The terminal reads again, but slowly: about 68 KiB of old output wait in the pty before omp's new writes.
    "known-log-slow": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="log:40000", runs=3),
    # Known only because the screen filled: no cursor report at start.
    "filled-no-cpr": dict(n=1500, columns=120, lines=40, strip6n=True, stall=True, resume="log", runs=3),
    # Not known: no cursor report at start, and a screen (1000 rows) that the answer never fills.
    "unknown": dict(n=850, columns=120, lines=1000, strip6n=True, stall=True, resume="log", runs=3),
    # The terminal reads again later than omp's second wait (which ends about 2 s after the quit).
    "late-2.5": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="2.5", runs=3),
    "late-4": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="4", runs=3),
    "late-8": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="8", runs=3),
    "late-15": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="15", runs=3),
    # A terminal that stays stalled: how long the exit takes.
    "stalled-forever": dict(n=1500, columns=120, lines=40, strip6n=False, stall=True, resume="never", runs=5),
    # The instrument: a terminal that never stops reading shows every row; and the exit time without a stall.
    "no-stall": dict(n=1500, columns=120, lines=40, strip6n=False, stall=False, resume="", runs=3),
}


def main():
    RES.mkdir(parents=True, exist_ok=True)
    BASE.mkdir(parents=True, exist_ok=True)
    only = [x for x in os.environ.get("XR_CASES", "").split(",") if x]
    say("VARIANT", VARIANT, "OMP", json.dumps(OMP), "cases", only or "all")
    model = Model()
    for case, spec in CASES.items():
        if only and case not in only:
            continue
        spec = dict(spec)
        runs = spec.pop("runs")
        say(f"\n== {case}: {spec}")
        for _ in range(runs):
            one(case, model, **spec)
    (RES / f"rows-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
    (RES / f"model-{VARIANT}.json").write_text(json.dumps(model.seen, indent=1))
    with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
        f.write(f"### last rows at exit: {VARIANT}\n\n| case | run | verdict | last rows (scrollback) | last line | last rows (pty) | "
                "shell lines | last rows twice | drops | drop seen | read again | exited | exit |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n")
        for r in rows:
            sb, pb = r.get("scrollback", {}), r.get("pty_bytes", {})
            f.write(f"| {r['case']} | {r.get('run')} | {r.get('verdict')} | {sb.get('last_rows_present')}/{TAIL} | {sb.get('last_line_present')} | "
                    f"{pb.get('last_rows_present')}/{TAIL} | {sb.get('shell_lines_present')}/{SHELL_LINES} | {sb.get('last_rows_twice')} | "
                    f"{r.get('drops_in_log')} | {r.get('drop_seen_after_quit', '')} | {r.get('read_again_after_quit', '')} | "
                    f"{r.get('exited_after_quit', '')} | {r.get('exit', '')} |\n")
    for r in rows:
        sb = r.get("scrollback", {})
        say("SUMMARY", r["case"], r.get("run"), r.get("verdict"), f"last={sb.get('last_rows_present')}/{TAIL}",
            f"lastline={sb.get('last_line_present')}", f"shell={sb.get('shell_lines_present')}", f"drops={r.get('drops_in_log')}",
            f"exited={r.get('exited_after_quit')}", r.get("error", ""))
    sys.exit(0 if rows else 1)


if __name__ == "__main__":
    main()
