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
        # All user messages of the last request, and how long an answer takes.
        self.last, self.delay = [], 0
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
                    outer.last = own
                    until = time.time() + outer.delay
                    while time.time() < until and outer.delay:
                        time.sleep(0.05)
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
    bare = lambda x: re.sub(r"\s+", "", re.sub(r"</?ATT[^>]*>|</?attachment[^>]*>", "", x))
    text = bare(got)
    return {"lines": len(lines), "lines in no message": len(gone), "lines only cut in two": sum(bare(lines[k]) in text for k in gone), "attachments": len(re.findall(r"<(?:ATT|attachment)\b", got)), "gaps": len(runs), "first gaps": runs[:8], "whole, once, in order": whole,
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
                if len(out) < 400000:
                    note(".out", data)
                n = out.count(b"\x1b[c")
                while answers and asked[0] < n:
                    asked[0] += 1
                    if writing.is_set():
                        queued.append(b"\x1b[?62;22c")
                    else:
                        note(".in", b"\x1b[?62;22c")
                        os.write(master, b"\x1b[?62;22c")

        writing, queued = threading.Event(), []

        def note(end, data):
            with open(str(t.count) + end, "a") as f:
                f.write(f"{time.time():.4f} {data.hex()}\n")

        def write(data):
            writing.set()
            while data:
                k = os.write(master, data[:4096])
                note(".in", data[:k])
                data = data[k:]
            writing.clear()
            while queued:
                note(".in", queued[0])
                os.write(master, queued.pop(0))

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
            zero = time.time()
            after(zero, offset)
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
                   "rested": rested, "questions answered": asked[0], "alive": p.poll() is None, "begins to read": begins_to_read(t, zero), "input": answers_inside(t, zero)}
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


MENU = r"Insert as editable text|Paste inline"
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def alive(t):
    """Whether omp's own process still runs in this terminal."""
    for line in subprocess.run(["ps", "-eo", "pid=,comm=,args="], capture_output=True, text=True).stdout.splitlines():
        pid, *more = line.split(None, 2)
        if len(more) == 2 and str(OMP[-1]) in more[1] and not more[0].startswith(("bash", "sh", "tmux", "python3", "env")):
            try:
                if str(t.home) in Path(f"/proc/{pid}/environ").read_text(errors="replace"):
                    return True
            except OSError:
                pass
    return False


def keyed(model, huge, gap, sizes=(0, 2, 100, 300, 5000), keys=("C-c", "C-d", "Escape", "Enter"), offsets=(0.03, 0.1, 0.3)):
    """A key `gap` seconds behind an early paste: does omp live on, is the text kept, whole, and without a control character?"""
    for key in keys:
        for size in sizes:
            if not size and key != "C-d":
                continue
            text, tries = huge[:size * 57], []
            for offset in offsets if size else (*offsets, 1.0, 3.0):
                t = None
                try:
                    t = term(re.sub(r"\W+", "-", f"keyed-{key}-{size}-{gap}-{offset}"), model)
                    n = len(model.seen)
                    after(launch(t), offset)
                    lived = []
                    if size:
                        paste(text)(t)
                        time.sleep(gap)
                    t.keys(key)
                    rest(t, model, 5, 90, 2.5)
                    alone, m, up = model.seen[n:], len(model.seen), alive(t)
                    row = {"offset": offset, "alive": up, "menu": bool(re.search(MENU, t.screen())), "sent by itself": [x[:80] for x in alone[:3]], "messages sent by themselves": len(alone), "screen": shown(t, 5)}
                    if up:
                        for _ in range(3):
                            t.keys("Enter")
                            rest(t, model, 1.5, 90, 2)
                            if len(model.seen) > m:
                                break
                        got = "\n".join(alone + model.seen[m:])
                        row.update(gaps(text.splitlines(), got, f"{VARIANT}-{t.dir.name}"), **{"control characters": [hex(ord(c)) for c in CONTROL.findall(got)][:4], "with Enter": [x[:60] + " ... " + x[-60:] for x in model.seen[m:][:2]]})
                        k = len(model.seen)
                        t.keys("STILL-USABLE", literal=True)
                        time.sleep(0.4)
                        t.keys("Enter")
                        rest(t, model, 1.5, 60, 2)
                        row["usable after it"] = any("STILL-USABLE" in x for x in model.seen[k:])
                    row["result"] = ("quit" if not up else "sent by itself" if alone else "cleared" if not row["with Enter"] else
                                     "control character in it" if row["control characters"] else "kept whole" if row["whole, once, in order"] else "DAMAGED")
                    tries.append(row)
                except Exception as e:
                    tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:500], "result": "error"})
                finally:
                    if t:
                        kill(t)
            p4.row(f"{key}, {gap} s behind {size} lines" if size else f"{key} on an empty draft", tries=len(tries), results=[(x["offset"], x["result"], x.get("usable after it")) for x in tries], each=tries)


def outer(text, size, gap):
    """The paste as a person's terminal sends it to tmux over a slow line: marked, in pieces of `size` bytes, `gap` s apart."""
    def act(t):
        data = b"\x1b[200~" + text.replace("\n", "\r").encode() + b"\x1b[201~"
        for k in range(0, len(data), size):
            piece = data[k:k + size]
            while piece:
                piece = piece[os.write(t.client, piece):]
            time.sleep(gap)
    return act


def attached(t):
    """A tmux client on a terminal of its own."""
    t.client, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    subprocess.Popen(["setsid", "-c", "tmux", "-S", t.sock, "attach"], stdin=slave, stdout=slave, stderr=slave, env={**t.env, "PATH": "/usr/bin:/bin"})
    os.close(slave)

    def drain(fd=t.client):
        try:
            while os.read(fd, 65536):
                pass
        except OSError:
            pass
    threading.Thread(target=drain, daemon=True).start()
    time.sleep(1.5)
    if not t.tmux("list-clients").stdout.strip():
        raise RuntimeError("UNKNOWN: no tmux client is attached")


SEQUENCE = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[P_^X][^\x1b]*\x1b\\|O.|.)", re.S)
KINDS = ((rb"\x1b\[\?[\d;]*c", "device attributes"), (rb"\x1b\[>[\d;]*c", "secondary device attributes"), (rb"\x1bP>\|", "version"), (rb"\x1b\]1[01];", "colour"), (rb"\x1b\]4;", "palette colour"),
         (rb"\x1b\[\d+;\d+R", "cursor position"), (rb"\x1b\[\?[\d;]*\$y", "mode report"), (rb"\x1b\[\?\d*u", "keyboard protocol"), (rb"\x1b\[200~", "paste start"), (rb"\x1b\[201~", "paste end"))


def answers_inside(t, began):
    """What stood in omp's input between the first and the last line of the paste besides its text, with the raw bytes around it."""
    data, times = b"", []
    try:
        for x in (Path(str(t.count) + ".in")).read_text().splitlines():
            at, piece = x.split()
            times.append((len(data), float(at)))
            data += bytes.fromhex(piece)
    except OSError as e:
        return {"UNKNOWN": str(e)}
    a, b = data.find(b"pasted line"), data.rfind(b"pasted line")
    if a < 0:
        return {"UNKNOWN": "no line of the paste in the input"}
    when = lambda pos: round(next(at for start, at in reversed(times) if start <= pos) - began, 3)
    found = []
    for m in SEQUENCE.finditer(data, a, b):
        kind = next((name for rx, name in KINDS if re.match(rx, m.group())), "other")
        found.append({"answer": kind, "raw": repr(m.group()), "lines before it": data.count(b"\r", a, m.start()), "s after the launch": when(m.start()), "bytes around": repr(data[max(0, m.start() - 48):m.end() + 48])})
    return {"first line at": when(a), "last line at": when(b), "bytes": len(data), "inside": found[:12], "how many inside": len(found)}


def begins_to_read(t, began):
    """Seconds after `began` at which the program first switches marked pastes on, or asks for the device attributes."""
    data, times = b"", []
    try:
        for x in (Path(str(t.count) + ".out")).read_text().splitlines():
            at, piece = x.split()
            if float(at) >= began:
                times.append((len(data), float(at)))
                data += bytes.fromhex(piece)
    except OSError:
        return None
    found = [data.find(x) for x in (b"\x1b[?2004h", b"\x1b[c") if x in data]
    return round(next(at for start, at in reversed(times) if start <= min(found)) - began, 3) if found else None


def crossing(model, huge):
    """A paste that begins before the program starts to read its input and ends after it. The moment is measured first, without a
    paste; a try counts only if its own moment lies inside its own paste."""
    cr = lambda x: x.replace("\n", "\r").encode()

    def tmux_try(name, text, size, gap, offset):
        t = term(re.sub(r"\W+", "-", name), model)
        try:
            attached(t)
            k = len(model.seen)
            model.all.clear()
            began = launch(t)
            after(began, offset)
            if not text:
                t.wait("the first question of omp", lambda: begins_to_read(t, began), 30)
                return begins_to_read(t, began)
            outer(text, size, gap)(t)
            row = {"offset": offset, **settle(t, model, k, 6, text)}
            row.update({"input": answers_inside(t, began), "begins to read": begins_to_read(t, began)})
            (RES / f"input-{VARIANT}-{t.dir.name}.txt").write_text(Path(str(t.count) + ".in").read_text())
            return row
        finally:
            kill(t)

    def plain_try(name, text, size, gap, offset):
        data = cr(text) if text else b""
        direct(name, model, [y for k in range(0, len(data), size) for y in (data[k:k + size], gap)] if text else [0.1], lambda x: True, whole=text or None, offsets=(offset,))
        x = p4.rows.pop()["each"][0]
        return x if text else x.get("begins to read")
    for where, one in (("tmux client", tmux_try), ("plain terminal", plain_try)):
        dry = []
        for k in range(3):
            try:
                dry.append(one(f"cross-{where}-dry-{k}", "", 1, 0.0, 0.0))
            except Exception as e:
                print("dry", where, e, flush=True)
        dry = sorted(x for x in dry if x)
        if not dry:
            p4.row(f"{where}: UNKNOWN, the moment was not found")
            continue
        middle = dry[len(dry) // 2]
        for size, gap in ((1400, 0.01), (1024, 0.02), (4096, 0.02)):
            for n in (300, 5000):
                tries = []
                for lead in (0.03, 0.06, 0.1, 0.2) if n == 300 else (0.05, 0.3, 0.6):
                    try:
                        tries.append(one(f"cross-{where}-{size}-{gap}-{n}-{lead}", huge[:n * 57], size, gap, round(max(0.0, middle - lead), 3)))
                    except Exception as e:
                        tries.append({"error": f"{type(e).__name__}: {e}"[:500]})
                for x in tries:
                    i = x.get("input") or {}
                    x["crossed"] = bool(x.get("begins to read") and i.get("first line at") is not None and i["first line at"] < x["begins to read"] < i["last line at"])
                good = [x for x in tries if x["crossed"]]
                p4.row(f"{where}: {n} lines in pieces of {size} bytes, {gap} s apart", moments_without_paste=dry, tries=len(tries), crossed=len(good),
                       sent=[x["messages sent by themselves"] for x in good], lost=[x["lines in no message"] for x in good], whole=[x["whole, once, in order"] for x in good],
                       answers_inside=[[a["answer"] for a in x["input"].get("inside", [])] for x in good], each=tries)
                (RES / f"probe10-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


def slowly(model, huge, speeds, sizes=(20, 100, 300, 1000, 2000, 5000), offsets=(0.03, 0.1, 0.2)):
    """A long paste that is still coming when the terminal's answer reaches omp: from a person's terminal through a tmux client."""
    for size, gap in speeds:
        for n in sizes:
            text, tries = huge[:n * 57], []
            for offset in offsets:
                t = None
                try:
                    t = term(re.sub(r"\W+", "-", f"slowly-{size}-{gap}-{n}-{offset}"), model)
                    attached(t)
                    k = len(model.seen)
                    model.all.clear()
                    began = launch(t)
                    after(began, offset)
                    outer(text, size, gap)(t)
                    row = {"offset": offset, **settle(t, model, k, 6, text)}
                    row["input"] = answers_inside(t, began)
                    if row["lines in no message"] or row["messages sent by themselves"]:
                        (RES / f"input-{VARIANT}-{t.dir.name}.txt").write_text(Path(str(t.count) + ".in").read_text())
                    tries.append(row)
                except Exception as e:
                    tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:500]})
                finally:
                    if t:
                        kill(t)
            good = [x for x in tries if "error" not in x]
            p4.row(f"tmux client: {n} lines in pieces of {size} bytes, {gap} s apart", tries=len(tries), read=len(good), sent_by_itself=[(x["offset"], x["messages sent by themselves"]) for x in good if x["messages sent by themselves"]],
                   lost=[(x["offset"], x["lines in no message"]) for x in good if x["lines in no message"]], not_whole=[x["offset"] for x in good if not x["whole, once, in order"]],
                   only_cut=[(x["offset"], x["lines only cut in two"]) for x in good if x["lines only cut in two"]], attachments=[x["attachments"] for x in good],
                   answers_inside=[x["input"].get("how many inside", x["input"]) for x in good], each=tries)
            (RES / f"probe10-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


def entered(model, huge):
    """One Enter that a person presses behind a paste which comes slowly: the text is sent once, and not twice."""
    for n in (20, 100, 300, 1000):
        text, tries = huge[:n * 57], []
        for gap in (0.3, 1.0):
            for offset in (0.1, 0.2):
                t = None
                try:
                    t = term(f"entered-{n}-{gap}-{offset}".replace(".", "-"), model)
                    attached(t)
                    k = len(model.seen)
                    after(launch(t), offset)
                    outer(text, 1400, 0.01)(t)
                    time.sleep(gap)
                    os.write(t.client, b"\r")
                    rest(t, model, 6)
                    first, screen, more = model.seen[k:], shown(t), 0
                    while len(model.seen) == k and more < 3:
                        more += 1
                        os.write(t.client, b"\r")
                        rest(t, model, 2, 90, 2)
                    sent = len(model.seen) - k
                    os.write(t.client, b"\r")
                    rest(t, model, 2, 90, 2)
                    tries.append({"offset": offset, "gap": gap, "sent by that Enter": len(first), "more Enters until it was sent": more, "messages": sent, "messages after one more Enter": len(model.seen) - k,
                                  **gaps(text.splitlines(), "\n".join(model.seen[k:]), f"{VARIANT}-{t.dir.name}"), "screen": screen})
                except Exception as e:
                    tries.append({"offset": offset, "gap": gap, "error": f"{type(e).__name__}: {e}"[:500]})
                finally:
                    if t:
                        kill(t)
        good = [x for x in tries if "error" not in x]
        p4.row(f"Enter behind a slow paste of {n} lines", tries=len(tries), read=len(good), results=[(x["offset"], x["gap"], x["sent by that Enter"], x["more Enters until it was sent"], x["messages"], x["messages after one more Enter"], x["whole, once, in order"]) for x in good], each=tries)


WORDS = ("say hello one", "say hello two", "say hello three")


def omp_pids(t):
    found = []
    for pid in subprocess.run(["pgrep", "-f", "no-title"], capture_output=True, text=True).stdout.split():
        try:
            if str(t.home) in Path(f"/proc/{pid}/environ").read_text(errors="replace") and Path(f"/proc/{pid}/comm").read_text().strip() not in ("bash", "python3") and "tmux" not in Path(f"/proc/{pid}/comm").read_text():
                found.append(int(pid))
        except OSError:
            pass
    return found


def program(model, case, first_at, then_, form="one call", offsets=(0.0, 0.03, 0.06, 0.1, 0.15, 0.2, 0.3, 0.5, 0.8, 1.2), busy=0, before=None):
    """A program drives omp: each message is `tmux send-keys '<text>' Enter`. Which of them reach the model without a further key, and how often each."""
    def say(t, text):
        if form == "one call":
            t.tmux("send-keys", text, "Enter")
        else:
            t.tmux("send-keys", "-l", text)
            t.tmux("send-keys", "Enter")

    def sent(word):
        return sum(x.count(word) for x in model.last)

    def arrives(word, limit):
        end = time.time() + limit
        while time.time() < end and not sent(word):
            time.sleep(0.02)
        return bool(sent(word))
    tries = []
    load = [subprocess.Popen(["python3", "-c", "while True: pass"]) for _ in range(busy)]
    for k, offset in enumerate(offsets):
        t = None
        model.delay, model.last = 0, []
        try:
            t = term(re.sub(r"\W+", "-", f"program-{case}-{k}"), model)
            n = len(model.seen)
            began = launch(t)
            began = time.time() if not isinstance(began, float) else began
            after(began, first_at + offset)
            times = {}
            now = lambda: round(time.time() - began, 3)

            def note(word, text=None):
                times[word] = now()
                say(t, text or word)
            if before:
                before(t)
            then_(t, model, note, arrives)
            model.delay = 0
            rested = rest(t, model, 4)
            count = {w: sent(w) for w in times}
            screen = shown(t)
            m = len(model.seen)
            t.keys("Enter")
            rest(t, model, 1.5, 60, 2)
            row = {"offset": offset, "typed at": times, "sent": count, "all sent once": all(x == 1 for x in count.values()), "messages": [x[-60:] for x in model.seen[n:m]][:6], "sent only with one more Enter": [w for w in times if not count[w] and sent(w)],
                   "sent in the end": {w: sent(w) for w in times}, "rested": rested, "screen": screen}
            if not row["all sent once"]:
                (RES / f"input-{VARIANT}-{t.dir.name}.txt").write_text(f"launch {began:.4f}\n" + Path(str(t.count) + ".in").read_text())
            tries.append(row)
        except Exception as e:
            tries.append({"offset": offset, "error": f"{type(e).__name__}: {e}"[:500]})
        finally:
            model.delay = 0
            if t:
                kill(t)
    for p in load:
        p.kill()
        p.wait()
    good = [x for x in tries if "error" not in x]
    p4.row(f"program, {form}: {case}", tries=len(tries), read=len(good), all_sent_once=sum(x["all sent once"] for x in good),
           not_sent=[(x["offset"], [w[10:] for w, c in x["sent"].items() if not c]) for x in good if 0 in x["sent"].values()], twice=[(x["offset"], x["sent"]) for x in good if max(x["sent"].values()) > 1], each=tries)
    (RES / f"probe10-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


def three(pause):
    """The first message, and behind each answer the next one."""
    def act(t, model, note, arrives):
        for k, w in enumerate(WORDS):
            if k:
                time.sleep(pause)
            note(w)
            arrives(w, 8)
    return act


def while_busy(pause, stopped):
    """The first message starts a turn of some seconds; two more come in it. `stopped`: omp reads nothing meanwhile, as on a
    machine under load, so that both stand in one read."""
    def act(t, model, note, arrives):
        model.delay = 6
        note(WORDS[0])
        arrives(WORDS[0], 8)
        time.sleep(pause)
        pids = omp_pids(t) if stopped else []
        if stopped and not pids:
            raise RuntimeError("UNKNOWN: omp not found")
        for pid in pids:
            os.kill(pid, signal.SIGSTOP)
        note(WORDS[1])
        note(WORDS[2])
        if stopped:
            time.sleep(0.3)
            for pid in pids:
                os.kill(pid, signal.SIGCONT)
        time.sleep(1.5)
    return act


def by_hand(t, model, note, arrives):
    """A person: key by key."""
    for c in WORDS[0]:
        t.tmux("send-keys", "-l", c)
        time.sleep(0.06)
    time.sleep(0.3)
    t.tmux("send-keys", "Enter")


def window(model, huge):
    """The window that a large MARKED paste opens, with omp running normally: does a message that a program types
    behind it reach the model, and does text typed into the open window reach the composer?"""
    text = huge[:100 * 57]
    for case in ("a message that a program types, 3 s behind the paste", "abc typed into the open window, without Enter"):
        tries = []
        for k in range(5):
            t = None
            try:
                t = term(re.sub(r"\W+", "-", f"window-{case}-{k}"), model)
                launch(t)
                time.sleep(5)
                n = len(model.seen)
                paste(text)(t)
                rest(t, model, 2, 60, 1.5)
                open_now = "to paste inline" in t.screen()
                screen = shown(t, 6)
                time.sleep(3)
                if case.startswith("a message"):
                    word = "say hello one"
                    t.tmux("send-keys", word, "Enter")
                else:
                    word = "abc"
                    t.tmux("send-keys", "-l", word)
                rest(t, model, 5, 90, 2)
                sent = sum(word in x for x in model.seen[n:])
                after_typing = shown(t, 6)
                in_editor = word in t.screen()
                m = len(model.seen)
                for _ in range(3):
                    t.keys("Enter")
                    rest(t, model, 1.5, 60, 1.5)
                    if len(model.seen) > m:
                        break
                more = model.seen[m:]
                got = "\n".join(model.seen[n:])
                tries.append({"try": k, "window opened": open_now, "sent by itself": sent, "word in the editor after typing": in_editor,
                              "word in a message in the end": sum(word in x for x in model.seen[n:]), "Enters it took": len(more) and _ + 1,
                              **gaps(text.splitlines(), got, f"{VARIANT}-{t.dir.name}"), "screen when the paste came": screen, "screen after typing": after_typing})
            except Exception as e:
                tries.append({"try": k, "error": f"{type(e).__name__}: {e}"[:500]})
            finally:
                if t:
                    kill(t)
        good = [x for x in tries if "error" not in x]
        p4.row(f"the window of a marked paste of 100 lines: {case}", tries=len(tries), read=len(good),
               windows_open=sum(x["window opened"] for x in good), sent_by_itself=[x["sent by itself"] for x in good],
               in_the_editor=[x["word in the editor after typing"] for x in good], in_a_message_in_the_end=[x["word in a message in the end"] for x in good],
               paste_whole=[x["whole, once, in order"] for x in good], lines_lost=[x["lines in no message"] for x in good], each=tries)
        (RES / f"probe10-{VARIANT}.json").write_text(json.dumps(p4.rows, indent=1))


def pieces(model, huge):
    """The same on a plain terminal."""
    cr = lambda x: x.replace("\n", "\r").encode()
    for size, gap in ((667, 0.015), (1400, 0.002)):
        for n in (20, 300, 2000):
            data = cr(huge[:n * 57])
            parts = [y for k in range(0, len(data), size) for y in (data[k:k + size], gap)]
            direct(f"slow: {n} lines in pieces of {size} bytes, {gap} s apart", model, parts, lambda x: not x["sent"], whole=huge[:n * 57], offsets=(0.03, 0.1, 0.2))


def held(model, gaps_=None):
    """The first line stands in the tty before omp reads keys, the rest comes a moment later: that is where the blank second line
    was lost. The moment at which omp takes over the tty is not known, so the gap between the two is varied."""
    for name, first, rest in (("a blank second line", "b-one\n", "\nb-two\nb-three\n"), ("two blank lines behind the first", "b-one\n", "\n\nb-two\nb-three\n"), ("no blank line", "b-one\n", "b-two\nb-three\n")):
        cr = lambda x: x.replace("\n", "\r").encode()
        tries = []
        for gap in gaps_ or [round(0.02 + 0.03 * k, 2) for k in range(18)]:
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
    if group in ("all", "near"):
        keyed(model, huge, 0.03)
    if group in ("all", "far"):
        keyed(model, huge, 1.0, sizes=(2, 100, 300, 5000))
    if group in ("all", "slow"):
        slowly(model, huge, ((1400, 0.01), (1400, 0.002)))
    if group in ("all", "fast"):
        slowly(model, huge, ((4096, 0.001), (1 << 20, 0.0)))
    if group in ("all", "pieces"):
        pieces(model, huge)
    if group in ("all", "window"):
        window(model, huge)
    if group in ("all", "program"):
        for form in ("one call", "two calls"):
            program(model, f"three messages, the next one 0.2 s behind the answer, {form}", 0, three(0.2), form)
            program(model, f"three messages, the next one 3 s behind the answer, {form}", 0, three(3.0), form)
    if group in ("all", "busy"):
        program(model, "two messages at once in a running turn, machine under load", 0, while_busy(0.0, False), busy=8)
        program(model, "two messages at once in a running turn, read together", 0, while_busy(0.0, True))
        program(model, "two messages at once 3 s into a running turn, read together", 0, while_busy(3.0, True))
        program(model, "two messages at once in a running turn, first message 5 s after the launch, read together", 5, while_busy(0.0, True))
    if group in ("all", "later"):
        program(model, "three messages, the first one 5 s after the launch", 5, three(0.2))
        program(model, "three messages 3 s behind an early paste of 100 lines", 0, lambda t, m, note, arrives: (time.sleep(3), three(0.2)(t, m, note, arrives)), before=paste(huge[:5700]))
        program(model, "three messages 3 s behind an early paste of 5 lines", 0, lambda t, m, note, arrives: (time.sleep(3), three(0.2)(t, m, note, arrives)), before=paste(huge[:285]))
        starts("typed by hand 4 s after the launch", model, lambda t: by_hand(t, model, None, None), offsets=(4.0, 4.3, 4.6, 5.0, 6.0), wanted=lambda x: x["sent"] == [WORDS[0]])
        starts("typed by hand from the launch on", model, lambda t: by_hand(t, model, None, None), offsets=(0.03, 0.1, 0.3, 0.6, 1.0), wanted=lambda x: x["sent"] == [WORDS[0]])
        starts("a marked paste of 300 lines 4 s after the launch", model, paste(huge[:300 * 57]), offsets=(4.0, 4.3, 4.6, 5.0, 6.0), wanted=nothing, whole=huge[:300 * 57])
    if group in ("all", "entered"):
        starts("a prompt and Enter during a start", model, typed, wanted=exactly, offsets=(0.0, 0.03, 0.1, 0.2, 0.3))
        entered(model, huge)
    if group in ("all", "crossing"):
        crossing(model, huge)
    if group in ("all", "twice"):
        again = lambda gap: then(typed, gap, enter)
        starts("a prompt and Enter twice at once", model, again(0.0), wanted=exactly)
        starts("a prompt and Enter twice, 0.15 s apart", model, again(0.15), wanted=exactly)
        starts("a prompt, Enter twice, then more text", model, then(typed, 0.05, enter, 0.05, lambda t: t.keys("AND-MORE", literal=True)))
        starts("a prompt and Enter, then more text", model, edited)
        starts("a slash command and Enter", model, then(lambda t: t.keys("/hotkeys", literal=True), enter), offsets=(0.03, 0.1, 0.2, 0.45, 1.0, 3.0))
    if group in ("all", "short"):
        for size in (5, 200, 500, 1000, 2000, 5000):
            starts(f"early: {size} lines", model, paste(huge[:size * 57]), wanted=nothing, whole=huge[:size * 57], offsets=(0.1,))
        for size in (5, 300):
            starts(f"switch: {size} lines", model, paste(huge[:size * 57]), wanted=nothing, whole=huge[:size * 57], offsets=(0.14, 0.22, 0.3))
            starts(f"behind: {size} lines, then letters", model, then(paste(huge[:size * 57]), 0.05, lambda t: t.keys(" TYPED-BEHIND", literal=True)), wanted=nothing, whole=huge[:size * 57], offsets=(0.03, 0.2))
        held(model, (0.26, 0.32, 0.38))
        cr = lambda x: x.replace("\n", "\r").encode()
        for answers in (True, False):
            direct("5,000 lines", model, [cr(huge)], nothing, whole=huge, answers=answers, offsets=(0.03, 0.2))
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
