#!/usr/bin/env python3
"""Case B1 (scratch branch infra-8609/two-ports-tester, INFRA-8609): an empty answer of the model that the session
takes back (an accepted terminal empty stop), while something changes the stored branch in the recovery's wait.

A real omp in RPC mode, the extension ext_b1.ts, and the scripted model of tp.py (OpenAI chat completions, `fake/m`).
Per case: one normal turn, then the extension's hidden note, which the model answers with nothing; turn recovery takes
that answer back. The extension acts in the recovery's wait (see ext_b1.ts); for `hold` the probe itself changes the
branch through RPC (`navigate_tree`, `switch_session`) while the history load is held open. Afterwards the stored file
is read: which entries are on the active path (from the last stored entry, and as a reopened omp reports its leaf).

Rows go to $TP_RES/b1-<variant>.json. A row's `hook` says whether the extension saw the recovery's read; without it
the case says nothing (UNKNOWN), whatever the entries show.
"""
import importlib.util
import json
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("b12lib", HERE / "b12lib.py")
lib = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lib)
tp, say = lib.tp, lib.say
EXT = HERE / "ext_b1.ts"
rows = tp.Rows("b1")


def script(req):
    if "B1-NOTE" in json.dumps(req["messages"][-2:]):
        return tp.Reply("")
    return tp.Reply(f"B1-ANSWER-{req['n']}")


model = tp.Model(script, name="b1-model")


def make_session(home, size):
    """A stored session written by the tree's SessionManager (mk_b1.ts), under the HOME's sessions (so it is kept)."""
    d = home.agent / "sessions" / f"made-{size}"
    d.mkdir(parents=True, exist_ok=True)
    p = subprocess.run([tp.BUN, str(HERE / "mk_b1.ts"), str(tp.TREE), str(home.work), str(d), size], env=home.env,
                       cwd=home.work, capture_output=True, text=True, timeout=180)
    if p.returncode != 0:
        raise RuntimeError(f"mk_b1 {size}: {p.returncode} {p.stderr[-800:]}")
    return json.loads(p.stdout.strip().splitlines()[-1])


def read_log(path):
    out = []
    if path.exists():
        for line in path.read_text(errors="replace").splitlines():
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def wait_log(path, pick, seconds):
    end = time.time() + seconds
    while time.time() < end:
        for e in read_log(path):
            if pick(e):
                return e
        time.sleep(0.05)
    return None


CARDS = ("card", "precard", "othercard")


def facts(by_id, path, made, extlog):
    """What the active `path` of the stored session holds."""
    on = set(path)
    notes = [e for e in by_id.values() if e.get("type") == "custom_message" and e.get("customType") == "b1.note"]
    note = notes[-1] if notes else None
    replies = [e for e in by_id.values() if note and e.get("parentId") == note["id"] and e.get("type") == "message"
               and (e.get("message") or {}).get("role") == "assistant"]
    original = replies[0] if replies else None
    landed = {}
    for e in extlog:
        if e.get("ev") == "landed":
            landed = {k: v for k, v in e.items() if k in ("laterRequest", "laterReply", "card", "movedTo")}
    firsts = [e for e in by_id.values() if e.get("type") == "message" and "B1-FIRST" in lib.text_of_entry(e)]
    first_q = firsts[-1] if firsts else None
    first_a = next((e for e in by_id.values() if first_q and e.get("parentId") == first_q["id"]), None)
    before_note = lib.path_to(by_id, note["parentId"]) if note else []
    return {
        "noteStored": bool(note),
        "noteOnPath": bool(note and note["id"] in on),
        "emptyReplyStored": bool(original),
        "emptyReplyOnPath": bool(original and original["id"] in on),
        "emptyReplyContent": (original or {}).get("message", {}).get("content"),
        "markerOnPath": sum(1 for i in path if by_id[i].get("customType") == "accepted-terminal-empty-stop"),
        "markersStored": sum(1 for e in by_id.values() if e.get("customType") == "accepted-terminal-empty-stop"),
        "laterRequestOnPath": landed["laterRequest"] in on if "laterRequest" in landed else None,
        "laterReplyOnPath": landed["laterReply"] in on if "laterReply" in landed else None,
        **{f"{k}OnPath": sum(1 for i in path if by_id[i].get("customType") == f"b1.{k}") for k in CARDS},
        **{f"{k}Stored": sum(1 for e in by_id.values() if e.get("customType") == f"b1.{k}") for k in CARDS},
        "laterReplyStored": landed.get("laterReply") in by_id if "laterReply" in landed else None,
        "movedToOnPath": landed["movedTo"] in on if "movedTo" in landed else None,
        "firstAnswerOnPath": bool(first_a and first_a["id"] in on),
        "beforeNoteKept": f"{sum(1 for i in before_note if i in on)}/{len(before_note)}",
        "lastTurnAnswerOnPath": (made["lastA"] in on) if made else None,
        "cutEntriesOnPath": sum(1 for i in path if by_id[i].get("customType") == "b1.cut"),
        "leaf": lib.brief(by_id[path[-1]]) if path else None,
        "pathLength": len(path),
    }


def case(form, mode, op=None):
    name = f"{form}-{mode}" + (f"-{op}" if op else "")
    home = tp.Home(f"b1-{name}", model.url)
    logf = home.dir / "ext.log"
    trigger, release = home.dir / "trigger", home.dir / "release"
    env = {"B1_LOG": str(logf), "B1_MODE": mode, "B1_FORM": form, "B1_TRIGGER": str(trigger), "B1_RELEASE": str(release)}
    made = other = None
    args = ["-e", str(EXT)]
    row = {"form": form, "mode": mode, "op": op}
    first_request = len(model.log)
    rpc = None
    try:
        if form in ("cut", "load"):
            made = make_session(home, "big")
            args += ["--session", made["file"]]
        if op == "switch":
            other = make_session(home, "small")
        row["made"], row["other"] = made, other
        rpc = lib.Rpc(home, f"b1-{name}", args, env)
        row["opened"] = wait_log(logf, lambda e: e.get("ev") == "session_start", 10)
        rpc.turn("B1-FIRST a request")
        trigger.write_text("go")
        if mode == "hold":
            win = wait_log(logf, lambda e: e.get("ev") == "window", 60)
            row["window"] = bool(win)
            if win:
                if op == "navigate":
                    rid = rpc.post(type="navigate_tree", entryId=made["lastA"])
                elif op == "branch":
                    rid = rpc.post(type="branch", entryId=made["lastA"])
                else:
                    rid = rpc.post(type="switch_session", sessionPath=other["file"])
                try:
                    r = rpc.answer(rid, 6)
                    row["opAnsweredInWindow"] = True
                except TimeoutError:
                    r = None
                    row["opAnsweredInWindow"] = False
                release.write_text("go")
                if r is None:
                    try:
                        r = rpc.answer(rid, 60)
                    except (TimeoutError, RuntimeError) as e:
                        r = {"error": str(e)}
                row["opAnswer"] = {k: r.get(k) for k in ("success", "error", "code", "data")}
        # The note's turn ends after its recovery; then the marker the recovery appends is stored.
        row["noteTurnEnded"] = bool(wait_log(logf, lambda e: e.get("ev") == "agent_end" and e.get("fired"), 60))
        files = [Path(f) for f in ((row["opened"] or {}).get("file"), (other or {}).get("file")) if f]
        end = time.time() + 20
        while time.time() < end and not any(f.is_file() and "accepted-terminal-empty-stop" in f.read_text(errors="replace") for f in files):
            time.sleep(0.1)
        time.sleep(1.5)
    except Exception as e:  # recorded: the row then says UNKNOWN
        row["error"] = f"{type(e).__name__}: {e}"
    finally:
        if rpc:
            rpc.close()
    extlog = read_log(logf)
    row["hook"] = next((e.get("via") for e in extlog if e.get("ev") == "read"), None)
    row["ext"] = [e for e in extlog if e.get("ev") in (
        "trigger", "sent", "send-failed", "read", "compacted", "loaded", "original", "landed", "no-original", "window",
        "released", "session_switch", "agent_end")]
    row["stacks"] = [e.get("stack", "")[:900] for e in extlog if e.get("ev") == "stack"][:6]
    row["modelRequests"] = [{"n": e["n"], "last": e["last"][-50:], "answer": e["answer_text"][:20]} for e in model.log[first_request:]]
    sess_file = ((row.get("opened") or {}).get("file")) or (made or {}).get("file")
    if sess_file and Path(sess_file).is_file():
        _, entries, by_id = lib.read_session(sess_file)
        path = lib.path_to(by_id, lib.file_leaf(entries))
        row["file"] = facts(by_id, path, made, extlog)
        row["tail"] = [lib.brief(e) for e in entries[-10:]]
        try:
            again = lib.Rpc(home, f"b1-{name}-reopen", ["--session", sess_file])
            try:
                got = again.send(type="get_entries", seconds=90)
            finally:
                again.close()
            data = got.get("data") or {}
            ents = {e["id"]: e for e in data.get("entries") or [] if isinstance(e, dict) and "id" in e}
            row["reopen"] = {"leafId": data.get("leafId"), **facts(ents, lib.path_to(ents, data.get("leafId")), made, extlog)}
        except Exception as e:
            row["reopen"] = {"error": f"{type(e).__name__}: {e}"}
    else:
        row["file"] = {"missing": sess_file}
    switched = [e.get("file") for e in extlog if e.get("ev") == "session_switch" and e.get("file")]
    if switched and switched[-1] != sess_file and Path(switched[-1]).is_file():
        _, sentries, sby = lib.read_session(switched[-1])
        row["switchedFile"] = {"file": switched[-1], **facts(sby, lib.path_to(sby, lib.file_leaf(sentries)), made, extlog),
                               "tail": [lib.brief(e) for e in sentries[-6:]]}
    if other and Path(other["file"]).is_file():
        _, oentries, _ = lib.read_session(other["file"])
        row["otherFile"] = {"markers": sum(1 for e in oentries if e.get("customType") == "accepted-terminal-empty-stop"),
                            "notes": sum(1 for e in oentries if e.get("customType") == "b1.note"),
                            "tail": [lib.brief(e) for e in oentries[-4:]]}
    home.keep(f"b1-{name}")
    rows.add(name, **row)


CASES = [
    ("full", "none"), ("full", "reply"), ("full", "card"), ("full", "precard"),
    ("cut", "none"), ("cut", "reply"), ("cut", "card"), ("cut", "precard"),
    ("load", "reply"), ("load", "card"), ("load", "precard"),
    ("full", "promptbranch"), ("cut", "promptbranch"), ("load", "promptbranch"),
    ("full", "otherbranch"), ("load", "otherbranch"),
    ("load", "hold", "navigate"), ("load", "hold", "branch"), ("load", "hold", "switch"),
]
only = [c for c in os.environ.get("B1_CASES", "").split(",") if c]
for c in CASES:
    if only and "-".join(c) not in only:
        continue
    case(*c)
with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/null"), "a") as f:
    f.write(f"### B1 ({tp.VARIANT})\n\n")
    for r in rows.rows:
        head = {k: r.get(k) for k in ("hook", "error", "opAnswer", "opAnsweredInWindow")}
        f.write(f"- **{r['case']}**: `{json.dumps(head)}` file `{json.dumps(r.get('file'))}`\n")
sys.exit(0)
