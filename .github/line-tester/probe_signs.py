#!/usr/bin/env python3
"""Both signs of a run after the return from a subagent's view: the turning sign in the status line and the "Working..." row.
They must be there while a run of the main session goes on, and gone when none does. 8 tries for each case, on the long
session of probe7.py, whose first return takes a while. LT_CASES names the case, LT_VARIANT the build, LT_OMP is its argv."""
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
exec(compile((HERE / "probe7.py").read_text().rsplit("\nmain()", 1)[0], str(HERE / "probe7.py"), "exec"))
TURNS = re.compile(r"[\u2801-\u28ff]")
ROW = re.compile(r"Working\u2026|Working\.\.\.|Waiting for|Delivering queued")


def MORE(home):
    f = home / ".omp" / "agent" / "config.yml"
    c = json.loads(f.read_text())
    c["statusLine"] = {"preset": "custom", "leftSegments": ["pi", "model", "path", "time_spent"], "rightSegments": []}
    f.write_text(json.dumps(c))


def look(t, want, when, clock=None):
    """Three looks within half a second. `want`: whether a run goes on. `clock`: the seconds of work that are right now."""
    seen, right = [], clock() if clock else None
    for _ in range(3):
        lines = t.screen().splitlines()
        status = next((x.strip() for x in reversed(lines) if "\u2b22" in x), "")
        row = next((x.strip() for x in lines if ROW.search(x) and "\u2b22" not in x), "")
        seen.append((bool(TURNS.search(status)), row, status))
        time.sleep(0.2)
    status = seen[-1][2]
    m = re.search(r"(?:(\d+)h)?\s*(?:(\d+)m)?\s*(\d+)(?:\.\d+)?s", status.split("work", 1)[-1])
    shows = int(m[1] or 0) * 3600 + int(m[2] or 0) * 60 + int(m[3]) if m else None
    got = {"when": when, "want": want, "sign": sum(x[0] for x in seen) >= 2, "row": sum(bool(x[1]) for x in seen) >= 2, "row text": seen[-1][1][:80],
           "clock": shows, "right clock": None if right is None else round(right, 1), "status": status[:90]}
    if not status:
        got["UNKNOWN"] = "no status line on the screen"
    if got["sign"] != want or got["row"] != want:
        got["screen"] = [x.rstrip()[:110] for x in lines if x.strip()][-16:]
    return got


def one(template, model, name, act, second=None):
    t = p4.Term(f"signs-{time.time_ns()}", {})
    shutil.rmtree(t.home)
    t.home = template.home
    t.env["HOME"] = str(t.home)
    if second is not None:
        t.env["LT_SECOND"] = str(second)
    shutil.rmtree(t.home)
    shutil.copytree(saved(template), t.home, symlinks=True)
    t.work = template.work
    model.release.clear()
    model.second.clear()
    model.log.clear()
    held = lambda run: next((x["at"] for x in model.log if x.get("run") == run), None)
    try:
        t.start()
        more = ["-e", str(HERE / "second-run.ts")] if second is not None else []
        t.keys(" ".join([*OMP, "--no-lsp", "--no-extensions", *more, "--resume", str(stored(t.home)[0])]), literal=True)
        t.keys("Enter")
        t.wait("the main session", lambda: "AFTER-THE-CUT" in t.everything(), 90)
        time.sleep(1.5)
        t.keys("GO-NOW", literal=True)
        t.keys("Enter")
        t.wait("run A", lambda: held("A"), 60)
        t.keys("C-s")
        t.wait("the hub", lambda: "Helper" in t.screen(), 30)
        t.keys("/")
        time.sleep(0.4)
        t.keys("Helper", literal=True)
        time.sleep(0.4)
        t.keys("Enter")
        time.sleep(0.5)
        t.keys("Enter")
        t.wait("the subagent's view", lambda: "SUBAGENT-DONE" in t.screen() and "AFTER-THE-CUT" not in t.screen(), 40)
        time.sleep(1)
        row = act(t, model, held)
        t.keys("NEXT-PROMPT", literal=True)
        t.keys("Enter")
        time.sleep(4)
        row["next prompt reached the model"] = any("NEXT-PROMPT" in x.get("said", "") for x in model.log)
        return row
    except RuntimeError as e:
        return {"error": str(e)[:900], "log": [{k: x[k] for k in x if k != "said"} for x in model.log[-6:]]}
    finally:
        model.release.set()
        model.second.set()
        for pid in map(int, subprocess.run(["ps", "-eo", "pid="], capture_output=True, text=True).stdout.split()):
            try:
                if f"HOME={t.home}\0" in Path(f"/proc/{pid}/environ").read_text(errors="replace") and pid != os.getpid():
                    os.kill(pid, 9)
            except OSError:
                pass
        t.stop()
        time.sleep(1)


def main_view(t):
    t.wait("the main view", lambda: "GO-NOW" in t.screen() or "AFTER-THE-CUT" in t.screen(), 60, 0.02)
    return time.time()


def ended(before_esc):
    def act(t, model, held):
        """Run A ends while the subagent is in view, nothing follows."""
        model.release.set()
        over = time.time() - held("A")
        time.sleep(before_esc)
        t.keys("Escape")
        shown = main_view(t)
        r = []
        for s in (1, 5, 15):
            time.sleep(max(0, shown + s - time.time()))
            r.append(look(t, False, f"{s} s after the return", lambda: over))
        return {"try": f"A ends {before_esc} s before Esc", "readings": r}
    return act


def still(before_esc):
    def act(t, model, held):
        """Run A goes on at the return and ends 11 s later."""
        time.sleep(before_esc)
        t.keys("Escape")
        shown, r = main_view(t), []
        for s in (0.5, 4, 10):
            time.sleep(max(0, shown + s - time.time()))
            r.append(look(t, True, f"{s} s after the return", lambda: time.time() - held("A")))
        model.release.set()
        off, over = time.time(), time.time() - held("A")
        for s in (4, 10):
            time.sleep(max(0, off + s - time.time()))
            r.append(look(t, False, f"{s} s after its end", lambda: over))
        return {"try": f"Esc after {before_esc} s more in the view", "readings": r}
    return act


def follows(a, view=None):
    def act(t, model, held):
        """Run A ends `a` seconds after Esc (before it, when negative) and run B follows; with `view`, Esc comes `view` s into B."""
        if view is not None:
            model.release.set()
            off = time.time()
            t.wait("run B", lambda: held("B"), 60, 0.02)
            time.sleep(view)
            pressed = t.keys("Escape")
        elif a < 0:
            model.release.set()
            off = time.time()
            time.sleep(-a)
            pressed = t.keys("Escape")
        else:
            pressed = t.keys("Escape")
            time.sleep(max(0, pressed + a - time.time()))
            model.release.set()
            off = time.time()
        shown = main_view(t)
        t.wait("run B", lambda: held("B"), 60, 0.02)
        b, first, r = held("B"), off - held("A"), []
        start = max(shown, b)
        for s in (0.7, 4, 8):
            time.sleep(max(0, start + s - time.time()))
            r.append(look(t, True, f"{s} s into the later of B and the return", lambda: first + time.time() - b))
        model.second.set()
        over, total = time.time(), first + time.time() - b
        for s in (4, 10):
            time.sleep(max(0, over + s - time.time()))
            r.append(look(t, False, f"{s} s after B's end", lambda: total))
        return {"try": f"A ends {a} s after Esc" if view is None else f"Esc {view} s into B", "B began after A's end": round(b - off, 2), "main view after Esc": round(shown - pressed, 2),
                "B began after the main view": round(b - shown, 2), "readings": r}
    return act


def CASES(template, model):
    model.mode = "signs"
    only = os.environ["LT_CASES"]
    near = (-0.6, -0.3, -0.15, -0.05, 0.05, 0.15, 0.3, 0.6)
    todo = {
        "ended": [("a run ended while the subagent was in view", None, [ended(s) for s in (1, 3, 3, 8, 1, 3, 5, 0.3)])],
        "still": [("a run goes on at the return", None, [still(s) for s in (0, 0.5, 1, 2, 3, 4, 5, 6)])],
        "follows": [("a second run follows at once, near the return", 0, [follows(a) for a in near]),
                    ("a second run follows after 0.1 s, near the return", 100, [follows(a) for a in near])],
        "pause": [("a second run began 6 s after the first, both behind the subagent's view", 6000, [follows(None, v) for v in (0.5, 1, 1.5, 2, 3, 4, 5, 6)])],
    }[only]
    for name, second, acts in todo:
        tries = []
        for act in acts:
            tries.append(one(template, model, name, act, second))
            say("   ", json.dumps(tries[-1])[:600])
            if len(tries) == 2 and all("error" in x for x in tries):
                break
        good = [x for x in tries if "error" not in x]
        every = [r for x in good for r in x["readings"]]
        bad = lambda k, w: sum(any(r[k] != w and r["want"] == w for r in x["readings"]) for x in good)
        far = [x["try"] for x in good if any(r["clock"] is not None and r["right clock"] is not None and abs(r["clock"] - r["right clock"]) > 2 for r in x["readings"])]
        add(name, tries=len(tries), read=len(good), sign_stays_on=bad("sign", False), row_stays_on=bad("row", False), sign_missing=bad("sign", True), row_missing=bad("row", True),
            unknown=sum("UNKNOWN" in r for r in every), clock_wrong=far, next_prompt=sum(x["next prompt reached the model"] for x in good), each=tries)
    (RES / f"probe-signs-{VARIANT}.json").write_text(json.dumps(rows, indent=1))


main()
