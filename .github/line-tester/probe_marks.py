#!/usr/bin/env python3
"""The running program for 84e6630aa6e0 (fork marks): the fork number, the turns ahead and the wait of a user message.

All builds run in one job on one machine, in turn. Between the base and the commit only session-manager.ts differs, so
a build is set by writing that one file; omp runs from the source. Builds: `base`, `repair`, and two controls, which
are the repair with one part taken out: `note` (no user turn is noted) and `climb` (the note stops at the entry's line).
A comparison counts only when the base read positions and a control read others; else it is UNKNOWN.

LT_CASES: `positions` (omp in RPC mode, short sessions, every step on all four builds), `times` (330,000 entries, base
and repair, three rounds in turn), `terminal` (the status line itself, in tmux).

The session files are made here from lines that the omp under test wrote itself, so that the model and the header fit.
Each omp gets its own HOME and its own copy, because omp appends to the file. A step names entries by their place
(`e12`: entry 12 of the file, `s7.0`: the first entry that step 7 appended), because appended IDs differ per run.
"""
import importlib.util
import json
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("probe10", HERE / "probe10.py")
p10 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p10)
p4, RES, OMP, VARIANT = p10.p4, p10.RES, p10.OMP, p10.VARIANT
TREE = Path(os.environ["SC_TREE"])
FILE = "packages/coding-agent/src/session/session-manager.ts"
REPAIR, BASE = "a6bebbd0e72a0491235abda51dbcacc0f3d1039b", "bbdaacd58cdbd310b17137ad3f20cbcf48556da0"
FIRST = "84e6630aa6e00992f54e90bf46eccfd854778338"
# `note` notes no user turn at all, `climb` stops the note at the line of the new entry (both by the author, at this
# head), `beside` notes it but does not take the new fork that a user message beside the active branch can make: that is
# the code the second commit changed. Each text stands once in the file.
CONTROLS = {"note": ("\t\t\tconst parted = this.#noteUserTurn(place, extended ? undefined : memo);\n",
                     "\t\t\tconst parted: number | undefined = undefined;\n"),
            "climb": ("\t\t\tcursor = this.#placeOf(line.first.parentId);\n", "\t\t\treturn parted;\n"),
            "beside": ("\t\t\tif (parted !== undefined && memo?.fork !== undefined && parted > memo.fork) {\n",
                       "\t\t\tif (parted !== undefined && memo?.fork !== undefined && parted > memo.fork && !place) {\n")}
EXT = TREE / "packages/coding-agent/lt-marks-ext.ts"
BIG, SMALL, MIXED = int(os.environ.get("LT_N", "330000")), 3000, 4000
CONFIG = {"setupVersion": 3, "startup": {"quiet": True, "setupWizard": False},
          "statusLine": {"preset": "custom", "leftSegments": ["tree"], "rightSegments": []}}
ROWS, COUNT, HEAD, KIND = [], [0], {}, {}


def keep(row=None, show=1500):
    if row is not None:
        ROWS.append(row)
        print("ROW", json.dumps(row)[:show], flush=True)
    (RES / f"probe-marks-{VARIANT}.json").write_text(json.dumps(ROWS, indent=1))


def build(name):
    text = subprocess.run(["git", "-C", str(TREE), "show", f"{ {'base': BASE, 'first': FIRST}.get(name, REPAIR)}:{FILE}"],
                          capture_output=True, text=True, check=True).stdout
    if name in CONTROLS:
        old, new = CONTROLS[name]
        if text.count(old) != 1:
            raise RuntimeError(f"UNKNOWN: the text of control {name} is in the file {text.count(old)} times")
        text = text.replace(old, new)
    (TREE / FILE).write_text(text)


class Seen(list):
    """The prompts that reached the fake model, with the time of each."""

    def __init__(self):
        super().__init__()
        self.at = []

    def append(self, text):
        self.at.append((time.time(), text))
        super().append(text)


def home(model):
    """A new HOME and working directory; the fake model there can think, so that a thinking level adds an entry."""
    COUNT[0] += 1
    t = p10.term(f"lt{COUNT[0]:03d}", model, config=CONFIG, start=False)
    t.name = f"lt{COUNT[0]:03d}"
    f = t.home / ".omp" / "agent" / "models.yml"
    m = json.loads(f.read_text())
    m["providers"]["fake"]["models"][0]["reasoning"] = True
    f.write_text(json.dumps(m))
    return t


class Rpc:
    def __init__(self, t, *args):
        self.t, self.frames, self.lock, self.id, self.asked = t, [], threading.Lock(), 0, 0
        self.log = (t.dir / "rpc.log").open("w")
        began = time.time()
        self.p = subprocess.Popen([*OMP, "--mode", "rpc", "--no-lsp", "--no-title", "-e", str(EXT), *args], cwd=t.work, env=t.env,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True, bufsize=1)
        threading.Thread(target=self.reader, daemon=True).start()
        at, _ = self.wait_for(lambda f: f.get("type") == "ready", 600, "the ready frame")
        self.opened = round((at - began) * 1000)

    def reader(self):
        for line in self.p.stdout:
            try:
                frame = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.frames.append((time.time(), frame))

    def wait_for(self, fits, seconds, what, since=0):
        end, at = time.time() + seconds, since
        while time.time() < end:
            dead = self.p.poll() is not None
            with self.lock:
                rows, at = self.frames[at:], len(self.frames)
            for row in rows:
                if fits(row[1]):
                    return row
            if dead and not rows:
                notes = [f for _, f in self.frames if f.get("type") == "notice"]
                raise RuntimeError(f"UNKNOWN: omp ended with {self.p.returncode} before {what}: {json.dumps(notes)[:400]} "
                                   f"{(self.t.dir / 'rpc.log').read_text(errors='replace')[-500:]}")
            time.sleep(0.001)
        raise RuntimeError(f"UNKNOWN: {what} did not come in {seconds} s")

    def send(self, type, seconds=300, settle=False, **more):
        self.id += 1
        mark = f"c{self.id}"
        with self.lock:
            since = len(self.frames)
        began = time.time()
        self.p.stdin.write(json.dumps({"id": mark, "type": type, **more}) + "\n")
        self.p.stdin.flush()
        at, frame = self.wait_for(lambda f: f.get("id") == mark and f.get("type") == "response", seconds, f"the answer to {type}", since)
        if settle:
            self.wait_for(lambda f: f.get("type") == "session_settled", seconds, "session_settled", since)
        return began, at, frame

    def ask(self, place=True):
        self.asked += 1
        out = self.t.dir / f"pos-{self.asked}.json"
        self.send("prompt", message=f"/lt-pos {out} {'place' if place else 'no'}")
        return answer(out)

    def beside(self, who, many=1):
        """User messages under `who` while the leaf stays: no RPC command does it, so the extension calls the method."""
        self.asked += 1
        out = self.t.dir / f"pos-{self.asked}.json"
        began, at, frame = self.send("prompt", message=f"/lt-branch {out} {who} {many}")
        got = answer(out)
        if got["leaf"] != got["left"]:
            raise RuntimeError(f"UNKNOWN: the leaf moved from {got['leaf']} to {got['left']}")
        return began, at, frame

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(timeout=60)
        except (OSError, subprocess.TimeoutExpired):
            self.p.kill()
            self.p.wait()
        self.log.close()


def answer(out, seconds=60):
    """The file that /lt-pos wrote; it is renamed into place, so it is whole when it is there."""
    end = time.time() + seconds
    while time.time() < end:
        if out.exists():
            got = json.loads(out.read_text())
            if got["read"] != "ok":
                raise RuntimeError(got["read"])
            return got
        time.sleep(0.005)
    raise RuntimeError("UNKNOWN: /lt-pos wrote nothing")


def template(model):
    """The header, a user message and a reply, as the omp under test writes them."""
    t = home(model)
    rpc = Rpc(t)
    try:
        rpc.send("prompt", settle=True, message="template message")
        file = Path(rpc.send("get_state")[2]["data"]["sessionFile"])
    finally:
        rpc.close()
    lines = [json.loads(x) for x in file.read_text().splitlines() if x.strip()]
    HEAD.update(lines=[x for x in lines if "parentId" not in x], file=str(file), name=t.name, work=str(t.work))
    said = lambda role: next(x for x in lines if x.get("type") == "message" and x["message"]["role"] == role)
    KIND.update(user=said("user"), reply=said("assistant"))
    KIND["record"] = {"type": "custom", "customType": "record", "data": {"value": 1}, "timestamp": KIND["user"]["timestamp"]}
    if not any(x.get("type") == "session" for x in HEAD["lines"]):
        raise RuntimeError(f"UNKNOWN: no header in the file omp wrote: {[x.get('type') for x in lines]}")
    keep({"template": [x.get("type") for x in lines], "file": file.name})


def ident(i):
    return format(0x10000000 + i, "x")


def shapes(kind, n):
    """[(kind, parent or None)]: entry i of the file is row i."""
    other = lambda i, every: "reply" if i % every == 5 else "record"
    every = 1000 if n > 10000 else 10
    if kind == "alone":  # one user message, then none
        return [("user", None)] + [(other(i, every), i - 1) for i in range(1, n)]
    if kind == "siblings":  # the same with a sibling beside each entry; it ends on a short branch from the root
        rows = [("user", None)]
        line = 0
        for i in range(1, n):
            rows.append((other(i, every), line))
            rows.append(("record", line))
            line = len(rows) - 2
        return rows + [("user", 0), ("reply", len(rows))]
    if kind == "stairs":  # the branch takes the second child at each step, so each of its entries begins a line
        rows, line = [("user", None)], 0
        while len(rows) < n - 1:
            rows += [("record", line), ("record", line)]
            line = len(rows) - 1
        return rows
    r = random.Random(8499)  # mixed, unordered: many forks, most of them without a user turn, some new roots
    rows = [("user", None)]
    for i in range(1, n):
        x = r.random()
        parent = i - 1 if x < 0.86 else None if x > 0.998 else r.randrange(max(0, i - 40), i) if x < 0.94 else r.randrange(i)
        rows.append((r.choices(("user", "reply", "record"), (6, 24, 70))[0], parent))
    return rows


def write(t, kind, n):
    """The session file for this HOME. In `unordered` 150 entries stand before their parent."""
    rows = shapes(kind, n)
    ms = int(time.time() * 1000) - 2 * len(rows) - 60_000
    order = list(range(len(rows)))
    if kind == "unordered":
        r = random.Random(77)
        for i in r.sample(range(2, len(rows) - 2, 2), 150):
            order[i], order[i + 1] = order[i + 1], order[i]
    path = Path(HEAD["file"].replace(HEAD["name"], t.name))
    if t.name not in str(path.parent):
        path = t.dir / path.name
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w") as f:
        for x in HEAD["lines"]:
            f.write(json.dumps({**x, "cwd": str(t.work)} if x.get("type") == "session" else x, separators=(",", ":")) + "\n")
        for i in order:
            what, parent = rows[i]
            at = ms + i
            x = {**KIND[what], "id": ident(i), "parentId": None if parent is None else ident(parent),
                 "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(at // 1000)) + f".{at % 1000:03d}Z"}
            if what != "record":
                x["message"] = {**x["message"], "timestamp": at}
            f.write(json.dumps(x, separators=(",", ":")) + "\n")
    return path, rows


def fixed(kind, n):
    """Steps: the one of control `climb` first, then the long line, early entries (one twice), the root, a second root."""
    main = (lambda i: i) if kind == "alone" else (lambda i: 0 if i == 0 else 2 * i - 1)
    deep, last = main(n * 2 // 3 // 10 * 10 + 5), main(n - 1)
    steps = [("nav", deep), ("think", "low"), ("think", "high"), ("nav", ("s", 1)), ("prompt",), ("nav", last), ("prompt",), ("prompt",)]
    for early in (main(10), main(15), main(10), *([main(12) + 1] if kind == "siblings" else [])):
        steps += [("nav", early), ("prompt",), ("nav", last), ("prompt",)]
    steps += [("beside", main(20)), ("beside", main(n // 2)), ("beside", main(20)), ("nav", main(30)), ("beside", main(25)), ("prompt",), ("beside", last), ("nav", last)]
    return steps + [("nav", 0), ("prompt",), ("prompt",), ("nav", main(15)), ("nav", last), ("prompt",)]


def drawn(rows, seed, count=120):
    """Seeded steps: entries anywhere, near the root, and ones added on the way; messages, thinking levels, labels."""
    r, steps, added, level = random.Random(seed), [], [], "low"
    while len(steps) < count:
        x = r.random()
        target = ("s", r.choice(added)) if added and x < 0.3 else r.randrange(30) if x < 0.42 else r.randrange(len(rows))
        steps.append(("nav", target))
        for _ in range(r.choice((0, 1, 1, 2))):
            what = r.choices(("prompt", "think", "beside", "label"), (6, 3, 4, 1))[0]
            if what == "think":
                level = "high" if level == "low" else "low"
            steps.append({"prompt": ("prompt",), "think": ("think", level), "beside": ("beside", r.randrange(len(rows))), "label": ("label", r.randrange(len(rows)))}[what])
            if what != "label":
                added.append(len(steps) - 1)
    return steps


def walk(model, seen, name, kind, n, steps, every=1):
    """One omp on its own copy of the session: each step, and the leaf's place after every `every`th one."""
    t = home(model)
    row = {"build": name, "shape": kind, "every": every, "read": []}
    rpc = None
    try:
        path, rows = write(t, kind, n)
        rpc = Rpc(t, "--resume", str(path))
        names = {ident(i): f"e{i}" for i in range(len(rows))}
        first = rpc.ask()
        row.update(entries=first["entries"], wanted=len(rows), opened=rpc.opened, load=first["cost"]["inserts"])
        if first["entries"] < len(rows) or first["entries"] > len(rows) + 5:
            raise RuntimeError(f"UNKNOWN: omp holds {first['entries']} entries, the file has {len(rows)}")
        row["read"].append({"step": "open", "place": first["place"], "leaf": names.get(first["leaf"], "new" if first["leaf"] else None)})
        added = {}
        for k, step in enumerate(steps):
            target = step[1] if len(step) > 1 else None
            if step[0] in ("nav", "label", "beside"):
                who = added[target[1]] if isinstance(target, tuple) else ident(target)
                if who is None:
                    # Both builds append the same entries, so a step left out here is left out on each of them.
                    row["read"].append({"step": f"{k} {step[0]} {target}", "place": "skipped: it appended nothing"})
                    continue
            text = f"message of step {k} {name}"
            began, at, frame = (rpc.send("navigate_tree", entryId=who) if step[0] == "nav" else
                                rpc.beside(who) if step[0] == "beside" else
                                rpc.send("set_label", entryId=who, label=f"mark {k}") if step[0] == "label" else
                                rpc.send("set_thinking_level", level=step[1]) if step[0] == "think" else
                                rpc.send("prompt", settle=True, message=text))
            if not frame.get("success") or (frame.get("data") or {}).get("cancelled"):
                raise RuntimeError(f"UNKNOWN: step {k} {step} was refused: {json.dumps(frame)[:300]}")
            got = rpc.ask((k + 1) % every == 0)
            for j, x in enumerate(got["added"]):
                names[x["id"]] = f"s{k}.{j}"
            # A step is gone back to at the entry it is about: the user message's reply, or the thinking level.
            added[k] = got["added"][-1]["id"] if got["added"] else None
            read = {"step": f"{k} {step[0]} {target if target is not None else ''}".strip(), "place": got["place"],
                    "leaf": names.get(got["leaf"], got["leaf"]), "added": [x["kind"] for x in got["added"]]}
            if n > 10000:
                sent = [a for a, x in seen.at if x == text]
                read.update({"answered ms": round((at - began) * 1000, 1), "at the model ms": round((sent[0] - began) * 1000, 1) if sent else None,
                             "index": got["cost"]["index"], "append": got["cost"]["append"]})
            row["read"].append(read)
    except Exception as e:
        row["error"] = f"{type(e).__name__}: {e}"[:1200]
    finally:
        if rpc:
            rpc.close()
        shutil.rmtree(t.dir, ignore_errors=True)
    return row


def compare(what, got):
    """The repair against the base, step by step; the controls must differ somewhere."""
    bad = {k: v["error"][:300] for k, v in got.items() if "error" in v}
    if bad:
        return {"case": what, "verdict": "UNKNOWN", "why": bad}
    # A skipped step carries only its place, so the parts of a row are read with a default.
    view = lambda r: [(x["step"], json.dumps(x["place"]), x.get("leaf"), x.get("added")) for x in r["read"]]
    base = view(got["base"])
    differ = {k: [f"{b} != {o}" for b, o in zip(base, view(v)) if b != o] for k, v in got.items() if k != "base"}
    places = {b[1] for b in base} - {"null", '"not asked"'}
    fork = {p for p in places if "branch" in p}
    fires = [k for k in CONTROLS if differ[k]]
    return {"case": what, "steps": len(base), "different places on the base": len(places), "of them at a fork": len(fork),
            "examples": sorted(places)[:4], "repair differs": len(differ["repair"]), "first": differ["repair"][:3],
            "controls differ": {k: len(differ[k]) for k in CONTROLS},
            "verdict": "FAIL" if differ["repair"] else "PASS" if len(fork) > 1 and fires else f"UNKNOWN: controls that fire: {fires}, places at a fork: {len(fork)}"}


def positions(model, seen):
    mixed = shapes("mixed", MIXED)
    cases = [("alone", SMALL, fixed("alone", SMALL), 1), ("siblings", SMALL, fixed("siblings", SMALL), 1),
             ("mixed", MIXED, drawn(mixed, 1), 1), ("mixed", MIXED, drawn(mixed, 2), 1), ("mixed", MIXED, drawn(mixed, 3), 3),
             ("unordered", MIXED, drawn(mixed, 4), 1), ("stairs", SMALL, drawn(shapes("stairs", SMALL), 5), 1)]
    got = [{} for _ in cases]
    for name in ("base", "repair", *CONTROLS):
        build(name)
        for k, (kind, n, steps, every) in enumerate(cases):
            got[k][name] = walk(model, seen, name, kind, n, steps, every)
            keep({"case": k, **got[k][name]}, 420)
    build("repair")
    for k, (kind, n, steps, every) in enumerate(cases):
        keep(compare(f"{k} {kind}, read after every {every}. step", got[k]))
    said = [x for x in ROWS if "verdict" in x]
    fired = {c: [x["case"] for x in said if x.get("controls differ", {}).get(c)] for c in CONTROLS}
    keep({"case": "all", "controls fire in": fired, "verdict": "FAIL" if any(x["verdict"] == "FAIL" for x in said)
          else "PASS" if all(x["verdict"] == "PASS" for x in said) and all(fired.values()) else "UNKNOWN"})


def times(model, seen):
    """Two orders per shape: the message at the end of the long line first, or the one after the return first."""
    for turn in range(3):
        for name in ("base", "repair"):
            build(name)
            for kind in ("alone", "siblings"):
                last, early = (BIG - 1, 15) if kind == "alone" else (2 * (BIG - 1) - 1, 2 * 15 - 1)
                for order, steps in (("the end first", [("nav", last), ("prompt",), ("prompt",), ("nav", early), ("prompt",), ("nav", last), ("prompt",)]),
                                     ("the return first", [("nav", early), ("prompt",), ("nav", last), ("prompt",), ("nav", early + 20), ("prompt",)])):
                    keep({"turn": turn, "order": order, **walk(model, seen, name, kind, BIG, steps)}, 2600)
        # A user message beside a branch of 165,000 lines: `first` is the commit whose cost grew with their number.
        end = len(shapes("stairs", BIG)) - 1
        for name in ("base", "first", "repair"):
            build(name)
            steps = [("nav", end), ("beside", 0), ("beside", 0), ("beside", end // 4 * 2), ("beside", end - 3), ("prompt",), ("beside", 0)]
            keep({"turn": turn, "order": "beside", **walk(model, seen, name, "stairs", BIG, steps)}, 2600)
    build("repair")


LABEL = re.compile(r"\d+/\d+ · \d+ ahead|\d+/\d+|\d+ ahead")


def terminal(model, seen):
    """The status line in tmux: what stands there against what the session manager says, at the same steps on each build."""
    rows = shapes("mixed", MIXED)
    r = random.Random(5)
    targets = r.sample([i for i, x in enumerate(rows) if x[0] != "user"], 9)
    for name in ("base", "repair", "note"):
        build(name)
        t = home(model)
        row = {"build": name, "read": []}
        try:
            path, _ = write(t, "mixed", MIXED)
            t.start()
            t.keys(" ".join([*OMP, "--no-lsp", "--no-title", "-e", str(EXT), "--resume", str(path)]), literal=True)
            t.keys("Enter")
            p10.rest(t, model, 8)
            for k, target in enumerate(targets):
                for line in (f"/lt-go {ident(target)}", *([f"hello {k}"] if k % 3 == 2 else [])):
                    t.keys(line, literal=True)
                    time.sleep(0.6)
                    t.keys("Enter")
                    p10.rest(t, model, 1.5, limit=60, still=1.5)
                out = t.dir / f"term-{k}.json"
                shown = [m.group(0) for x in t.screen().splitlines() for m in LABEL.finditer(x)]
                screen = p10.shown(t, 6)
                t.keys(f"/lt-pos {out} place", literal=True)
                time.sleep(0.6)
                t.keys("Enter")
                place = answer(out)["place"]
                parts = ([f"{place['branch']['index']}/{place['branch']['count']}"] if place and place.get("branch") else []) + ([f"{place['ahead']} ahead"] if place and place["ahead"] else [])
                row["read"].append({"target": f"e{target}", "place": place, "wanted": " · ".join(parts), "shown": shown, "screen": screen})
        except Exception as e:
            row["error"] = f"{type(e).__name__}: {e}"[:1500]
        finally:
            p10.kill(t)
        row["as the session manager says"] = sum(x["shown"] == ([x["wanted"]] if x["wanted"] else []) for x in row["read"])
        keep(row, 3000)
    build("repair")
    got = {x["build"]: x for x in ROWS if "build" in x}
    if any("error" in x for x in got.values()):
        return keep({"case": "terminal", "verdict": "UNKNOWN"})
    line = lambda k: [(x["target"], x["shown"]) for x in got[k]["read"]]
    differ = [f"{a} != {b}" for a, b in zip(line("base"), line("repair")) if a != b]
    some = {json.dumps(x["shown"]) for x in got["base"]["read"] if x["shown"]}
    keep({"case": "terminal", "steps": len(targets), "different texts on the base": len(some), "repair differs": differ, "control differs": line("base") != line("note"),
          "verdict": "FAIL" if differ else "PASS" if len(some) > 1 and line("base") != line("note") and got["repair"]["as the session manager says"] == len(targets) else "UNKNOWN"})


def main():
    case = os.environ["LT_CASES"]
    RES.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(HERE / "marks-ext.ts", EXT)
    model = p10.Model()
    model.seen = seen = Seen()
    template(model)
    {"positions": positions, "times": times, "terminal": terminal}[case](model, seen)
    if any("error" in x for x in ROWS):
        sys.exit("UNKNOWN: at least one omp did not run to its end")


main()
