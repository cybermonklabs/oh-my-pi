"""rljudge.py <run dir>...: compares rl.ts runs and checks them.

Off: each case of a `port10 off` (or `zero`) run against the `line10 off` run of the same mode: the same requests
(model, warm-up, status, kind) at times within TOL s, and the same answer (kind, codes, retryable, httpStatus, route,
retryAtMs within 1 s, message with timestamps masked).
On: each turn of a `port10 on` run: the waits after refusals between two answers add up to at most the setting
(+TOL); no wait is shortened (each gap after a refusal is under SKIP s or at least the stated wait - TOL); the turn
ends with an answer, a cancel, or an error with `retryable`; the last turn of each session is answered and holds
every earlier prompt of that session. The same checks run on the `port10 off` run as the control: they must fail
there in the cases where the line waits past the setting.
"""
import json
import os
import re
import sys

TOL = 0.6
SKIP = 0.6


def load(d):
    rows = json.load(open(f"{d}/rows.json"))
    return {(r["case"]): r for r in rows}


def norm(msg):
    if msg is None:
        return None
    msg = re.sub(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z", "<T>", msg)
    msg = re.sub(r"\b\d{11,}\b", "<N>", msg)
    msg = re.sub(r"toolu_\d+", "toolu_<n>", msg)
    return msg


def seq(turn):
    return [(r["model"], r["warm"], r["status"], r["kind"], bool(r.get("sub"))) for r in turn["requests"]]


def ans(turn):
    a = dict(turn["answer"])
    a.pop("raw", None)
    at = a.pop("retryAtRelS", None)
    a["message"] = norm(a.get("message"))
    return a, at


def compare_off(line, port, via=""):
    out = []
    for case, lr in line.items():
        pr = port.get(case)
        if not pr:
            out.append((case, None))
            continue
        diffs = []
        lt = {t.get("label"): t for t in lr["turns"]}
        pt = {t.get("label"): t for t in pr["turns"]}
        if set(lt) != set(pt):
            diffs.append(f"turns differ: {sorted(map(str, lt))} vs {sorted(map(str, pt))}")
        for label in lt:
            a, b = lt[label], pt.get(label)
            if not b or "requests" not in a or "requests" not in b:
                continue
            if seq(a) != seq(b):
                diffs.append(f"{label}: requests {seq(a)} vs {seq(b)}")
            elif case.startswith("long-481") or (via == "rpc" and label == "good"):
                # long-481: the transport's backoff has a random factor (0.75 to 1), so times differ run to run.
                # RPC "good": the first prompt goes out as the program starts, so its time is the start-up (3.1 to
                # 6.0 s on both trees on 2026-12-28), not rate-limit handling. Requests and answers must still match.
                pass
            else:
                dt = max([abs(x["dt"] - y["dt"]) for x, y in zip(a["requests"], b["requests"])] or [0])
                if dt > TOL:
                    diffs.append(f"{label}: request times differ by {dt:.1f} s")
            (aa, aat), (ba, bat) = ans(a), ans(b)
            if aa != ba:
                diffs.append(f"{label}: answer {aa} vs {ba}")
            if (aat is None) != (bat is None) or (aat is not None and abs(aat - bat) > 1.0):
                diffs.append(f"{label}: retryAtMs {aat} vs {bat} s from the answer")
            if a.get("holds") != b.get("holds"):
                diffs.append(f"{label}: history {a.get('holds')} vs {b.get('holds')}")
            if abs(a["tookS"] - b["tookS"]) > TOL and not case.startswith("long-481") and not (via == "rpc" and label == "good"):
                diffs.append(f"{label}: took {a['tookS']} vs {b['tookS']} s")
        out.append((case, diffs))
    return out


def segments(turn, sub=False):
    """Waits after refusals, summed between two successful responses (an answer or a tool call)."""
    reqs = [r for r in turn["requests"] if not r["warm"] and bool(r.get("sub")) == sub and (sub or r["pid"] == turn["pid"])]
    sums, cur, gaps = [], 0.0, []
    # A wait before the turn's first request (the router waiting for a model that cools) counts too.
    if reqs and not sub and reqs[0]["dt"] > SKIP:
        gaps.append(("start", None, reqs[0]["dt"]))
        cur += reqs[0]["dt"]
    for i, r in enumerate(reqs):
        refused = r["status"] == 429 or r["kind"] == "mid-refuse"
        if refused and i + 1 < len(reqs):
            gap = round(reqs[i + 1]["dt"] - r["dt"], 1)
            gaps.append((r["model"], r["stated"], gap))
            cur += gap if gap > SKIP else 0.0
        if not refused:
            sums.append(cur)
            cur = 0.0
    sums.append(cur)
    return max(sums), gaps


def check_on(row, total_s):
    res = []
    turns = [t for t in row["turns"] if "requests" in t]
    for t in turns:
        for sub in (False, True):
            worst, gaps = segments(t, sub)
            if not gaps:
                continue
            who = "subagent" if sub else "turn"
            res.append((f"{t['label']}: {who}'s waits between answers <= setting", worst <= total_s + TOL, f"largest sum {worst:.1f} s, setting {total_s:.1f} s, gaps {gaps}"))
            short = [g for g in gaps if SKIP < g[2] < (g[1] or 0) - TOL]
            res.append((f"{t['label']}: no {who} wait shortened", not short, f"gaps {gaps}"))
        a = t["answer"]
        ended = a["kind"] in ("ok", "cancelled") or (a["kind"] == "error" and isinstance(a.get("retryable"), bool))
        res.append((f"{t['label']}: ends with an answer, a cancel, or an error with retryable", ended, {k: a.get(k) for k in ("kind", "dataCode", "retryable", "httpStatus", "retryAtRelS")}))
    # nothing lost: per session (pids p*, q*), the last turn is answered and holds every earlier prompt
    for prefix in ("p", "q"):
        mine = [t for t in turns if (t.get("pid") or "").startswith(prefix)]
        if not mine:
            continue
        last = mine[-1]
        want = [t["pid"] for t in mine]
        got = last.get("holds") or []
        res.append((f"session {prefix}: the last prompt is answered and holds every turn", last["answer"]["kind"] == "ok" and all(p in got for p in want), f"wanted {want}, the last request held {got}"))
    return res


def main(dirs):
    runs = {}
    # A case run more than once: the newest run wins (dirs in the order their rows.json was written).
    dirs = sorted((d for d in dirs if os.path.exists(f"{d}/rows.json")), key=lambda d: os.path.getmtime(f"{d}/rows.json"))
    for d in dirs:
        try:
            rows = json.load(open(f"{d}/rows.json"))
        except FileNotFoundError:
            continue
        if not rows:
            continue
        r0 = rows[0]
        key = (r0["tree"], r0["via"], r0["setting"])
        names, cases = runs.get(key, ("", {}))
        for r in rows:
            cases[r["case"]] = r
        runs[key] = ((names + " " if names else "") + d.rstrip("/").split("/")[-1], cases)
    control = os.environ.get("JUDGE_CONTROL") == "1"
    new, old = os.environ.get("JUDGE_NEW", "port10"), os.environ.get("JUDGE_OLD", "line10")
    for (tree, via, setting), (d, port) in sorted(runs.items()):
        if tree != new or setting not in (("on",) if control else ("off", "zero")):
            continue
        line = runs.get((old, via, "off"))
        if not line:
            print(f"UNKNOWN off comparison {via} {setting}: no {old} off run")
            continue
        print(f"== off comparison{' CONTROL (setting on must differ)' if control else ''}, {via}, {new} {setting} ({d}) vs {old} off ({line[0]})")
        res = compare_off(line[1], port, via)
        if not res:
            print("   UNKNOWN: no case in both runs")
        for case, diffs in res:
            if diffs is None:
                print(f"   MISSING {case}: not run on {new} {setting}")
                continue
            print(f"   {'SAME' if not diffs else 'DIFF'} {case}" + ("" if not diffs else "\n      " + "\n      ".join(diffs)))
    if control:
        return
    for (tree, via, setting), (d, rows) in sorted(runs.items()):
        if tree != new or setting != "on":
            continue
        off = runs.get((new, via, "off"))
        print(f"== on checks, {via} ({d}); control: the same checks on {new} off ({off[0] if off else 'none'})")
        for case, row in rows.items():
            total_s = row["cfg"]["total"] / 1000
            res = check_on(row, total_s)
            bad = [r for r in res if not r[1]]
            ctrl = ""
            if off and case in off[1]:
                cres = check_on(off[1][case], total_s)
                cbad = [r[0] for r in cres if not r[1]]
                ctrl = f"; control fails {len(cbad)}: {cbad}" if cbad else "; control: all pass (no failing control here)"
            print(f"   {'PASS' if not bad else 'FAIL'} {case}: {len(res) - len(bad)} of {len(res)}{ctrl}")
            for r in bad:
                print(f"      FAIL {r[0]}: {r[2]}")


main(sys.argv[1:])
