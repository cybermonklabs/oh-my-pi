#!/usr/bin/env python3
"""The real omp in a real terminal: what is typed or pasted while omp still starts, and what of it reaches the model.
A server on 127.0.0.1 notes the text of each request. LT_VARIANT names the build, LT_OMP is its argv as JSON.

After each start the probe presses Enter once more, so that a text which stayed in the composer shows as a second request.
"""
import fcntl
import http.server
import importlib.util
import json
import os
import pty
import re
import signal
import struct
import subprocess
import termios
import threading
import time
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("probe4", HERE / "probe4.py")
p4 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p4)
RES, VARIANT, OMP = p4.RES, p4.VARIANT, p4.OMP
OFFSETS = (0.03, 0.1, 0.2, 0.3, 0.45, 0.6, 0.8, 1.0, 1.3, 1.7, 2.2, 3.0)


class Model:
    def __init__(self):
        self.seen, self.all = [], set()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                texts = []
                for m in body.get("messages", []):
                    if m["role"] == "user":
                        c = m["content"]
                        texts.append(c if isinstance(c, str) else "\n".join(x.get("text", "") for x in c if x.get("type") == "text"))
                own = [re.sub(r"<system-reminder>.*?</system-reminder>", "", x, flags=re.S).strip() for x in texts]
                own = [x for x in own if x]
                # omp's own calls that predict the user's next message are no prompt of the user.
                if own and "<composer-prediction>" not in own[-1]:
                    outer.seen.append(own[-1])
                    outer.all.update(own)
                chunk = lambda d, f: {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m", "choices": [{"index": 0, "delta": d, "finish_reason": f}]}
                usage = {**chunk({}, None), "choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 1, "total_tokens": 10}}
                out = "".join("data: " + json.dumps(x) + "\n\n" for x in (chunk({"role": "assistant", "content": "ANSWER"}, None), chunk({}, "stop"), usage)) + "data: [DONE]\n\n"
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(out.encode())))
                self.end_headers()
                self.wfile.write(out.encode())

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


def term(name, model, config=None, stored=False, repository=False, start=True):
    p4.MORE_CONFIG.clear()
    # Setup is done, unless the case is about the setup: else a fresh start opens its screen and takes the keys.
    p4.MORE_CONFIG.update(config or {"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}})
    t = p4.Term(name, {})
    f = t.home / ".omp" / "agent" / "models.yml"
    m = json.loads(f.read_text())
    m["providers"]["fake"]["baseUrl"] = f"http://127.0.0.1:{model.port}/v1"
    f.write_text(json.dumps(m))
    if stored:
        t.stored()
    if callable(repository):
        repository(t)
    elif repository:
        (t.work / "a.txt").write_text("a\n")
        for c in (["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one"]):
            subprocess.run(["git", *c], cwd=t.work, check=True, capture_output=True)
    if start:
        t.start()
    return t


def launch(t, *args):
    t.keys(" ".join([*OMP, "--no-lsp", "--no-extensions", "--no-title", *args]), literal=True)
    return t.keys("Enter")


def kill(t):
    """omp and all else of this terminal."""
    out = subprocess.run(["ps", "-eo", "pid="], capture_output=True, text=True).stdout
    for pid in map(int, out.split()):
        try:
            if str(t.home) in Path(f"/proc/{pid}/environ").read_text(errors="replace") and pid != os.getpid():
                os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    t.tmux("kill-server")


def after(began, offset):
    time.sleep(max(0, began + offset - time.time()))


def rest(t, model, least, limit=150, still=3):
    """Wait `least` seconds, then until neither the screen nor the number of requests has changed for `still` seconds."""
    time.sleep(least)
    began = since = time.time()
    last = None
    while time.time() - began < limit:
        now = (t.screen(), len(model.seen))
        if now != last:
            last, since = now, time.time()
        elif time.time() - since > still:
            return True
        time.sleep(0.25)
    return False


def shown(t, n=9):
    return [x.rstrip() for x in t.screen().splitlines() if x.strip()][-n:]


def gaps(lines, got, name):
    """Which of `lines` are in none of the messages, as ranges; keeps the messages when any is missing."""
    have = set(got.split("\n"))
    gone = [k for k, x in enumerate(lines) if x not in have and x not in got]
    runs = []
    for k in gone:
        if runs and runs[-1][1] == k - 1:
            runs[-1][1] = k
        else:
            runs.append([k, k])
    if gone:
        (RES / ("lost-" + re.sub(r"\W+", "-", name) + ".txt")).write_text(got)
    # Whole, once and in order: what stands in the messages, without the chip's tags and without blank edges of lines.
    own = [x.strip() for x in re.sub(r"</?ATT[^>]*>|</?attachment[^>]*>", "\n", got).split("\n") if x.strip()]
    want = [x.strip() for x in lines if x.strip()]
    at = next((k for k in range(len(own) - len(want) + 1) if own[k:k + len(want)] == want), None) if want else 0
    whole = at is not None and sum(x in set(want) for x in own) == len(want)
    if not whole and not gone:
        (RES / ("order-" + re.sub(r"\W+", "-", name) + ".txt")).write_text(got)
    return {"lines": len(lines), "lines in no message": len(gone), "gaps": len(runs), "first gaps": runs[:8], "whole, once, in order": whole,
            "in front": own[:at][-2:] if whole else None, "behind": own[at + len(want):][:3] if whole else None}


def settle(t, model, n, seconds, whole=None, question=None, close="Escape"):
    """What was sent without a further key, then what one more Enter sends. `question`: what a screen shows that waits
    on the user before the first prompt; it is closed with the key `close` first."""
    rested = rest(t, model, seconds)
    alone, screen, extra = model.seen[n:], shown(t), {}
    if question:
        extra["question was open"] = bool(re.search(question, t.screen()))
        for _ in range(14):
            if not re.search(question, t.screen()):
                break
            t.keys(close)
            rest(t, model, 1, 30, 1.5)
        extra.update({"question closed": not re.search(question, t.screen()), "sent when it closed": model.seen[n + len(alone):], "screen then": shown(t)})
    m = len(model.seen)
    t.keys("Enter")
    after_enter = rest(t, model, 1.5, 90, 2)
    more = model.seen[m:]
    extra.update({"rested": rested, "rested after Enter": after_enter})
    if whole is None:
        return {"sent": alone, "one more Enter sends": more, "screen": screen, **extra}
    # A long paste may first open a menu that asks how to take it.
    for _ in range(3):
        if "Insert as editable text" not in t.screen() and "Paste inline" not in t.screen() and more:
            break
        t.keys("Enter")
        rest(t, model, 2.5, 90, 2)
        more = model.seen[m:]
    got = "\n".join(alone + more)
    lines = whole.splitlines()
    return {"sent": [x[:200] for x in alone[:3]], "messages sent by themselves": len(alone), "then sent with Enter": [x[:120] + " ... " + x[-80:] for x in more[:3]],
            "as pasted": any(x.strip() == whole.strip() for x in more), **gaps(lines, got, f"{VARIANT}-{t.dir.name}"), "screen": screen, **extra}


def starts(case, model, act, args=(), config=None, stored=False, offsets=OFFSETS, seconds=6, wanted=None, whole=None, repository=False, question=None, busy=0, close="Escape"):
    tries = []
    load = [subprocess.Popen(["python3", "-c", "while True: pass"]) for _ in range(busy)]
    for offset in offsets:
        t = None
        try:
            t = term(re.sub(r"\W+", "-", f"{case}-{offset}"), model, config, stored, repository)
            n = len(model.seen)
            model.all.clear()
            began = launch(t, *args)
            after(began, offset)
            act(t)
            tries.append({"offset": offset, **settle(t, model, n, seconds, whole, question, close)})
        except Exception as e:
            tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:500]})
        finally:
            if t:
                kill(t)
    for p in load:
        p.kill()
        p.wait()
    good = [x for x in tries if "error" not in x]
    p4.row(case, tries=len(tries), read=len(good), sent_by_itself=sum(bool(x["sent"]) for x in good),
           **({"not_as_wanted": [x["offset"] for x in good if not wanted(x)]} if wanted else {}), each=tries)


def typed(t):
    t.keys("PROMPT-ONE", literal=True)
    t.keys("Enter")


def edited(t):
    typed(t)
    time.sleep(0.02)
    t.keys(" AND-MORE", literal=True)


def paste(text):
    def act(t):
        f = t.dir / "paste"
        f.write_text(text)
        t.tmux("load-buffer", str(f))
        t.tmux("paste-buffer", "-p")
    return act


def then(*acts):
    def act(t):
        for a in acts:
            if isinstance(a, float):
                time.sleep(a)
            else:
                a(t)
    return act


def enter(t):
    t.keys("Enter")


def direct(case, model, parts, wanted, whole=None, answers=True, offsets=(0.03, 0.2, 0.45, 0.8, 1.5)):
    """omp on a plain pty, without tmux and without the relay. `parts`: byte strings to write and pauses.
    `answers`: whether the terminal answers the question for its device attributes (CSI c)."""
    tries = []
    for offset in offsets:
        t = term(re.sub(r"\W+", "-", f"direct-{answers}-{case}-{offset}"), model, start=False)
        t.sock = str(t.dir / "none")
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        out, asked = bytearray(), [0]

        def read():
            while True:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    return
                if not data:
                    return
                out.extend(data)
                n = out.count(b"\x1b[c")
                while answers and asked[0] < n:
                    asked[0] += 1
                    os.write(master, b"\x1b[?62;22c")

        def write(data):
            while data:
                data = data[os.write(master, data[:4096]):]

        def quiet(least, limit, still=4):
            time.sleep(least)
            began = since = time.time()
            last = None
            while time.time() - began < limit:
                now = (len(out) // 400, len(model.seen))
                if now != last:
                    last, since = now, time.time()
                elif time.time() - since > still:
                    return True
                time.sleep(0.25)
            return False
        threading.Thread(target=read, daemon=True).start()
        n = len(model.seen)
        model.all.clear()
        env = {"PATH": "/usr/bin:/bin", **t.env}
        p = subprocess.Popen(["setsid", "-c", *OMP, "--no-lsp", "--no-extensions", "--no-title"], stdin=slave, stdout=slave, stderr=slave, cwd=t.work, env=env)
        os.close(slave)
        try:
            after(time.time(), offset)
            for x in parts:
                time.sleep(x) if isinstance(x, float) else write(x)
            rested = quiet(6, 150)
            alone = model.seen[n:]
            m = len(model.seen)
            write(b"\r")
            quiet(2, 60, 3)
            if whole and len(model.seen) == m:
                write(b"\r")
                quiet(2, 60, 3)
            more = model.seen[m:]
            row = {"offset": offset, "sent": [x[:200] for x in alone[:3]], "messages sent by themselves": len(alone), "one more Enter sends": [x[:120] + " ... " + x[-60:] if len(x) > 200 else x for x in more[:3]],
                   "rested": rested, "questions answered": asked[0], "alive": p.poll() is None}
            if whole:
                row.update(gaps(whole.splitlines(), "\n".join(alone + more).replace("\r", "\n"), f"{VARIANT}-{t.dir.name}"))
            tries.append(row)
        except Exception as e:
            tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:500]})
        finally:
            kill(t)
            p.kill()
            p.wait()
            os.close(master)
    good = [x for x in tries if "error" not in x]
    p4.row(f"plain pty, {'answers' if answers else 'answers nothing'}: {case}", tries=len(tries), read=len(good), sent_by_itself=sum(bool(x["sent"]) for x in good),
           not_as_wanted=[x["offset"] for x in good if not wanted(x)], each=tries)


def held(model):
    """The first line stands in the tty before omp reads keys, the rest comes a moment later: that is where the blank second line
    was lost. The moment at which omp takes over the tty is not known, so the gap between the two is varied."""
    for name, first, rest in (("a blank second line", "b-one\n", "\nb-two\nb-three\n"), ("two blank lines behind the first", "b-one\n", "\n\nb-two\nb-three\n"), ("no blank line", "b-one\n", "b-two\nb-three\n")):
        cr = lambda x: x.replace("\n", "\r").encode()
        tries = []
        for gap in [round(0.02 + 0.03 * k, 2) for k in range(18)]:
            direct(f"held: {name}, the rest {gap} s later", model, [cr(first), gap, cr(rest)], lambda x: not x["sent"], offsets=(0.03,))
            x = p4.rows.pop()["each"][0]
            got = [m.replace("\r", "\n") for m in x.get("one more Enter sends", [])]
            tries.append({"gap": gap, **x, "right": got == [(first + rest).strip()]})
        good = [x for x in tries if "error" not in x]
        p4.row(f"held: {name}", tries=len(tries), read=len(good), sent_by_itself=sum(bool(x["sent"]) for x in good), wrong=[(x["gap"], x["one more Enter sends"]) for x in good if not x["right"]], each=tries)


def blanks(model):
    """Pastes with blank lines. `END` is typed behind the paste, so that blank lines at its end stand inside the message; what
    stands in the editor is compared with the same paste 4 s after the launch, which the terminal marks."""
    for name, text in (("at the start", "\nb-one\nb-two\n"), ("second line", "b-one\n\nb-two\n"), ("three in a row", "b-one\n\n\n\nb-two\n"), ("at the end", "b-one\nb-two\n\n\n"),
                       ("two at the start, no end", "\n\nb-one\nb-two"), ("everywhere", "\n\nb-one\n\nb-two\n\n\nb-three\n\n")):
        tries, right = [], None
        for offset in (4.0, 0.03, 0.06, 0.09, 0.12, 0.15, 0.18, 0.21, 0.25, 0.3):
            t = term(re.sub(r"\W+", "-", f"blank-{name}-{offset}"), model)
            try:
                n = len(model.seen)
                after(launch(t), offset)
                paste(text)(t)
                rested = rest(t, model, 3, 60, 2)
                alone, m = model.seen[n:], len(model.seen)
                editor = [x.strip(" \u2502\u2503|\u2570\u2500\u256d\u256e\u256f") for x in t.screen().rstrip().splitlines()]
                k = max((k for k, x in enumerate(editor) if "work" in x and "\u2b22" in x), default=None)
                editor = editor[k + 1:] if k is not None else ["UNKNOWN: no status line"]
                t.keys("END", literal=True)
                t.keys("Enter")
                rest(t, model, 1.5, 60, 2)
                more = model.seen[m:]
                right = editor if right is None else right
                tries.append({"offset": offset, "sent": alone, "message": more, "message right": more == [(text + "END").strip()], "editor": editor, "editor as with a late paste": editor == right, "rested": rested})
            except Exception as e:
                tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:400]})
            finally:
                kill(t)
        good = [x for x in tries if "error" not in x]
        p4.row(f"blank lines: {name}", tries=len(tries), read=len(good), sent_by_itself=sum(bool(x["sent"]) for x in good), message_wrong=[x["offset"] for x in good if not x["message right"]],
               editor_differs=[x["offset"] for x in good if not x["editor as with a late paste"]], each=tries)


def with_draft(model):
    """A session whose omp ended with a text in its composer; the next start brings the text back."""
    for case, act in (("a restored draft, no key", lambda t: None), ("a restored draft, only Enter during the start", lambda t: t.keys("Enter"))):
        tries = []
        for offset in (0.03, 0.2, 0.45, 0.8, 1.0, 1.3, 1.7) if "Enter" in case else (0.03,):
            t = term(re.sub(r"\W+", "-", f"{case}-{offset}"), model)
            try:
                launch(t)
                time.sleep(4)
                t.keys("FIRST", literal=True)
                t.keys("Enter")
                t.wait("the first answer", lambda: "ANSWER" in t.screen(), 30)
                time.sleep(1)
                t.keys("OLD-DRAFT", literal=True)
                time.sleep(1)
                for pid in subprocess.run(["pgrep", "-f", "no-title"], capture_output=True, text=True).stdout.split():
                    try:
                        if str(t.home) in Path(f"/proc/{pid}/environ").read_text(errors="replace") and Path(f"/proc/{pid}/comm").read_text().strip() not in ("bash", "python3"):
                            os.kill(int(pid), signal.SIGTERM)
                    except OSError:
                        pass
                time.sleep(3)
                t.keys("C-l")
                n = len(model.seen)
                began = launch(t, "--continue")
                after(began, offset)
                act(t)
                tries.append({"offset": offset, **settle(t, model, n, 6)})
            except Exception as e:
                tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:500]})
            finally:
                kill(t)
        p4.row(case, tries=len(tries), sent_by_itself=sum(bool(x.get("sent")) for x in tries),
               draft_came_back=sum("OLD-DRAFT" in json.dumps([x.get("sent"), x.get("one more Enter sends")]) for x in tries), each=tries)


def paths(model):
    t = term("paths", model)
    images = []
    for n in range(3):
        raw = b"".join(b"\0" + os.urandom(9000) for _ in range(2500))
        part = lambda kind, data: len(data).to_bytes(4, "big") + kind + data + zlib.crc32(kind + data).to_bytes(4, "big")
        f = t.dir / f"picture-{n}.png"
        f.write_bytes(b"\x89PNG\r\n\x1a\n" + part(b"IHDR", (3000).to_bytes(4, "big") + (2500).to_bytes(4, "big") + b"\x08\x02\0\0\0") + part(b"IDAT", zlib.compress(raw, 0)) + part(b"IEND", b""))
        images.append(str(f))
    note = t.work / "note.txt"
    note.write_text("x")
    try:
        launch(t)
        time.sleep(5)
        for case, before, pasted in (
            ("a path right after a word", "see", str(note)), ("a path after a word and a space", "see ", str(note)),
            ("a path after a bracket", "see (", str(note)), ("a path at the start", "", str(note)),
            ("the rest of a path after a word", "src", "/index.ts"), ("a version after a word", "v1", ".2"),
            ("words after a word", "see", "other words"), ("two slashes after a colon", "http:", "//example.com"),
            ("three images that are too large", "", " ".join(images)), ("three images that are too large, after a word", "see", " ".join(images)),
        ):
            n = len(model.seen)
            if before:
                t.keys(before, literal=True)
            time.sleep(0.4)
            paste(pasted)(t)
            time.sleep(4 if "images" in case else 1)
            t.keys("Enter")
            time.sleep(3)
            got = model.seen[n:]
            p4.row(f"paste: {case}", typed=before, pasted=pasted.replace(str(t.dir), "DIR"), sent=[x.replace(str(t.dir), "DIR") for x in got])
    except Exception as e:
        p4.row("paste", error=f"UNKNOWN: {type(e).__name__}: {e}"[:600])
    finally:
        kill(t)


def main():
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    model = Model()
    exactly = lambda x: x["sent"] == ["PROMPT-ONE"]
    never_joined = lambda x: all("AND-MORE" not in s for s in x["sent"])
    nothing = lambda x: not x["sent"]
    long = "".join(f"pasted line {n:03d} of a text that nobody wants to send yet\n" for n in range(200))
    huge = "".join(f"pasted line {n:04d} of a text that nobody wants to send yet\n" for n in range(5000))
    two = "pasted one\npasted two\n"
    few = (0.03, 0.1, 0.2, 0.3, 0.45, 0.6, 0.8, 1.0, 1.7, 3.0)
    group = os.environ.get("LT_CASES") or "all"
    if group in ("all", "typed"):
        paths(model)
        starts("a prompt and Enter during a start", model, typed, wanted=exactly)
        starts("a prompt and Enter during a start, busy machine", model, typed, wanted=exactly, busy=8, offsets=few)
        starts("a prompt and Enter, then more text", model, edited, wanted=never_joined)
        starts("a prompt and Enter, --continue with a long session", model, typed, args=("--continue",), stored=True, wanted=exactly, seconds=9)
        starts("a prompt and Enter, then more text, --continue with a long session", model, edited, args=("--continue",), stored=True, wanted=never_joined, seconds=9)
    if group in ("all", "asked"):
        starts("a prompt and Enter, the very first start with its setup", model, typed, config={"setupVersion": 0, "startup": {"setupWizard": True}}, wanted=nothing, question="(?i)exit setup")
        ask = {"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}, "worktree": {"onStart": "ask"}}
        starts("a prompt and Enter, a start that asks about a worktree", model, typed, config=ask, repository=True, wanted=nothing, question="Create a worktree for this session")
        starts("only Enter, --resume with its list of sessions", model, lambda t: t.keys("Enter"), args=("--resume",), stored=True)
        with_draft(model)
    if group in ("all", "asked2"):
        ask = {"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}, "worktree": {"onStart": "ask"}}
        starts("a prompt and Enter, a start that would ask about a worktree, outside a repository", model, typed, config=ask)
        starts("a prompt and Enter, a start that asks about a worktree, answered with yes", model, typed, config=ask, repository=True, wanted=nothing, question="Create a worktree for this session", close="Enter")

        def inherited(t):
            (t.home / ".claude").mkdir(parents=True)
            (t.home / ".claude" / "CLAUDE.md").write_text("Be kind.\n")
        starts("a prompt and Enter, a start that offers the inherited config", model, typed, repository=inherited, wanted=nothing, question="You were inheriting",
               config={"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False}, "enabledProviders": ["claude"]})
    if group in ("all", "pasted"):
        starts("a paste of two lines that ends with a line feed", model, paste(two), wanted=nothing, whole=two)
        starts("a paste of two lines that ends with a line feed, busy machine", model, paste(two), wanted=nothing, whole=two, busy=8, offsets=few)
        starts("a paste of one line that ends with a line feed", model, paste("pasted alone\n"), whole="pasted alone\n")
        starts("a paste of two lines without a line feed at the end", model, paste("pasted one\npasted two"), wanted=nothing, whole="pasted one\npasted two")
        starts("a paste of 200 lines", model, paste(long), wanted=nothing, whole=long)
        starts("a paste of 200 lines, busy machine", model, paste(long), wanted=nothing, whole=long, busy=8, offsets=few)
    if group in ("all", "edges"):
        unsent = lambda x: all("pasted" not in s and "alpha" not in s for s in x["sent"])
        starts("a paste with blank lines at both edges, then Enter", model, then(paste("\nalpha\n"), 0.02, enter), wanted=nothing)
        starts("a paste of one line with its line feed, then Enter", model, then(paste("alpha\n"), 0.02, enter))
        five = "".join(f"pasted {n}\n" for n in range(5))
        for gap in (0.02, 0.2, 0.5):
            starts(f"a typed line and Enter, {gap} s later a paste of 5 lines", model, then(typed, gap, paste(five)), wanted=unsent, whole=five)
        starts("a typed line and Enter, 0.05 s later a paste of 200 lines", model, then(typed, 0.05, paste(long)), wanted=unsent, whole=long)
    if group in ("all", "sizes"):
        for size in (500, 1000, 2000, 5000):
            starts(f"a paste of {size} lines", model, paste(huge[:size * 57]), wanted=nothing, whole=huge[:size * 57], seconds=12, offsets=(0.03, 0.1, 0.2, 0.3))
    cut = lambda n: huge[:n * 57]
    if group in ("all", "early"):
        for size in (200, 500, 1000, 2000, 5000):
            starts(f"early: {size} lines", model, paste(cut(size)), wanted=nothing, whole=cut(size), seconds=6, offsets=(0.03, 0.08, 0.13, 0.18, 0.23, 0.28, 0.33))
    if group in ("all", "held"):
        held(model)
    if group in ("all", "blanks"):
        blanks(model)
    if group in ("all", "switch"):
        fine = [round(0.1 + 0.02 * k, 2) for k in range(20)]
        starts("switch: 5 lines, every 20 ms", model, paste(cut(5)), wanted=nothing, whole=cut(5), offsets=fine)
        starts("switch: 300 lines, every 20 ms", model, paste(cut(300)), wanted=nothing, whole=cut(300), offsets=fine)
    if group in ("all", "behind"):
        letters = lambda t: t.keys(" TYPED-BEHIND", literal=True)
        for size in (3, 60, 300):
            for gap in (0.0, 0.05, 0.3):
                starts(f"behind: {size} lines, {gap} s later typed letters", model, then(paste(cut(size)), gap, letters), wanted=nothing, whole=cut(size), offsets=(0.03, 0.1, 0.2, 0.3, 0.6))
    if group in ("all", "keys"):
        for key in ("C-c", "Escape", "Left"):
            for size in (3, 60, 300):
                def act(t, key=key, size=size):
                    paste(cut(size))(t)
                    time.sleep(0.03)
                    t.keys(key)
                    time.sleep(8)
                    # Usable again? A menu that is open is closed first.
                    if "Insert as editable text" in t.screen() or "Paste inline" in t.screen():
                        t.keys("Escape")
                        time.sleep(1)
                    t.keys("STILL-USABLE", literal=True)
                    time.sleep(0.5)
                starts(f"keys: {size} lines, then {key}", model, act, wanted=nothing, whole=cut(size), seconds=2, offsets=(0.03, 0.1, 0.2, 0.3))
    if group in ("all", "noend"):
        cr = lambda x: x.replace("\n", "\r").encode()
        some = cut(5)
        for answers in (True, False):
            for wait in (0.1, 0.3, 0.6, 1.5):
                direct(f"no end mark at all, {wait} s later NOW", model, [cr(some), wait, b"NOW"], nothing, whole=some, answers=answers, offsets=(0.03, 0.2))
            for wait in (1.0, 3.0, 8.0):
                direct(f"start mark without its end, {wait} s later NOW", model, [b"\x1b[200~" + cr(some), wait, b"NOW"], nothing, whole=some, answers=answers, offsets=(0.03, 0.2, 2.0))
            direct("half of it unmarked, the other half marked", model, [cr(cut(3)), 0.02, b"\x1b[200~" + cr(cut(5)[3 * 57:]) + b"\x1b[201~"], nothing, whole=some, answers=answers, offsets=(0.03, 0.1, 0.2, 0.3))
    if group in ("all", "direct"):
        cr = lambda x: x.replace("\n", "\r").encode()
        for answers in (True, False):
            direct("a prompt and Enter", model, [b"PROMPT-ONE\r"], exactly, answers=answers)
            direct("two lines at once", model, [cr(two)], nothing, whole=two, answers=answers)
            direct("two lines, 5 ms between them", model, [b"pasted one\r", 0.005, b"pasted two\r"], nothing, whole=two, answers=answers)
            direct("200 lines", model, [cr(long)], nothing, whole=long, answers=answers)
            direct("5,000 lines", model, [cr(huge)], nothing, whole=huge, answers=answers, offsets=(0.03, 0.1, 0.2, 0.45))
    if group in ("all", "huge"):
        starts("a paste of 5,000 lines", model, paste(huge), wanted=nothing, whole=huge, seconds=12, offsets=few)
    (RES / f"probe10-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


main()
