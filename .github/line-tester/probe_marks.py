#!/usr/bin/env python3
"""The running program for 84e6630aa6e0 (fork marks): omp in RPC mode on a session file with a long stretch without a
user message.

All builds run in one job, one after the other on one machine, because times from two machines cannot be compared.
Between the base and the commit only `packages/coding-agent/src/session/session-manager.ts` differs, so each build is
set by writing that one file from its commit; omp runs from the source, so the next start reads the new file.

Builds: `base` (the parent), `repair` (the commit) and `control` (the commit with one line of `#noteUserTurn` taken
out). The control must give other fork numbers than the repair, else this probe cannot see what it claims to read.

Per build and session file: open it, then user messages, `navigate_tree` back to an early entry, more user messages.
After each step the extension `marks-ext.ts` writes the leaf's place in the tree (the status line's fork number and the
turns ahead) and what the inserts into the index cost. SC_TREE is the tree, LT_OMP its argv, LT_N the entries of the
long file (default 330,000), LT_SMALL the entries of the files the positions are read from (default 3,000).
"""
import importlib.util
import json
import os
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
SC = Path(os.environ["SC"])
TREE = Path(os.environ["SC_TREE"])
FILE = "packages/coding-agent/src/session/session-manager.ts"
REPAIR = "84e6630aa6e00992f54e90bf46eccfd854778338"
BASE = "bbdaacd58cdbd310b17137ad3f20cbcf48556da0"
OUT_OF = ("\t\t\tif (known) return;\n", "\t\t\treturn;\n")
BIG = int(os.environ.get("LT_N", "330000"))
SMALL = int(os.environ.get("LT_SMALL", "3000"))
ROWS = []


def say(*a):
    print(*a, flush=True)


def keep():
    (RES / f"probe-marks-{VARIANT}.json").write_text(json.dumps(ROWS, indent=1))


def git(*a):
    return subprocess.run(["git", "-C", str(TREE), *a], capture_output=True, text=True, check=True).stdout


def build(name):
    """Write the one file that differs, so the next omp runs that build."""
    text = git("show", f"{BASE if name == 'base' else REPAIR}:{FILE}")
    if name == "control":
        if text.count(OUT_OF[0]) != 1:
            raise RuntimeError(f"UNKNOWN: the control's line is in the file {text.count(OUT_OF[0])} times")
        text = text.replace(*OUT_OF)
    (TREE / FILE).write_text(text)
    return {"build": name, "bytes": len(text)}


def make(dir, n):
    """The session files, written by the tree's own code (the shapes of the author's measurement)."""
    bench = TREE / "packages/coding-agent/test/zz-marks.ts"
    shutil.copyfile(HERE / "marks-bench.ts", bench)
    dir.mkdir(parents=True, exist_ok=True)
    began = time.time()
    p = subprocess.run([p4.BUN, str(bench), "make", str(dir), str(n)], cwd=TREE / "packages/coding-agent",
                       capture_output=True, text=True, timeout=2400,
                       env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]})
    bench.unlink(missing_ok=True)
    row = {"step": "the session files", "entries": n, "dir": str(dir), "s": round(time.time() - began, 1),
           "said": (p.stdout + p.stderr).strip()[-500:], "exit": p.returncode}
    if p.returncode:
        raise RuntimeError(f"UNKNOWN: the session files were not written: {row}")
    return row


class Rpc:
    """omp in RPC mode: frames in, frames out, each answer timed."""

    def __init__(self, name, model, ext):
        self.t = p10.term(name, model, start=False)
        self.frames, self.lock, self.id, self.ended = [], threading.Lock(), 0, None
        self.log = (self.t.dir / "rpc.log").open("w")
        self.p = subprocess.Popen([*OMP, "--mode", "rpc", "--no-lsp", "-e", str(ext)], cwd=self.t.work, env=self.t.env,
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, text=True, bufsize=1)
        threading.Thread(target=self.reader, daemon=True).start()
        self.wait_for(lambda f: f.get("type") == "ready", 180, "the ready frame")

    def reader(self):
        for line in self.p.stdout:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                frame = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.frames.append((time.time(), frame))
        self.ended = self.p.poll()

    def wait_for(self, fits, seconds, what, since=0):
        end = time.time() + seconds
        seen = since
        while time.time() < end:
            with self.lock:
                rows, seen = self.frames[seen:], len(self.frames)
            for at, frame in rows:
                if fits(frame):
                    return at, frame
            if self.p.poll() is not None and not rows:
                raise RuntimeError(f"UNKNOWN: omp ended with {self.p.returncode} while waiting for {what}")
            time.sleep(0.002)
        raise RuntimeError(f"UNKNOWN: {what} did not come in {seconds} s")

    def send(self, command, seconds=900, settle=False):
        self.id += 1
        mark = f"c{self.id}"
        with self.lock:
            since = len(self.frames)
        began = time.time()
        self.p.stdin.write(json.dumps({**command, "id": mark}) + "\n")
        self.p.stdin.flush()
        at, frame = self.wait_for(lambda f: f.get("id") == mark, seconds, command["type"], since)
        row = {"ms": round((at - began) * 1000, 2), "ok": frame.get("success", frame.get("type") != "error")}
        if not row["ok"]:
            row["said"] = json.dumps(frame)[:200]
        if settle:
            try:
                at, _ = self.wait_for(lambda f: f.get("type") == "session_settled", 300, "session_settled", since)
                row["settled ms"] = round((at - began) * 1000, 2)
            except RuntimeError as e:
                row["settled ms"] = str(e)[:90]
        return row, frame

    def position(self, step):
        out = self.t.dir / f"pos-{step}.json"
        row, frame = self.send({"type": "prompt", "message": f"/lt-pos {out}"}, 300)
        for _ in range(500):
            if out.exists():
                return json.loads(out.read_text())
            time.sleep(0.02)
        return {"read": f"UNKNOWN: the command wrote nothing ({json.dumps(frame)[:160]})"}

    def close(self):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            self.p.wait(timeout=30)
        except subprocess.TimeoutExpired:
            self.p.kill()
        self.log.close()


def entry(i):
    return format(0x10000000 + i, "x")


def session(model, ext, name, file, shape, n, rounds, abort=False):
    """One omp on one session file: open, user messages, back to early entries, more user messages.

    `abort` is for the long file: the prompt is acknowledged once the session has admitted the message, which is where
    the user turn is appended and the index does its work, so the turn itself is stopped right after. Else omp would
    send a conversation of 330,000 entries to the model, and that cost would hide the one under test.
    """
    row = {"build": name, "shape": shape, "entries": n, "file": str(file), "steps": []}
    rpc = Rpc(f"marks-{name}-{shape}-{n}", model, ext)

    def message(step_name, text, mark, **more):
        step, _ = rpc.send({"type": "prompt", "message": text}, 600, settle=not abort)
        if abort:
            rpc.send({"type": "abort"}, 300)
        row["steps"].append({"step": step_name, **more, **step, "position": rpc.position(mark)})

    try:
        step, _ = rpc.send({"type": "switch_session", "sessionPath": str(file)}, 1800)
        row["steps"].append({"step": "open the session file", **step, "position": rpc.position(f"{shape}-open")})
        for k in range(rounds):
            message("user message after the stretch", f"a user message after the long stretch, round {k}", f"{shape}-msg-{k}", round=k)
            message("the next user message", f"the next user message, round {k}", f"{shape}-next-{k}", round=k)
            for target in ([entry(10 + k)] if shape != "siblings" else [entry(10 + k), entry(n + 11 + k)]):
                step, frame = rpc.send({"type": "navigate_tree", "entryId": target}, 900)
                row["steps"].append({"step": "navigate_tree to an earlier entry", "round": k, "entry": target, **step,
                                     "gave": json.dumps((frame.get("data") or {}))[:120],
                                     "position": rpc.position(f"{shape}-back-{target}")})
                message("user message after the return", f"a user message after the return to {target}", f"{shape}-after-{target}", round=k, entry=target)
        # The root is a user message: the leaf moves to its parent, which is nothing, and the next message is a second root.
        step, frame = rpc.send({"type": "navigate_tree", "entryId": entry(0)}, 900)
        row["steps"].append({"step": "navigate_tree to the root user message", "entry": entry(0), **step,
                             "gave": json.dumps((frame.get("data") or {}))[:120], "position": rpc.position(f"{shape}-root")})
        message("user message at the root", "a user message at the root", f"{shape}-after-root")
    except Exception as e:
        row["error"] = f"{type(e).__name__}: {e}"[:400]
    finally:
        rpc.close()
    return row


def main():
    """LT_CASES picks the work: `positions` the three builds on short files, `times` the two builds on the long one."""
    (RES / "logs").mkdir(parents=True, exist_ok=True)
    cases = os.environ.get("LT_CASES", "") or "positions"
    model = p10.Model()
    # In the tree: an extension outside it cannot resolve `@oh-my-pi/pi-coding-agent`, and the index it wraps must be
    # the module the session uses, not a second copy.
    ext = TREE / "lt-marks-ext.ts"
    shutil.copyfile(HERE / "marks-ext.ts", ext)
    files = SC / "marks-files"
    builds = ("base", "repair", "control") if cases == "positions" else ("base", "repair", "base", "repair")
    try:
        ROWS.append(make(files / ("small" if cases == "positions" else "big"), SMALL if cases == "positions" else BIG))
    except Exception as e:
        ROWS.append({"step": "the session files", "error": f"{type(e).__name__}: {e}"[:500]})
        keep()
        say("UNKNOWN: no session file, nothing ran")
        sys.exit(1)
    keep()
    for turn, name in enumerate(builds):
        ROWS.append(build(name))
        if cases == "positions":
            for shape in ("ordinary", "alone", "siblings"):
                ROWS.append(session(model, ext, name, files / "small" / f"{shape}.jsonl", shape, SMALL, 2))
                say("MARKS", json.dumps(ROWS[-1])[:900])
                keep()
        else:
            for shape in ("alone", "ordinary"):
                ROWS.append({**session(model, ext, name, files / "big" / f"{shape}.jsonl", shape, BIG, 1, abort=True), "turn": turn})
                say("MARKS BIG", json.dumps(ROWS[-1])[:1400])
                keep()
    build("repair")
    compare() if cases == "positions" else timed()
    keep()


def places(name, shape):
    """[(step, the position as text)] of one build on one shape."""
    for row in ROWS:
        if row.get("build") == name and row.get("shape") == shape and row.get("entries") == SMALL:
            return [(f"{s['step']} {s.get('round', '')} {s.get('entry', '')}".strip(),
                     json.dumps((s.get("position") or {}).get("position")) + " leaf " + str((s.get("position") or {}).get("leaf")))
                    for s in row["steps"]], row.get("error")
    return [], "UNKNOWN: the run is missing"


def compare():
    for shape in ("ordinary", "alone", "siblings"):
        rows = {name: places(name, shape) for name in ("base", "repair", "control")}
        if any(bad for _, bad in rows.values()) or not all(got for got, _ in rows.values()):
            ROWS.append({"compared": shape, "verdict": "UNKNOWN", "why": {k: (v[1] or len(v[0])) for k, v in rows.items()}})
            continue
        base, repair, control = (rows[k][0] for k in ("base", "repair", "control"))
        same = [b[0] for b, r in zip(base, repair) if b != r]
        other = [b[0] for b, c in zip(base, control) if b != c]
        ROWS.append({"compared": shape, "steps": len(base),
                     "the commit differs from the base at": same,
                     "the control differs from the base at": other,
                     "verdict": "PASS" if not same and other else "FAIL" if same else "UNKNOWN: the control reads the same as the base"})
        say("COMPARED", json.dumps(ROWS[-1])[:900])


def timed():
    """What each user message on the long file cost: the whole admission, and the inserts into the index."""
    for row in list(ROWS):
        if row.get("entries") != BIG or "steps" not in row:
            continue
        ROWS.append({"timed": row["build"], "turn": row.get("turn"), "shape": row["shape"], "entries": BIG,
                     "steps": [[s["step"], s.get("ms"), (s.get("position") or {}).get("index")] for s in row["steps"]]})
        say("TIMED", json.dumps(ROWS[-1])[:1100])


main()
