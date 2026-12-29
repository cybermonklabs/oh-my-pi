#!/usr/bin/env python3
"""The real omp in a real terminal (tmux, and xterm on an X display) with a long stored session: how long Ctrl+G holds
the editor (vim) back, how long Ctrl+Z holds the shell back, and whether the transcript, the draft and the editor's
text are whole afterwards. LT_VARIANT names the build, LT_OMP is its argv as JSON.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
SC = Path(os.environ["SC"])
RES = SC / "res"
VARIANT = os.environ["LT_VARIANT"]
OMP = json.loads(os.environ["LT_OMP"])
TREE = os.environ["SC_TREE"]
BUN = shutil.which("bun")
BASE = Path("/srv/lt4")
TURNS, ROWS = int(os.environ.get("LT_TURNS", "400")), 25
SLOW = int(os.environ.get("LT_RATE", "40000"))
rows = []
MORE_CONFIG = {}


def say(*a):
    print(*a, flush=True)


def row(case, **k):
    r = {"variant": VARIANT, "case": case, **k}
    rows.append(r)
    say("ROW", json.dumps(r))


class Term:
    """One tmux server with one window: slowpty, in it bash, in that omp."""

    def __init__(self, name, env):
        self.dir = BASE / name
        self.dir.mkdir(parents=True)
        self.rate, self.count, self.log = (self.dir / n for n in ("rate", "count", "editor.log"))
        self.rate.write_text("0")
        self.log.write_text("")
        self.home = self.dir / "home"
        self.work = self.dir / "work"
        self.work.mkdir()
        agent = self.home / ".omp" / "agent"
        agent.mkdir(parents=True)
        (agent / "models.yml").write_text(json.dumps({"providers": {"fake": {
            "baseUrl": "http://127.0.0.1:9/v1", "api": "openai-completions", "auth": "none",
            "models": [{"id": "m", "name": "M", "reasoning": False, "input": ["text", "image"], "contextWindow": 10000000, "maxTokens": 1024}]}}}))
        (agent / "config.yml").write_text(json.dumps({
            "modelRoles": {"default": "fake/m"}, "retry": {"enabled": False}, "compaction": {"enabled": False},
            "startup": {"quiet": True}, **MORE_CONFIG}))
        editor = self.dir / "editor"
        editor.write_text(f"#!/bin/bash\necho \"start $(date +%s.%N) $$ $(wc -c < \"$1\")\" >> {self.log}\nvim -u NONE -N -n \"$1\"\nrc=$?\n"
                          f"echo \"end $(date +%s.%N) $$ $rc\" >> {self.log}\nexit $rc\n")
        editor.chmod(0o755)
        self.env = {"HOME": str(self.home), "PATH": f"{os.path.dirname(BUN)}:/usr/bin:/bin", "TERM": "xterm-256color", "LANG": "C.UTF-8",
                    "EDITOR": str(editor), "PS1": "SHELL-READY> ", "TMPDIR": str(self.dir), **env}
        self.sock = str(self.dir / "tmux.sock")

    def stored(self):
        p = subprocess.run([BUN, str(HERE / "make-session.ts"), TREE, str(self.work), str(TURNS), str(ROWS)],
                           env=self.env, cwd=self.work, capture_output=True, text=True)
        if p.returncode:
            raise RuntimeError(f"UNKNOWN: no stored session: {p.stderr[-600:]}")
        say("   session", p.stdout.strip(), os.path.getsize(p.stdout.strip()), "bytes")

    def tmux(self, *a, **k):
        return subprocess.run(["tmux", "-S", self.sock, *a], capture_output=True, text=True, **k)

    def start(self, columns=120, lines=40):
        conf = self.dir / "tmux.conf"
        conf.write_text("set -g history-limit 300000\nset -g default-terminal xterm-256color\nset -g status off\nset -sg escape-time 0\n")
        inner = ["env", "-i", *[f"{k}={v}" for k, v in self.env.items()], "python3", "-I", str(HERE / "slowpty.py"),
                 str(self.rate), str(self.count), "bash", "--norc", "--noprofile", "-i"]
        p = self.tmux("-f", str(conf), "new-session", "-d", "-x", str(columns), "-y", str(lines), "-c", str(self.work), *inner)
        if p.returncode:
            raise RuntimeError(f"UNKNOWN: tmux: {p.stderr}")
        self.wait("a shell", lambda: "SHELL-READY>" in self.screen())

    def keys(self, *k, literal=False):
        self.tmux("send-keys", *(["-l"] if literal else []), *k)
        return time.time()

    def screen(self):
        return self.tmux("capture-pane", "-p").stdout

    def everything(self):
        return self.tmux("capture-pane", "-p", "-J", "-S", "-").stdout

    def passed(self):
        try:
            return int(self.count.read_text())
        except (OSError, ValueError):
            return 0

    def wait(self, what, fn, seconds=90, step=0.05):
        end = time.time() + seconds
        while time.time() < end:
            v = fn()
            if v:
                return v
            time.sleep(step)
        raise RuntimeError(f"UNKNOWN: {what} did not come in {seconds} s; screen: {self.screen()[-700:]!r}")

    def quiet(self, seconds=2.5, limit=180):
        """Until the terminal got nothing new for `seconds`."""
        last, since, end = self.passed(), time.time(), time.time() + limit
        while time.time() < end:
            time.sleep(0.2)
            n = self.passed()
            if n != last:
                last, since = n, time.time()
            elif time.time() - since > seconds:
                return
        raise RuntimeError(f"UNKNOWN: the terminal was not quiet in {limit} s")

    def omp(self, *args):
        self.keys(" ".join([*OMP, "--no-lsp", "--no-extensions", "--continue", *args]), literal=True)
        self.keys("Enter")

    def pid(self):
        """omp's process: the one with --continue that is no shell."""
        out = subprocess.run(["ps", "-eo", "pid=,stat=,comm=,args="], capture_output=True, text=True).stdout
        for line in out.splitlines():
            f = line.split(None, 3)
            if len(f) == 4 and "--continue" in f[3] and str(OMP[-1]) in f[3] and f[2] not in ("bash", "sh", "tmux", "tmux: server", "python3"):
                try:
                    if str(self.home) in Path(f"/proc/{f[0]}/environ").read_text(errors="replace"):
                        return int(f[0]), f[1]
                except OSError:
                    continue
        return None

    def editors(self, kind="start"):
        return [x.split() for x in self.log.read_text().splitlines() if x.startswith(kind)]

    def stop(self):
        p = self.pid()
        if p:
            os.kill(p[0], signal.SIGCONT)
            os.kill(p[0], signal.SIGKILL)
        self.tmux("kill-server")

    def counted(self):
        """How often each row of the stored session stands in the terminal, scrollback included."""
        got = Counter(re.findall(r"row-\d+-\d+\b", self.everything()))
        want = [f"row-{t}-{n}" for t in range(TURNS) for n in range(ROWS)]
        missing = [w for w in want if not got[w]]
        double = [w for w in want if got[w] > 1]
        return {"rows": len(want), "once": sum(got[w] == 1 for w in want), "missing": len(missing), "twice or more": len(double),
                "first missing/double": [*missing[:2], *double[:2]]}

    def composer(self):
        return [x.rstrip() for x in self.screen().splitlines() if x.strip()][-8:]


def at_rest(name, env=None):
    """A started omp whose whole history the terminal has."""
    t = Term(name, env or {})
    t.stored()
    t.start()
    t.omp()
    t.wait("the transcript", lambda: f"row-{TURNS - 1}-{ROWS - 1}" in t.screen(), 120)
    t.quiet()
    say("   at rest:", json.dumps(t.counted()), "bytes so far", t.passed())
    return t


def edit(t, text):
    """In the vim that is open: a new line, then save and leave."""
    t.rate.write_text("0")
    t.wait("vim's screen", lambda: re.search(r"^~", t.screen(), re.M), 60)
    n = len(t.editors("end"))
    t.keys("o" + text, literal=True)
    t.keys("Escape")
    time.sleep(0.3)
    t.keys(":wq", literal=True)
    t.keys("Enter")
    t.wait("vim to end", lambda: len(t.editors("end")) > n, 30)


def ctrl_g(t, case, redraw, draft="DRAFT-BEFORE", rate=None, settle=0.7):
    t.keys(draft, literal=True)
    t.wait("the draft", lambda: draft in t.screen(), 20)
    t.rate.write_text(str(SLOW if rate is None else rate))
    time.sleep(0.2)
    n, before = len(t.editors()), t.passed()
    redraw()
    time.sleep(settle)
    pressed = t.keys("C-g")
    held = "UNKNOWN"
    try:
        t.wait("an editor", lambda: len(t.editors()) > n, 90, 0.02)
        held = round(float(t.editors()[n][1]) - pressed, 2)
        got = t.passed() - before
        edit(t, "TYPED-IN-VIM")
        t.quiet()
        screen = "\n".join(t.composer())
        row(case, held=held, bytes_read_before_editor=got, editors=len(t.editors()) - n, draft_back=draft in screen,
            edited_text_back="TYPED-IN-VIM" in screen, **t.counted())
    except RuntimeError as e:
        t.rate.write_text("0")
        row(case, held=held, error=str(e)[:900])


def case_history_redraw():
    """Ctrl+G and Ctrl+Z while the terminal still reads a redraw of the whole history (Ctrl+T, which redraws it)"""
    t = at_rest("redraw")
    try:
        ctrl_g(t, "Ctrl+G during a history redraw", lambda: t.keys("C-t"))
        t.rate.write_text(str(SLOW))
        time.sleep(0.2)
        t.keys("C-t")
        time.sleep(0.7)
        pressed = t.keys("C-z")
        try:
            t.wait("omp to stop", lambda: (t.pid() or (0, ""))[1].startswith("T"), 90, 0.05)
            held = round(time.time() - pressed, 2)
            t.rate.write_text("0")
            t.wait("the shell", lambda: "SHELL-READY>" in "\n".join(t.composer()[-3:]), 60)
            t.keys("echo IN-THE-SHELL-$((40+2))", literal=True)
            t.keys("Enter")
            t.wait("the shell's answer", lambda: "IN-THE-SHELL-42" in t.screen(), 20)
            shell_screen = [x for x in t.screen().splitlines() if x.strip()][:6]
            t.keys("fg", literal=True)
            t.keys("Enter")
            t.wait("omp again", lambda: not (t.pid() or (0, "T"))[1].startswith("T"), 30)
            t.wait("the transcript again", lambda: f"row-{TURNS - 1}-{ROWS - 1}" in t.screen(), 60)
            t.quiet()
            row("Ctrl+Z during a history redraw", held=held, first_lines_of_the_shell_screen=shell_screen,
                draft_back="TYPED-IN-VIM" in "\n".join(t.composer()), **t.counted())
        except RuntimeError as e:
            row("Ctrl+Z during a history redraw", error=str(e)[:900])
    finally:
        t.stop()


def case_start():
    """Ctrl+G while the terminal still reads the history that a start with --continue writes"""
    t = Term("start", {})
    t.stored()
    t.start()
    t.rate.write_text(str(SLOW))
    n = len(t.editors())
    t.omp()
    try:
        t.wait("the first rows", lambda: re.search(r"row-\d+-\d+", t.screen()), 120)
        time.sleep(1)
        pressed = t.keys("C-g")
        t.wait("an editor", lambda: len(t.editors()) > n, 200, 0.02)
        held = round(float(t.editors()[n][1]) - pressed, 2)
        edit(t, "TYPED-IN-VIM")
        t.quiet()
        row("Ctrl+G during the history of a start", held=held, editors=len(t.editors()) - n,
            edited_text_back="TYPED-IN-VIM" in "\n".join(t.composer()), **t.counted())
    except RuntimeError as e:
        row("Ctrl+G during the history of a start", error=str(e)[:900])
    finally:
        t.stop()


def case_start_suspend():
    """Ctrl+Z while the terminal still reads the history that a start with --continue writes; then fg"""
    t = Term("suspend", {})
    t.stored()
    t.start()
    t.rate.write_text(str(SLOW))
    t.omp()
    try:
        t.wait("the first rows", lambda: re.search(r"row-\d+-\d+", t.screen()), 120)
        time.sleep(1)
        before = t.passed()
        pressed = t.keys("C-z")
        t.wait("omp to stop", lambda: (t.pid() or (0, ""))[1].startswith("T"), 200, 0.02)
        held, got = round(time.time() - pressed, 2), t.passed() - before
        t.rate.write_text("0")
        t.wait("the shell", lambda: "SHELL-READY>" in "\n".join(t.composer()[-3:]), 60)
        t.keys("echo IN-THE-SHELL-$((40+2))", literal=True)
        t.keys("Enter")
        t.wait("the shell's answer", lambda: "IN-THE-SHELL-42" in t.screen(), 20)
        shell_screen = [x for x in t.screen().splitlines() if x.strip()][:6]
        t.keys("fg", literal=True)
        t.keys("Enter")
        t.wait("the transcript again", lambda: f"row-{TURNS - 1}-{ROWS - 1}" in t.screen(), 60)
        t.quiet()
        row("Ctrl+Z during the history of a start", held=held, bytes_read_while_held=got, first_lines_of_the_shell_screen=shell_screen, **t.counted())
    except RuntimeError as e:
        row("Ctrl+Z during the history of a start", error=str(e)[:900])
    finally:
        t.stop()


def case_start_resize():
    """a start with --continue, then a resize and Ctrl+G in one go, at 25 moments of the start: the frame with the
    transcript may be the one that the resize holds back"""
    tries = []
    for k in range(25):
        after = round(0.06 * k, 2)
        t = Term(f"startresize{k}", {})
        try:
            t.stored()
            t.start()
            t.rate.write_text(str(SLOW))
            t.omp()
            time.sleep(0.3)
            base = t.passed()
            t.wait("omp's first bytes", lambda: t.passed() > base, 60, 0.004)
            time.sleep(after)
            before = t.passed()
            pressed = time.time()
            t.tmux("resize-window", "-x", "90", "-y", "32", ";", "send-keys", "C-g")
            one = {"after": after, "read_when_pressed": before - base}
            try:
                t.wait("an editor", lambda: t.editors(), 45, 0.02)
                one["held"] = round(float(t.editors()[0][1]) - pressed, 2)
                one["read_while_held"] = t.passed() - before
            except RuntimeError:
                one["held"] = "no editor in 45 s"
            tries.append(one)
        except RuntimeError as e:
            tries.append({"after": after, "error": str(e)[:300]})
        finally:
            t.stop()
    held = [x["held"] for x in tries if isinstance(x.get("held"), float)]
    row("a resize and Ctrl+G during a start", tries=len(tries), with_an_editor=len(held), longest=max(held, default="UNKNOWN"),
        over_3_s=sum(h > 3 for h in held), each=tries)


def case_start_drag():
    """a start with --continue while the window is dragged (a new width every 40 ms), then Ctrl+G right after the last
    width: the drag holds back the frame with the transcript, so the handoff has it still to write"""
    tries = []
    for k in range(8):
        t = Term(f"startdrag{k}", {})
        try:
            t.stored()
            t.start()
            t.rate.write_text(str(SLOW))
            t.omp()
            time.sleep(0.3)
            base = t.passed()
            t.wait("omp's first bytes", lambda: t.passed() > base, 60, 0.004)
            began, n = time.time(), 0
            while time.time() - began < 0.9 + 0.15 * k:
                n += 1
                t.tmux("resize-window", "-x", str(100 + n % 2), "-y", "32")
                time.sleep(0.03)
            before = t.passed()
            pressed = time.time()
            t.tmux("resize-window", "-x", "90", "-y", "32", ";", "send-keys", "C-g")
            one = {"dragged": round(pressed - began, 2), "widths": n, "read_when_pressed": before - base}
            try:
                t.wait("an editor", lambda: t.editors(), 45, 0.02)
                one["held"] = round(float(t.editors()[0][1]) - pressed, 2)
                one["read_while_held"] = t.passed() - before
                t.rate.write_text("0")
                edit(t, "TYPED-IN-VIM")
                t.quiet()
                one["edited_text_back"] = "TYPED-IN-VIM" in "\n".join(t.composer())
                one["rows"] = t.counted()
            except RuntimeError as e:
                one.setdefault("held", "no editor in 45 s")
                one["error"] = str(e)[:300]
            tries.append(one)
        except RuntimeError as e:
            tries.append({"error": str(e)[:300]})
        finally:
            t.stop()
    held = [x["held"] for x in tries if isinstance(x.get("held"), float)]
    row("Ctrl+G right after a drag during a start", tries=len(tries), with_an_editor=len(held), longest=max(held, default="UNKNOWN"),
        over_3_s=sum(h > 3 for h in held), each=tries)


def case_resize_rebuild():
    """`tui.resizeScrollback: rebuild`, a session at rest: a new width, which redraws the whole history, and Ctrl+G so soon
    after it that the frame is still held back; at 40 KB/s and at 2,000 bytes a second"""
    MORE_CONFIG["tui"] = {"resizeScrollback": "rebuild"}
    try:
        for rate in (SLOW, 2000):
            t, tries = at_rest(f"rebuild{rate}"), []
            try:
                for k, after in enumerate((0, 0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 1.0)):
                    n = len(t.editors())
                    t.rate.write_text(str(rate))
                    before = t.passed()
                    t.tmux("resize-window", "-x", str(100 + k), "-y", "32")
                    time.sleep(after)
                    pressed = t.keys("C-g")
                    one = {"after": after, "read_when_pressed": t.passed() - before}
                    try:
                        t.wait("an editor", lambda: len(t.editors()) > n, 60, 0.02)
                        one["held"] = round(float(t.editors()[-1][1]) - pressed, 2)
                    except RuntimeError as e:
                        one["held"] = "no editor in 60 s"
                    one["read_while_held"] = t.passed() - before
                    t.rate.write_text("0")
                    if len(t.editors()) <= n:
                        t.wait("the late editor", lambda: len(t.editors()) > n, 60, 0.02)
                    edit(t, f"TYPED-{k}")
                    t.quiet()
                    one["redrawn"] = t.passed() - before
                    one["edited_text_back"] = f"TYPED-{k}" in t.everything()
                    one["rows"] = t.counted()
                    tries.append(one)
            except RuntimeError as e:
                tries.append({"error": str(e)[:400]})
            finally:
                t.stop()
            held = [x["held"] for x in tries if isinstance(x.get("held"), float)]
            row(f"resizeScrollback rebuild, a new width, then Ctrl+G, {rate} bytes a second", tries=len(tries), with_an_editor=len(held),
                longest=max(held, default="UNKNOWN"), over_3_s=sum(h > 3 for h in held), each=tries)
    finally:
        MORE_CONFIG.clear()


def case_resize():
    """a resize followed at once by Ctrl+G, at a slow and at an unlimited terminal"""
    for label, rate in (("slow terminal", SLOW), ("terminal at full speed", 0)):
        t = at_rest("resize" + str(rate))
        try:
            ctrl_g(t, f"resize, then Ctrl+G at once, {label}", lambda: t.tmux("resize-window", "-x", "90", "-y", "32"), rate=rate, settle=0)
        finally:
            t.stop()


def case_image_paste():
    """two Ctrl+G typed while pasted images still load; then the same with keys between them"""
    images = []
    for n in range(4):
        p = BASE / f"picture-{n}.png"
        subprocess.run(["convert", "-size", "6000x6000", "plasma:fractal", str(p)], check=True)
        images.append(str(p))
    for label, keys in (("two Ctrl+G", ["C-g", "C-g"]), ("Ctrl+G, x, Ctrl+G", ["C-g", "x", "C-g"])):
        t = at_rest("paste" + str(len(keys)))
        try:
            t.keys("DRAFT-BEFORE ", literal=True)
            t.wait("the draft", lambda: "DRAFT-BEFORE" in t.screen(), 20)
            n = len(t.editors())
            t.tmux("set-buffer", " ".join(images))
            t.tmux("paste-buffer", "-p")
            t.tmux("send-keys", *keys)
            t.wait("an editor", lambda: len(t.editors()) > n, 60, 0.02)
            time.sleep(4)
            starts, ends = len(t.editors()) - n, len(t.editors("end"))
            at_once = starts - ends
            say("   editor log:", t.log.read_text().strip())
            screens = [x for x in t.screen().splitlines() if x.strip()][:4]
            for k in range(6):  # end every editor that is open, or that opens after
                try:
                    edit(t, f"TYPED-IN-VIM-{k}")
                except RuntimeError as e:
                    if k == 0:
                        row(f"image paste, {label}", editors_open_at_once=at_once, screen=screens, error=str(e)[:900])
                    break
                time.sleep(3)
                if len(t.editors()) == len(t.editors("end")):
                    break
            t.quiet()
            screen = "\n".join(t.composer())
            row(f"image paste, {label}", editors_open_at_once=at_once, editors_started=len(t.editors()) - n,
                draft_back="DRAFT-BEFORE" in screen, edits_back=re.findall(r"TYPED-IN-VIM-\d", screen),
                image_chips=re.findall(r"\[?(?:Image|image)[^\]\n]{0,24}\]?", screen)[:6], composer=t.composer())
        except RuntimeError as e:
            row(f"image paste, {label}", error=str(e)[:900])
        finally:
            t.stop()


def case_xterm():
    """xterm that draws every line (no jump scroll), at its own speed: Ctrl+G during a history redraw"""
    t = Term("xterm", {"DISPLAY": ":99"})
    t.stored()
    cmd = " ".join([*OMP, "--no-lsp", "--no-extensions", "--continue"])
    env = {**t.env, "DISPLAY": ":99"}
    x = subprocess.Popen(["xterm", "+j", "-fa", "DejaVu Sans Mono", "-fs", "10", "-geometry", "120x40", "-sl", "100000", "-T", "LT-XTERM",
                          "-e", "python3", "-I", str(HERE / "slowpty.py"), str(t.rate), str(t.count), "bash", "--norc", "--noprofile", "-c", cmd],
                         env=env, cwd=t.work, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    xdo = lambda *a: subprocess.run(["xdotool", *a], env={**os.environ, "DISPLAY": ":99"}, capture_output=True, text=True)
    try:
        t.wait("xterm's window", lambda: xdo("search", "--class", "xterm").stdout.split(), 30)
        win = xdo("search", "--class", "xterm").stdout.split()
        xdo("windowfocus", win[0])
        n, size = len(t.editors()), 0
        t.wait("bytes for xterm", lambda: t.passed() > 30000, 60, 0.01)
        read = t.passed()
        pressed = time.time()
        xdo("key", "ctrl+g")
        t.wait("an editor in xterm", lambda: len(t.editors()) > n, 120, 0.02)
        held = round(float(t.editors()[n][1]) - pressed, 2)
        got = t.passed() - size
        time.sleep(1)
        subprocess.run(["import", "-window", "root", str(RES / f"xterm-{VARIANT}-editor.png")], env={**os.environ, "DISPLAY": ":99"})
        xdo("type", ":wq")
        xdo("key", "Return")
        t.wait("vim to end", lambda: t.editors("end"), 30)
        t.quiet()
        subprocess.run(["import", "-window", "root", str(RES / f"xterm-{VARIANT}-after.png")], env={**os.environ, "DISPLAY": ":99"})
        row("xterm +j, Ctrl+G during the history of a start", held=held, history_bytes=t.passed(), read_when_pressed=read, read_when_the_editor_started=got,
            editors=len(t.editors()) - n)
    except (RuntimeError, IndexError) as e:
        row("xterm +j, Ctrl+G during the history of a start", error=str(e)[:900])
    finally:
        p = t.pid()
        if p:
            os.kill(p[0], signal.SIGKILL)
        x.kill()


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    only = os.environ.get("LT_CASES")
    for fn in (case_history_redraw, case_start, case_start_suspend, case_start_resize, case_start_drag, case_resize_rebuild, case_resize, case_image_paste, case_xterm):
        if only and fn.__name__ not in only.split(","):
            continue
        say(f"\n== {fn.__name__}: {fn.__doc__}")
        try:
            fn()
        except Exception as e:
            row(fn.__name__, error=f"UNKNOWN set-up: {type(e).__name__}: {e}"[:1200])
    (RES / f"probe4-{VARIANT}.json").write_text(json.dumps(rows, indent=1))
    with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
        f.write(f"### editor and suspend: {VARIANT}\n\n| case | held (s) | the rest |\n| --- | --- | --- |\n")
        for r in rows:
            rest = {k: v for k, v in r.items() if k not in ("variant", "case", "held")}
            f.write(f"| {r['case']} | {r.get('held', '')} | {json.dumps(rest).replace('|', '/')[:1500]} |\n")
    sys.exit(0 if rows else 1)


if __name__ == "__main__":
    main()
